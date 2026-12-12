import { timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { webhookCallback } from "grammy";
import type { Update } from "grammy/types";
import { getBot } from "@/lib/bot";
import { isAdmin } from "@/lib/adminAuth";
import { maybeRunDueCryptoAlerts } from "@/lib/cryptoAlerts";
import { shouldProcessInline } from "@/lib/webhookRouting";
import { charCodes, readEvents, readTraces, traceUpdate } from "@/lib/updateTrace";
import { logOperationalError } from "@/lib/operationalErrors";

// فیلتر ایمن هشدار DEP0169 (url.parse در پکیج‌های وابسته) تا لاگ خطای Vercel تمیز بماند
const g = globalThis as typeof globalThis & { __dep0169Filtered?: boolean };
if (!g.__dep0169Filtered) {
  g.__dep0169Filtered = true;
  const origEmitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const code =
      typeof args[1] === "string"
        ? args[1]
        : typeof args[0] === "object" && args[0] !== null && "code" in args[0]
          ? (args[0] as { code?: unknown }).code
          : typeof warning === "object" && warning !== null && "code" in warning
            ? (warning as { code?: unknown }).code
            : undefined;
    if (code === "DEP0169") return;
    return (origEmitWarning as (...a: unknown[]) => void)(warning, ...args);
  }) as typeof process.emitWarning;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/**
 * عمر تابع Vercel.
 * بودجهٔ داخلی پردازش رسانه (MEDIA_BUDGET.totalMs) کمتر از این عدد است و
 * همچنین تایم‌اوت webhookCallback کمتر از آن؛ پس هر سه لایه هم‌ترازند:
 *   Vercel (60s) > webhookCallback (55s) > پردازش رسانه (48s) > تحویل (حاشیهٔ ۶s)
 * افزایش تنها همین عدد کافی نیست: پلن Vercel سقف دارد و پردازش‌ها باید
 * با بودجهٔ داخلی و قفل ضدتکرار مدیریت شوند.
 */
export const maxDuration = 60;

// آپدیت‌های تلگرام کوچک‌اند؛ بدنه‌ی خیلی بزرگ قطعاً جعلی است
const MAX_BODY_BYTES = 1_000_000;

// فقط همین نوع آپدیت‌ها را از تلگرام بگیر (ترافیک کمتر)
// اگر بعداً inline_query یا چیز دیگری اضافه کردی، اینجا و در scripts/set-webhook.mjs هم اضافه کن
const ALLOWED_UPDATES = ["message", "callback_query"];

// حالت «اول تأیید، بعد پردازش»:
// فوراً 200 به تلگرام می‌دهد و کار اصلی بعد از پاسخ ادامه پیدا می‌کند.
// نتیجه: تلگرام هیچ‌وقت به‌خاطر کند بودن (ویس طولانی) آپدیت را دوباره نمی‌فرستد.
// پیش‌فرض خاموش است؛ با WEBHOOK_ACK_FIRST=1 روشن می‌شود.
// (ضد تکرار آپدیت‌ها در lib/middleware.ts هست، پس در هر دو حالت ایمن است.)
const ACK_FIRST = process.env.WEBHOOK_ACK_FIRST === "1";

// تایم‌اوت پردازش داخل پاسخ: فقط ۵۵ ثانیه از ۶۰ ثانیهٔ عمر تابع؛ ۵ ثانیه برای
// پاسخ‌دادن به تلگرام و نوشتن لاگ باقی می‌ماند. بودجهٔ داخلی رسانه (۴۸ ثانیه)
// از این عدد هم کمتر است تا FFmpeg هرگز از پنجرهٔ تابع بیرون نزند.
const HANDLER_TIMEOUT_MS = Number(process.env.WEBHOOK_HANDLER_TIMEOUT_MS) || 55_000;

/**
 * بودجهٔ پردازش دکمه/متن داخل خود درخواست.
 * تلگرام حدود ۳ ثانیه برای تحویل پاسخ صبر می‌کند؛ اگر دیرتر شود
 * «Read timeout expired» می‌دهد و پاسخ پنل هرگز نمی‌رسد. پس فقط این
 * مقدار صبر می‌کنیم و ادامهٔ کار را (بدون گم شدن) به after() می‌سپاریم.
 */
const INLINE_BUDGET_MS = Number(process.env.WEBHOOK_INLINE_BUDGET_MS) || 1_800;

/**
 * گرم‌کردن ربات قبل از درخواست تلگرام.
 * اولین درخواست بعد از هر دیپلوی هزینهٔ import و init دارد و به‌تنهایی
 * می‌تواند از بودجهٔ تلگرام بگذرد.
 */
