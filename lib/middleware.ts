import type { Context, NextFunction } from "grammy";
import { eq, sql } from "drizzle-orm";
import { getDb } from "./db";
import { getMaintenanceMode, isFeatureEnabled, type ManagedFeature } from "./adminControls";
import { expireStaleBans, isAdminUser, isOwner } from "./admins";
import {
  getCtxIsAdmin,
  getCtxMode,
  setCtxIsAdmin,
  setCtxMode,
  setCtxUserState,
} from "./ctxCache";
import { reapAllStaleJobs } from "./jobs";
import { missingMediaJobs } from "./mediaJobsOptional";
import { reapStaleMediaJobs } from "./videoNotePipeline";
import { BTN, OLD_BTN_LABELS } from "./menu";
import { getMode } from "./mode";
import { bans, processedUpdates, users } from "./schema";
import { checkRate, getRedis, shouldWarn } from "./rateLimit";
import { acquireAdminPanelLock, releaseAdminPanelLock } from "./adminPanelRuntime";

const CRYPTO_MENU_TEXTS = new Set<string>([
  BTN.prices,
  BTN.cryptoMarket,
  BTN.cryptoFearGreed,
  BTN.cryptoMarketCap,
  BTN.cryptoDominance,
  BTN.cryptoGainers,
  BTN.cryptoLosers,
  BTN.cryptoTop,
  BTN.cryptoTrending,
  BTN.cryptoPopular,
  BTN.cryptoUsdt,
  BTN.cryptoCalculator,
]);

/** متن دکمهٔ کیبورد قدیمی را پیش از همهٔ مسیریابی‌ها به برچسب فعلی برمی‌گرداند. */
export async function normalizeOldButtons(ctx: Context, next: NextFunction) {
  const current = ctx.message?.text ? OLD_BTN_LABELS.get(ctx.message.text) : undefined;
  if (current) ctx.message!.text = current;
  return next();
}

/** Locks panel-entry updates before any database-backed middleware runs. */
export async function adminPanelEntryGuard(ctx: Context, next: NextFunction) {
  const callbackData = ctx.callbackQuery?.data;
  const isPanelCallback = callbackData === "menu:settings" || callbackData === "admin:dashboard";
  const isSettingsMessage = !!ctx.message && "text" in ctx.message && ctx.message.text === BTN.settings;
  if (!isPanelCallback && !isSettingsMessage) return next();

  const adminId = ctx.from?.id;
  if (!adminId) return next();

  const lock = acquireAdminPanelLock(adminId);
  if (!lock) {
    if (isPanelCallback) {
      await ctx.answerCallbackQuery({ text: "⏳ پنل در حال آماده‌شدن است؛ کمی صبر کن." }).catch(() => {});
    } else {
      await ctx.reply("⏳ پنل در حال آماده‌شدن است؛ کمی صبر کن.").catch(() => {});
    }
    return;
  }

  try {
    // Acknowledge callback taps before dedupe/user middleware can touch the DB.
    if (isPanelCallback) await ctx.answerCallbackQuery().catch(() => {});
    await next();
  } finally {
    releaseAdminPanelLock(lock);
  }
}

// ---------- پاک‌سازی دوره‌ای ----------

export async function housekeeping() {
  const db = getDb();
  await expireStaleBans().catch((e) => console.error("housekeeping expireStaleBans error:", e));
  await reapAllStaleJobs().catch((e) => console.error("housekeeping reapAllStaleJobs error:", e));
  // قفل‌های تبدیل رسانه که تابع وسط کار رها کرده‌است
  await reapStaleMediaJobs().catch((e) => console.error("housekeeping reapStaleMediaJobs error:", e));
  const steps = [
    sql`delete from processed_updates where created_at < now() - interval '2 days'`,
    sql`delete from cache
        where key like 'profile_step:%'
           or key like 'pedit:%'
           or key like 'pending_defphoto:%'
           or key like 'default_photo:%'`,
    sql`delete from cache
        where (key like 'admin_login:%'
               and (data->>'resetAt')::bigint < (extract(epoch from now()) * 1000)::bigint)
           or (key like 'pending_sticker:%' and updated_at < now() - interval '1 day')
           or (key like 'admin_input:%' and updated_at < now() - interval '1 day')
           or (key like 'admin_search:%' and updated_at < now() - interval '7 days')
           or (key like 'media_conversion:%' and updated_at < now() - interval '10 minutes')
           or (key like 'media_job_lock:%' and updated_at < now() - interval '7 days')
           or (key like 'music_q:%' and updated_at < now() - interval '30 days')
           or (key like 'voice:result:%' and updated_at < now() - interval '1 day')
           or key like 'report:%'
           or (key like 'coin:%' and updated_at < now() - interval '1 day')`,
    sql`delete from music_cache
        where created_at < now() - interval '90 days'
          and hit_count <= 1`,
    sql`delete from quotas where day < to_char(now() - interval '30 days', 'YYYY-MM-DD')`,
    sql`delete from voice_jobs
        where status <> 'processing' and created_at < now() - interval '30 days'`,
    sql`delete from operational_errors
        where last_seen_at < now() - interval '30 days'`,
  ];
  await db.execute(sql`delete from media_jobs
    where status <> 'processing' and created_at < now() - interval '7 days'`)
    .catch((e) => { if (!missingMediaJobs(e)) console.error("housekeeping media_jobs error:", e); });
  for (const s of steps) {
    await db.execute(s).catch((e) => console.error("housekeeping error:", e));
  }
}