let _warmup: Promise<void> | null = null;
function warmup() {
  _warmup ??= (async () => {
    try {
      const bot = getBot();
      await bot.init();
      // یک کوئری سبک تا استخر اتصال دیتابیس سرد نماند
      await getDb().execute(sql`select 1`);
    } catch {
      _warmup = null; // بار بعد دوباره تلاش شود
    }
  })();
  return _warmup;
}

// ---------- ابزارها ----------

function secretOk(req: Request, secret: string) {
  const got = Buffer.from(req.headers.get("x-telegram-bot-api-secret-token") ?? "");
  const want = Buffer.from(secret);
  return got.length === want.length && timingSafeEqual(got, want);
}

let _handler: ((req: Request) => Promise<Response>) | null = null;

function classicHandler() {
  return (_handler ??= webhookCallback(getBot(), "std/http", {
    secretToken: process.env.WEBHOOK_SECRET,
    timeoutMilliseconds: HANDLER_TIMEOUT_MS,
    // اگر پردازش طولانی شد، 200 بده تا تلگرام آپدیت را تکرار نکند
    onTimeout: "return",
  }));
}

async function ackFirst(req: Request) {
  let update: Update;
  try {
    update = (await req.json()) as Update;
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  if (!update || typeof update.update_id !== "number") {
    return new Response("Bad request", { status: 400 });
  }

  const t0 = Date.now();
  const processUpdate = async (where: "inline" | "after") => {
    try {
      // ثبت آپدیت برای عیب‌یابی (فقط با TRACE_UPDATES=1)
      const msg = update.message;
      const text = msg && "text" in msg && typeof msg.text === "string" ? msg.text : undefined;
      void traceUpdate({
        at: new Date().toISOString(),
        updateId: update.update_id,
        kind: update.callback_query
          ? "callback"
          : text
            ? text.startsWith("/")
              ? "command"
              : "text"
            : "other",
        text,
        textCodes: text ? charCodes(text) : undefined,
        callbackData: update.callback_query?.data,
        chatType: msg?.chat?.type,
        fromId: update.callback_query?.from?.id ?? msg?.from?.id,
        notes: [where],
      });

      const bot = getBot();
      await bot.init(); // فقط بار اول getMe می‌زند
      await bot.handleUpdate(update);
    } catch (e) {
      const detail = e instanceof Error ? `${e.name}: ${e.message}` : "unknown";
      console.error(`webhook(${where}) error:`, detail);
      void traceUpdate({
        at: new Date().toISOString(),
        updateId: update.update_id,
        kind: "other",
        notes: [`${where}-error: ${detail}`],
      });
      await logOperationalError(`webhook.${where}`, e);
    } finally {
      console.log(`update ${update.update_id} ${where} done in ${Date.now() - t0}ms`);
    }
  };

  // دکمه‌ها و متن ساده در همان درخواست پردازش می‌شوند تا آپدیت گم نشود،
  // ولی هرگز بیشتر از INLINE_BUDGET_MS صبر نمی‌کنیم: پاسخ دیرتر از حدود
  // ۳ ثانیه، در تلگرام «Read timeout expired» می‌شود و کاربر سکوت می‌بیند.
  if (shouldProcessInline(update)) {
    let finished = false;
    const work = processUpdate("inline").finally(() => {
      finished = true;
    });
    await Promise.race([
      work,
      new Promise((resolve) => setTimeout(resolve, INLINE_BUDGET_MS)),
    ]);
    if (finished) return new Response("ok");
    // بودجه تمام شد: بقیه به after() می‌رود و پاسخ فوری نمی‌شود
    after(() => work);
    return new Response("ok");
  }

  after(() => processUpdate("after"));
  return new Response("ok");
}

// ---------- دریافت آپدیت‌ها از تلگرام ----------

export async function POST(req: Request) {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) return new Response("Server misconfigured", { status: 500 });

  // ۱) رد سریع درخواست‌های جعلی، قبل از هر کار سنگین (بدون ساختن ربات/اتصال دیتابیس)
  if (!secretOk(req, secret)) return new Response("Unauthorized", { status: 401 });

  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY_BYTES) return new Response("Payload too large", { status: 413 });

  // ۲) پردازش
  try {
    after(() => maybeRunDueCryptoAlerts());
    after(warmup);
    return ACK_FIRST ? await ackFirst(req) : await classicHandler()(req);
  } catch (e) {
    // اگر 5xx برگردد، تلگرام همان آپدیت را بارها دوباره می‌فرستد (و پیام‌ها تکراری پردازش می‌شوند)
    console.error("webhook error:", e instanceof Error ? e.message : "unknown");
    await logOperationalError("webhook.request", e);
    return new Response("ok", { status: 200 });
  }
}

// ---------- ابزار تشخیص برای ادمین ----------
// GET /api/webhook                    → فقط وضعیت را نشان می‌دهد (بدون تغییر)
// PUT /api/webhook                    → وبهوک را ثبت می‌کند
// PUT /api/webhook?drop=1             → ثبت + حذف آپدیت‌های معلق‌مانده
// هر دو فقط با نشست ادمین (کوکی) کار می‌کنند. تغییر وضعیت عمداً با GET نیست.

type Tg = { ok: boolean; result?: Record<string, unknown>; description?: string };

async function tg(token: string, method: string, body?: unknown): Promise<Tg> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    return (await res.json()) as Tg;
  } catch {
    // پیام خطای fetch ممکن است شامل آدرس (و توکن) باشد؛ برنگردان
    return { ok: false, description: "request to Telegram failed" };
  }
}

async function adminTool(req: Request, doSet: boolean) {
  if (!(await isAdmin())) return new Response("Unauthorized", { status: 401 });

  const { BOT_TOKEN, WEBHOOK_SECRET, APP_URL } = process.env;
  if (!BOT_TOKEN || !WEBHOOK_SECRET) {
    return Response.json({ error: "BOT_TOKEN or WEBHOOK_SECRET missing" }, { status: 500 });
  }

  const reqUrl = new URL(req.url);
  const base = (APP_URL || reqUrl.origin).replace(/\/$/, "");
  const url = `${base}/api/webhook`;

  if (!url.startsWith("https://")) {
    return Response.json({ error: "Telegram needs an https URL", url }, { status: 400 });
  }

  let setResult: Tg | null = null;
  if (doSet) {
    setResult = await tg(BOT_TOKEN, "setWebhook", {
      url,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ALLOWED_UPDATES,
      drop_pending_updates: reqUrl.searchParams.get("drop") === "1",
    });
  }

  const [info, me] = await Promise.all([
    tg(BOT_TOKEN, "getWebhookInfo"),
    tg(BOT_TOKEN, "getMe"),
  ]);

  const i = info.result ?? {};
  const urlMatches = i.url === url;
  const lastError = (i.last_error_message as string | undefined) ?? null;

  return Response.json({
    healthy: info.ok && urlMatches && !lastError,
    mode: ACK_FIRST ? "ack-first" : "classic",
    bot: me.ok ? { id: me.result?.id, username: me.result?.username } : null,
    expectedUrl: url,
    urlMatches,
    pendingUpdates: i.pending_update_count ?? null,
    lastError,
    lastErrorAt:
      typeof i.last_error_date === "number"
        ? new Date(i.last_error_date * 1000).toISOString()
        : null,
    set: setResult,
    hint: urlMatches
      ? undefined
      : "وبهوک روی آدرس درست نیست؛ با «npm run webhook:set» یا درخواست PUT به همین آدرس ثبتش کن.",
  });
}

/**
 * بررسی سریع وبهوک با توکن کوئری، برای تشخیص از بیرون (بدون نشست ادمین).
 * فقط خواندنی است و وضعیت وبهوک را برمی‌گرداند.
 */
async function quickStatus() {
  const { BOT_TOKEN, WEBHOOK_SECRET, APP_URL } = process.env;
  if (!BOT_TOKEN) return Response.json({ error: "BOT_TOKEN missing" }, { status: 500 });
  const [info, me] = await Promise.all([
    tg(BOT_TOKEN, "getWebhookInfo"),
    tg(BOT_TOKEN, "getMe"),
  ]);
  const i = info.result ?? {};
  const expected = `${(APP_URL ?? "").replace(/\/$/, "")}/api/webhook`;
  const lastError = (i.last_error_message as string | undefined) ?? null;
  return Response.json({
    healthy: info.ok && !lastError,
    mode: ACK_FIRST ? "ack-first" : "classic",
    bot: me.ok ? { id: me.result?.id, username: me.result?.username } : null,
    registeredUrl: i.url ?? null,
    expectedUrl: expected || null,
    urlMatches: expected ? i.url === expected : null,
    pendingUpdates: i.pending_update_count ?? null,
    allowedUpdates: i.allowed_updates ?? null,
    lastError,
    lastErrorAt:
      typeof i.last_error_date === "number"
        ? new Date(i.last_error_date * 1000).toISOString()
        : null,
    secretConfigured: Boolean(WEBHOOK_SECRET),
    traceEnabled: process.env.TRACE_UPDATES === "1",
    recentUpdates: await readTraces(),
    recentEvents: await readEvents(),
    now: new Date().toISOString(),
  });
}

export async function GET(req: Request) {
  const probe = process.env.WEBHOOK_PROBE_TOKEN;
  const supplied = new URL(req.url).searchParams.get("probe");
  if (probe && supplied) {
    const a = Buffer.from(supplied);
    const b = Buffer.from(probe);
    if (a.length === b.length && timingSafeEqual(a, b)) return quickStatus();
  }
  return adminTool(req, false);
}

export async function PUT(req: Request) {
  return adminTool(req, true);
}