// ---------- ضد پردازش تکراری ----------

/** هر update_id فقط یک بار پردازش می‌شود (تلگرام در تأخیر/خطا آپدیت را دوباره می‌فرستد) */
export async function dedupeUpdates(ctx: Context, next: NextFunction) {
  const updateId = ctx.update.update_id;
  let dedupedViaRedis = false;

  const redis = getRedis();
  if (redis) {
    try {
      const ok = await redis.set(`dedupe:upd:${updateId}`, 1, { nx: true, ex: 86_400 });
      if (ok !== "OK") return; // تکراری
      dedupedViaRedis = true;
    } catch (e) {
      console.warn("dedupeUpdates redis error:", e instanceof Error ? e.message : "unknown");
    }
  }

  if (!dedupedViaRedis) {
    try {
      const rows = await getDb()
        .insert(processedUpdates)
        .values({ updateId })
        .onConflictDoNothing()
        .returning({ id: processedUpdates.updateId });
      if (rows.length === 0) return; // تکراری
    } catch (e) {
      // اگر دیتابیس مشکل داشت، userGuard خودش خطا را به کاربر نشان می‌دهد
      console.error("dedupeUpdates error:", e);
    }
  }

  // حدود هر ۲۰۰ آپدیت یک بار پاک‌سازی غیرمسدودکننده در پس‌زمینه
  if (Math.random() < 0.005) {
    void housekeeping().catch((e) => console.error("housekeeping error:", e));
  }
  await next();
}

// ---------- کاربر ----------

// فقط هر چند دقیقه یک بار lastSeenAt را می‌نویسیم، نه روی هر آپدیت
const TOUCH_MS = 5 * 60 * 1000;

export async function userGuard(ctx: Context, next: NextFunction) {
  if (!ctx.from || ctx.chat?.type !== "private") {
    // بدون پاسخ، دکمه در تلگرام تا چند ثانیه «در حال بارگذاری» می‌ماند
    if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
    return;
  }

  const from = ctx.from;
  const username = from.username ?? null;
  const firstName = from.first_name ?? null;
  const language = from.language_code ?? null;

  try {
    const db = getDb();

    // خواندن کاربر و وضعیت تعمیرات به‌صورت موازی
    const [[cur], maintenance] = await Promise.all([
      db
        .select({
          isBanned: users.isBanned,
          banUntil: users.banUntil,
          proUntil: users.proUntil,
          lastSeenAt: users.lastSeenAt,
          username: users.username,
          firstName: users.firstName,
          language: users.language,
        })
        .from(users)
        .where(eq(users.telegramId, from.id)),
      getMaintenanceMode(),
    ]);

    let isBanned: boolean;
    const owner = isOwner(from.id);
    if (owner) setCtxIsAdmin(ctx, true);

    if (
      cur?.isBanned &&
      (owner || (cur.banUntil && cur.banUntil.getTime() <= Date.now()))
    ) {
      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ isBanned: false, banUntil: null })
          .where(eq(users.telegramId, from.id));
        await tx
          .update(bans)
          .set({ unbannedAt: new Date() })
          .where(sql`${bans.userId} = ${from.id} and ${bans.unbannedAt} is null`);
      });
      isBanned = false;
    } else if (cur) {
      isBanned = owner ? false : cur.isBanned;
      // اگر کاربر موجود است و بن نیست، آپدیت پروفایل/آخرین بازدید را غیرمسدودکننده انجام بده
      const needsTouch =
        cur.username !== username ||
        cur.firstName !== firstName ||
        cur.language !== language ||
        Date.now() - cur.lastSeenAt.getTime() >= TOUCH_MS;
      if (!isBanned && needsTouch) {
        void db
          .insert(users)
          .values({ telegramId: from.id, username, firstName, language })
          .onConflictDoUpdate({
            target: users.telegramId,
            set: { username, firstName, language, lastSeenAt: sql`now()` },
          })
          .catch((e) => console.error("userGuard touch error:", e));
      }
    } else {
      const [row] = await db
        .insert(users)
        .values({ telegramId: from.id, username, firstName, language })
        .onConflictDoUpdate({
          target: users.telegramId,
          set: { username, firstName, language, lastSeenAt: sql`now()` },
        })
        .returning({ isBanned: users.isBanned });
      isBanned = owner ? false : !!row?.isBanned;
    }

    setCtxUserState(ctx, {
      isBanned,
      isPro: !!cur?.proUntil && cur.proUntil.getTime() > Date.now(),
    });

    if (isBanned) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery();
      await ctx.reply("⛔️ دسترسی این حساب بسته شده.");
      return;
    }

    if (maintenance) {
      const admin = getCtxIsAdmin(ctx) ?? (await isAdminUser(from.id));
      setCtxIsAdmin(ctx, admin);
      if (!admin) {
        if (ctx.callbackQuery) await ctx.answerCallbackQuery();
        await ctx.reply("🛠 ربات فعلاً در حال تعمیراته.\nچند دقیقه دیگه دوباره سر بزن.");
        return;
      }
    }
  } catch (e) {
    console.error("userGuard DB error:", e);
    if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
    await ctx.reply("😕 یه مشکل موقت پیش اومد.\nچند لحظه دیگه دوباره امتحان کن.").catch(() => {});
    return;
  }

  await next();
}

async function loadCtxMode(ctx: Context): Promise<string | undefined> {
  const cached = getCtxMode(ctx);
  if (cached.loaded) return cached.mode;
  const mode = ctx.from ? await getMode(ctx.from.id) : undefined;
  setCtxMode(ctx, mode);
  return mode;
}

async function updateFeature(ctx: Context): Promise<ManagedFeature | null> {
  const data = ctx.callbackQuery?.data;
  if (data === "menu:voice" || data?.startsWith("voice:")) return "voice";
  if (data === "menu:music" || data?.startsWith("music:")) return "music";
  if (data === "menu:downloader" || data?.startsWith("downloader:")) return "downloader";
  if (
    data === "menu:prices" ||
    data?.startsWith("prices:") ||
    data?.startsWith("coin:") ||
    data?.startsWith("crypto:")
  ) {
    return "coin";
  }
  if (data === "menu:news" || data?.startsWith("news:")) return "news";
  if (
    data === "menu:media:stickers" ||
    data === "menu:media:video_note" ||
    data?.startsWith("c:") ||
    data?.startsWith("p:")
  ) {
    return "media";
  }

  if (ctx.message && "text" in ctx.message && typeof ctx.message.text === "string") {
    const text = ctx.message.text;
    if (text === BTN.cancel || text === BTN.menu) return null;
    if (text === BTN.voice) return "voice";
    if (text === BTN.music) return "music";
    if (text === BTN.downloader) return "downloader";
    if (text === BTN.news) return "news";
    if (text === BTN.mediaStickers || text === BTN.mediaVideoNote) return "media";
    if (CRYPTO_MENU_TEXTS.has(text)) {
      return "coin";
    }
    if (!text.startsWith("/") && ctx.from) {
      const ctxMode = await loadCtxMode(ctx);
      if (ctxMode === "news_search") return "news";
      if (ctxMode === "music") return "music";
      if (ctxMode === "downloader") return "downloader";
    }
  }

  if (
    ctx.message &&
    ("voice" in ctx.message ||
      "audio" in ctx.message ||
      "video" in ctx.message ||
      "video_note" in ctx.message)
  ) {
    const mode = await loadCtxMode(ctx);
    if (mode === "music") return "music";
    if (mode === "media_stickers" || mode === "media_video_note") return "media";
    if (
      mode === "voice" &&
      ("voice" in ctx.message || "audio" in ctx.message || "video_note" in ctx.message)
    ) {
      return "voice";
    }
    if ("voice" in ctx.message || "audio" in ctx.message) return "voice";
  }
  return null;
}

export async function featureGuard(ctx: Context, next: NextFunction) {
  const feature = await updateFeature(ctx);
  if (!feature || !ctx.from) return next();

  const cachedAdmin = getCtxIsAdmin(ctx);
  if (cachedAdmin === true) return next();

  const [admin, enabled] = await Promise.all([
    cachedAdmin !== undefined ? Promise.resolve(cachedAdmin) : isAdminUser(ctx.from.id),
    isFeatureEnabled(feature),
  ]);
  setCtxIsAdmin(ctx, admin);
  if (admin || enabled) return next();

  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
  await ctx.reply("⏸ این قابلیت فعلاً غیرفعاله.").catch((e) => {
    console.error("feature notice error:", e);
  });
}

export async function throttle(ctx: Context, next: NextFunction) {
  const id = ctx.from?.id;
  if (!id || ctx.chat?.type !== "private") return next();

  if (await checkRate("general", id)) return next();

  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
  if (await shouldWarn(id)) {
    await ctx.reply("🐢 آروم‌تر! چند ثانیه صبر کن، بعد ادامه بده.").catch(() => {});
  }
  // next() صدا زده نمی‌شود: هیچ کوئری دیتابیسی اجرا نمی‌شود
}
