import { and, count, desc, eq, gt, ilike, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import { getDb } from "./db";
import {
  ADMIN_PERMISSIONS,
  ADMIN_PRESETS,
  ALL_PERMISSION_KEYS,
  addAdmin,
  banUserAccount,
  cleanUserSearchTerm,
  clearAdminInput,
  clearThinkingSticker,
  expireStaleBans,
  formatAuditAction,
  getAdminInput,
  getAdminProfile,
  type AdminProfile,
  getAdminsWithPermission,
  getThinkingSticker,
  getUserQuotaSummary,
  hasAdminPermission,
  isAdminUser,
  isOwner,
  isUserActivelyBanned,
  listAdmins,
  normalizeDigits,
  ownerId,
  parsePositiveInt,
  recordAdminAction,
  removeAdmin,
  resetUserDailyQuota,
  setAdminInput,
  setPendingSticker,
  setThinkingSticker,
  takeAdminInput,
  takePendingSticker,
  unbanUserAccount,
  updateAdmin,
  updateUserPro,
  type AdminPermission,
  type PendingAdminInput,
} from "./admins";
import {
  enableAllFeatures,
  getAdminRateLimit,
  getAllButtonIntros,
  getAllFeatureStates,
  getButtonIntro,
  getMaintenanceMode,
  isFeatureEnabled,
  MANAGED_FEATURES,
  RATE_LIMIT_PRESETS,
  setAdminRateLimit,
  setButtonIntro,
  sendButtonIntro,
  BUTTON_INTRO_BUTTONS,
  setFeatureEnabled,
  setMaintenanceMode,
} from "./adminControls";
import {
  admins,
  adminAuditLogs,
  cache,
  feedback,
  operationalErrors,
  users,
  voiceJobs,
} from "./schema";
import { BTN, cancelMenu, mainMenu } from "./menu";
import { clearMode, getMode } from "./mode";
import { buildAdminExport, collectHealthChecks } from "./adminObservability";
import { logOperationalError } from "./operationalErrors";
import { getAdminPanelStats, type AdminPanelStats } from "./adminPanelStatsCache";

const HTML = { parse_mode: "HTML" as const };
const ADMIN_PANEL_DIAGNOSTICS = process.env.ADMIN_PANEL_DIAGNOSTICS === "1";
const PAGE_SIZE = 8;

async function timeAdminPanelStage<T>(stage: string, work: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  let outcome: "ok" | "error" = "ok";
  try {
    return await work();
  } catch (error) {
    outcome = "error";
    throw error;
  } finally {
    if (ADMIN_PANEL_DIAGNOSTICS) {
      console.info(
        JSON.stringify({
          event: "admin_panel_stage",
          stage,
          outcome,
          duration_ms: Date.now() - startedAt,
        })
      );
    }
  }
}
const FEEDBACK_PAGE_SIZE = 6;
const BACK = new InlineKeyboard().text("🔙 بازگشت به پنل", "menu:settings");

const ALL_MENU_BUTTONS = new Set<string>(Object.values(BTN));

type UserFilter = "all" | "active" | "pro" | "banned" | "admins" | "new";
type UsersBrowseState = { search: string; filter: UserFilter; page: number };
type AuditCategory = "all" | "users" | "settings" | "staff";

const USER_FILTERS: { key: UserFilter; label: string }[] = [
  { key: "all", label: "همه" },
  { key: "active", label: "🟢 فعال ۲۴س" },
  { key: "pro", label: "💎 پرو" },
  { key: "banned", label: "⛔️ مسدود" },
  { key: "new", label: "🆕 جدیدترین" },
  { key: "admins", label: "🛡 ادمین‌ها" },
];

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

function fromId(ctx: Context) {
  if (!ctx.from) throw new Error("Telegram user is required for admin interaction");
  return ctx.from.id;
}

function formatFaDate(date: Date) {
  return date.toLocaleDateString("fa-IR", { timeZone: "Asia/Tehran" });
}

function formatFaDateTime(date: Date) {
  return date.toLocaleString("fa-IR", { timeZone: "Asia/Tehran" });
}

function relativeTimeFa(date: Date): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (diffSec < 60) return "چند لحظه پیش";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} دقیقه پیش`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} ساعت پیش`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} روز پیش`;
  const months = Math.floor(days / 30);
  return `${months} ماه پیش`;
}

function remainingDaysFa(until: Date): string {
  const diffMs = until.getTime() - Date.now();
  if (diffMs <= 0) return "منقضی‌شده";
  const days = Math.ceil(diffMs / (24 * 60 * 60 * 1000));
  return `${days} روز مانده`;
}

async function render(ctx: Context, text: string, keyboard: InlineKeyboard) {
  if (!ctx.callbackQuery) {
    try {
      await ctx.reply(text, { ...HTML, reply_markup: keyboard });
    } catch (error) {
      // HTML نامعتبر یا متن بیش از حد بلند/قدیمی: پیام ساده بفرست تا
      // کاربر هرگز بی‌جواب نماند، و خطا را برای بررسی ثبت کن.
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error("adminPanel render(reply) failed:", detail);
      await ctx
        .reply("⚙️ <b>پنل مدیریت ربات</b>", {
          ...HTML,
          reply_markup: new InlineKeyboard()
            .text("📊 داشبورد", "admin:dashboard")
            .text("👥 کاربران", "admin:users:page:0")
            .row()
            .text("🔄 تلاش دوباره", "menu:settings")
            .text("🏠 منوی اصلی", "menu:home"),
        })
        .catch(() => {});
    }
    return;
  }
  try {
    await ctx.editMessageText(text, { ...HTML, reply_markup: keyboard });
  } catch (error) {
    if (error instanceof GrammyError && error.description.includes("message is not modified")) return;
    if (error instanceof GrammyError) {
      await ctx.reply(text, { ...HTML, reply_markup: keyboard }).catch(() => {});
      return;
    }
    throw error;
  }
}

async function permitted(ctx: Context, permission: AdminPermission, callbackAlreadyAnswered = false) {
  if (await hasAdminPermission(fromId(ctx), permission)) return true;
  if (callbackAlreadyAnswered) {
    await ctx.reply("⛔️ دسترسی این بخش برای شما فعال نیست.").catch(() => {});
  } else {
    await ctx
      .answerCallbackQuery({ text: "⛔️ دسترسی این بخش برای شما فعال نیست.", show_alert: true })
      .catch(() => {});
  }
  return false;
}

async function clearTransientAdminStates(userId: number) {
  // این اولین await هنگام باز کردن پنل است؛ اگر دیتابیس گیر کند باید
  // کنار گذاشته شود، نه اینکه کل پنل را مسدود کند.
  await Promise.race([
    Promise.all([clearAdminInput(userId), takePendingSticker(userId)]).catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, 400)),
  ]);
}

async function promptInput(
  ctx: Context,
  prompt: string,
  state: PendingAdminInput,
  cancelBack = "menu:settings"
) {
  await takePendingSticker(fromId(ctx)).catch(() => {});
  await setAdminInput(fromId(ctx), { ...state, back: cancelBack });
  const kb = new InlineKeyboard().text("❌ انصراف", `admin:input:cancel:${cancelBack}`);
  await ctx.reply(prompt, { ...HTML, reply_markup: kb });
}

// ---------- وضعیت مرور فهرست کاربران برای هر ادمین ----------

const usersStateKey = (adminId: number) => `admin_search:${adminId}`;

async function getUsersBrowseState(adminId: number): Promise<UsersBrowseState> {
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, usersStateKey(adminId)));
  const raw = row?.data as { value?: string; search?: string; filter?: UserFilter; page?: number } | undefined;
  const search = typeof raw?.search === "string" ? raw.search : typeof raw?.value === "string" ? raw.value : "";
  const filter: UserFilter = USER_FILTERS.some((f) => f.key === raw?.filter) ? raw!.filter! : "all";
  const page = Number.isInteger(raw?.page) && (raw?.page ?? 0) >= 0 ? raw!.page! : 0;
  return { search, filter, page };
}

async function setUsersBrowseState(adminId: number, patch: Partial<UsersBrowseState>) {
  const current = await getUsersBrowseState(adminId);
  const data: UsersBrowseState = { ...current, ...patch };
  await getDb()
    .insert(cache)
    .values({ key: usersStateKey(adminId), data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
  return data;
}

async function getUserNamesMap(ids: number[]): Promise<Map<number, string>> {
  const unique = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!unique.length) return new Map();
  const rows = await getDb()
    .select({
      id: users.telegramId,
      username: users.username,
      firstName: users.firstName,
    })
    .from(users)
    .where(inArray(users.telegramId, unique));
  const map = new Map<number, string>();
  for (const r of rows) {
    const label = r.username
      ? `@${r.username}`
      : r.firstName
        ? r.firstName
        : String(r.id);
    map.set(r.id, label);
  }
  return map;
}

// ---------- صفحهٔ اصلی پنل مدیریت ----------

function settingsKeyboard(
  allowed: Set<AdminPermission>,
  owner: boolean,
  badges: {
    maintenance: boolean;
    disabledFeatures: number;
    pendingFeedback: number;
    openErrors: number;
  }
) {
  const kb = new InlineKeyboard();

  if (allowed.has("users_view")) {
    kb.text("🔎 جستجوی سریع کاربر", "admin:users:search").text("👥 کاربران", "admin:users").row();
  }

  const fbLabel =
    badges.pendingFeedback > 0
      ? `📮 بازخوردها (${badges.pendingFeedback})`
      : "📮 بازخوردها";
  if (allowed.has("dashboard")) kb.text("📊 داشبورد و آمار", "admin:dashboard");
  if (allowed.has("feedback_manage")) kb.text(fbLabel, "admin:feedback");
  if (allowed.has("dashboard") || allowed.has("feedback_manage")) kb.row();

  const featLabel =
    badges.disabledFeatures > 0
      ? `🎛 قابلیت‌ها (${badges.disabledFeatures} متوقف)`
      : "🎛 قابلیت‌ها";
  const maintLabel = badges.maintenance ? "🛠 تعمیرات: 🔴 فعال" : "🛠 تعمیرات: خاموش";
  if (allowed.has("features_manage")) kb.text(featLabel, "admin:features");
  if (allowed.has("maintenance_manage")) kb.text(maintLabel, "admin:maintenance");
  if (allowed.has("features_manage") || allowed.has("maintenance_manage")) kb.row();

  if (allowed.has("sticker_manage")) kb.text("🎞 استیکر پردازش", "admin:sticker");
  if (allowed.has("help_manage")) kb.text("🔤 متن دکمه‌های کاربران", "admin:intro");
  if (allowed.has("help_manage") || allowed.has("sticker_manage")) kb.row();

  if (allowed.has("rate_limit_manage")) kb.text("⏱ محدودیت نرخ", "admin:rate");
  if (allowed.has("health_view")) kb.text("🩺 سلامت سرویس‌ها", "admin:health");
  if (allowed.has("rate_limit_manage") || allowed.has("health_view")) kb.row();

  const errLabel =
    badges.openErrors > 0 ? `🚨 خطاها (${badges.openErrors})` : "🚨 خطاهای مهم";
  if (allowed.has("errors_view")) kb.text(errLabel, "admin:errors");
  if (allowed.has("audit_view")) kb.text("🧾 گزارش اقدامات", "admin:audit");
  if (allowed.has("errors_view") || allowed.has("audit_view")) kb.row();

  if (allowed.has("export_data")) kb.text("📤 خروجی و پشتیبان", "admin:export");
  if (owner) kb.text("🛡 مدیریت ادمین‌ها", "admin:staff:list");
  if (allowed.has("export_data") || owner) kb.row();

  return kb.text("🔄 بروزرسانی پنل", "menu:settings").text("🏠 منوی اصلی", "menu:home");
}

/**
 * اجرای یک کوئری پنل با محافظت کامل.
 * چرا: اگر یکی از این کوئری‌ها شکست بخورد (تغییر ستون، قطع موقت، تایم‌اوت)
 * کل Promise.all رد می‌شود و کاربر هیچ پیامی نمی‌گیرد — دقیقاً همان
 * «دکمه کار نمی‌کند» که ساعت‌ها وقت گرفت.
 *
 * سقف زمانی محلی: اگر کوئری حتی با تنظیمات درایور هم معلق بماند
 * (مثلاً تابع سرورلس در حال فریز شدن باشد)، این سقف تضمین می‌کند
 * پنل باز شود و کاربر سکوت نبیند. مقدار محلی باید کم‌تر از
 * INLINE_BUDGET_MS (۱۸۰۰ms) باشد تا پاسخ در همان درخواست برود.
 */
const PANEL_QUERY_TIMEOUT_MS = Number(process.env.PANEL_QUERY_TIMEOUT_MS) || 900;

function panelDbStatementTimeoutMs() {
  const raw = Number(process.env.ADMIN_PANEL_DB_STATEMENT_TIMEOUT_MS);
  return Number.isInteger(raw) && raw >= 100 && raw <= 5_000 ? raw : 600;
}

function withDeadline<T>(label: string, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}: timeout after ${PANEL_QUERY_TIMEOUT_MS}ms`));
    }, PANEL_QUERY_TIMEOUT_MS);
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        }
      );
  });
}

async function safePanelQuery<T>(label: string, fallback: T, work: () => Promise<T>): Promise<T> {
  try {
    return await withDeadline(label, work);
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.error(`adminPanel ${label} failed:`, detail);
    return fallback;
  }
}

/**
 * سقف کلی پنل: تضمین می‌کند پاسخ همیشه داخل بودجهٔ inline (۱۸۰۰ms) برود.
 * اگر مراحل داخلی کند باشند، یک پنل حداقلی فوری می‌رود و بقیه ادامه می‌یابد.
 */
const SETTINGS_DEADLINE_MS = Number(process.env.SETTINGS_DEADLINE_MS) || 1500;

async function loadAdminPanelSummary(
  permissions: { canStats: boolean; canFb: boolean; canErr: boolean }
): Promise<AdminPanelStats> {
  const columns = [
    permissions.canStats
      ? "count(*) AS total_users"
      : "NULL::bigint AS total_users",
    permissions.canStats
      ? "count(*) FILTER (WHERE last_seen_at > now() - interval '24 hours') AS active_users"
      : "NULL::bigint AS active_users",
    permissions.canFb
      ? "(SELECT count(*) FROM feedback WHERE status = 'pending') AS pending_feedback"
      : "NULL::bigint AS pending_feedback",
    permissions.canErr
      ? "(SELECT count(*) FROM operational_errors WHERE resolved_at IS NULL) AS open_errors"
      : "NULL::bigint AS open_errors",
  ];
  const fromUsers = permissions.canStats ? " FROM users" : "";
  const statement = `SELECT ${columns.join(", ")}${fromUsers}`;
  const timeoutMs = panelDbStatementTimeoutMs();

  return getDb().transaction(
    async (tx) => {
      // Numeric input is validated and bounded above; raw SQL is required because
      // PostgreSQL SET utility statements do not accept bind parameters.
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${timeoutMs}ms'`));
      const [row] = await tx.execute<{
        total_users: string | number | null;
        active_users: string | number | null;
        pending_feedback: string | number | null;
        open_errors: string | number | null;
      }>(sql.raw(statement));
      if (!row) throw new Error("Admin summary query returned no row");
      const numberOrNull = (value: string | number | null) =>
        value === null ? null : Number(value);
      return {
        totalUsers: numberOrNull(row.total_users),
        activeUsers: numberOrNull(row.active_users),
        pendingFeedback: numberOrNull(row.pending_feedback),
        openErrors: numberOrNull(row.open_errors),
      };
    },
    { accessMode: "read only" }
  );
}

async function showSettings(ctx: Context) {
  let answered = false;
  let timedOut = false;
  let resolveGuard!: () => void;
  const guard = new Promise<void>((resolve) => {
    resolveGuard = resolve;
  });
  const timeout = setTimeout(() => {
    if (answered) return;
    timedOut = true;
    answered = true;
    void timeAdminPanelStage("settings.fallback_reply", async () => {
      await ctx
        .reply(
          "⚙️ <b>پنل مدیریت ربات</b>\n<i>دیتابیس کند است؛ خلاصهٔ کامل این بار نیامد. چند لحظه بعد دوباره بزن.</i>",
          {
            ...HTML,
            reply_markup: new InlineKeyboard()
              .text("📊 داشبورد", "admin:dashboard")
              .text("👥 کاربران", "admin:users:page:0")
              .row()
              .text("🔄 تلاش دوباره", "menu:settings")
              .text("🏠 منوی اصلی", "menu:home"),
          }
        )
        .catch(() => {});
    });
    resolveGuard();
  }, SETTINGS_DEADLINE_MS);

  const body = timeAdminPanelStage("settings.body", () =>
    showSettingsBody(ctx, () => {
      answered = true;
    }, () => timedOut)
  );
  try {
    await Promise.race([body, guard]);
    // Do not hold the per-admin entry lock for an unresponsive driver after the
    // fallback has been sent. The body checks timedOut after every awaited stage
    // and is observed here to avoid an unhandled rejection.
    if (timedOut) {
      void body.catch((error: unknown) => {
        console.error("adminPanel settings body failed after fallback:", error);
      });
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function showSettingsBody(
  ctx: Context,
  markAnswered: () => void,
  isTimedOut: () => boolean
) {
  const id = fromId(ctx);
  await timeAdminPanelStage("settings.cleanup", () => clearTransientAdminStates(id));
  if (isTimedOut()) return;

  // Do not misclassify a slow profile query as a non-admin response.
  let profile: AdminProfile;
  try {
    profile = await timeAdminPanelStage("settings.profile", () =>
      withDeadline("profile", () => getAdminProfile(id))
    );
  } catch (err) {
    if (isTimedOut()) return;
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.error("adminPanel profile failed:", detail);
    markAnswered();
    await ctx
      .reply("⏳ پنل الان آماده نشد (کندی موقت دیتابیس). یک بار دیگر «⚙️ تنظیمات» را بزن.")
      .catch(() => {});
    return;
  }
  if (isTimedOut()) return;

  if (!profile.isAdmin) {
    markAnswered();
    await ctx.reply(NOT_ADMIN_HINT(id));
    return;
  }

  const canStats = profile.permissions.has("dashboard") || profile.permissions.has("users_view");
  const canFb = profile.permissions.has("feedback_manage") || profile.permissions.has("dashboard");
  const canErr = profile.permissions.has("errors_view") || profile.permissions.has("dashboard");

  const [maintenance, features] = await timeAdminPanelStage("settings.status", () =>
    Promise.all([
      safePanelQuery("maintenance", false, () => getMaintenanceMode()),
      safePanelQuery("features", [] as Awaited<ReturnType<typeof getAllFeatureStates>>, () =>
        getAllFeatureStates()
      ),
    ])
  );
  if (isTimedOut()) return;

  let stats: AdminPanelStats | null = null;
  if (canStats || canFb || canErr) {
    const permissionKey = `${Number(canStats)}${Number(canFb)}${Number(canErr)}`;
    stats = await timeAdminPanelStage("settings.stats", () =>
      safePanelQuery("stats", null as AdminPanelStats | null, () =>
        getAdminPanelStats(permissionKey, () =>
          timeAdminPanelStage("settings.stats.refresh", () =>
            loadAdminPanelSummary({ canStats, canFb, canErr })
          )
        )
      )
    );
  }
  if (isTimedOut()) return;

  const totalUsers = stats?.totalUsers ?? null;
  const activeUsers = stats?.activeUsers ?? null;
  const pendingFb = stats?.pendingFeedback ?? 0;
  const openErrs = stats?.openErrors ?? 0;
  const pausedFeatures = features.filter((f) => !f.enabled);
  const lines = [
    "⚙️ <b>پنل مدیریت ربات</b>",
    `👤 نقش شما: <b>${escapeHtml(profile.title)}</b>`,
    `📡 وضعیت: ${maintenance ? "🛠 <b>حالت تعمیرات فعال</b> (کاربران عادی مسدودند)" : "🟢 <b>فعال و عادی</b>"}`,
  ];

  if (pausedFeatures.length > 0) {
    lines.push(`⏸ بخش‌های متوقف: ${pausedFeatures.map((f) => f.label).join("، ")}`);
  }

  const quickItems: string[] = [];
  if (totalUsers !== null && activeUsers !== null) {
    quickItems.push(`👥 ${totalUsers} کاربر (${activeUsers} فعال ۲۴س)`);
  }
  if (canFb && pendingFb > 0) quickItems.push(`📮 ${pendingFb} بازخورد جدید`);
  if (canErr && openErrs > 0) quickItems.push(`🚨 ${openErrs} خطای باز`);
  if (quickItems.length > 0) {
    lines.push("", quickItems.join(" · "));
  }

  lines.push("", "💡 <i>برای جستجوی کاربر، بخش «👥 کاربران» را باز کن.</i>");

  const keyboard = await safePanelQuery("keyboard", null as InlineKeyboard | null, async () =>
    settingsKeyboard(profile.permissions, profile.isOwner, {
      maintenance,
      disabledFeatures: pausedFeatures.length,
      pendingFeedback: pendingFb,
      openErrors: openErrs,
    })
  );

  if (isTimedOut()) return;
  const text = lines.join("\n");

  try {
    markAnswered();
    await timeAdminPanelStage("settings.render", () =>
      render(ctx, text, keyboard ?? new InlineKeyboard().text("🏠 منوی اصلی", "menu:home"))
    );
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    console.error("adminPanel settings render failed:", detail);
    await ctx
      .reply("⚙️ پنل مدیریت ربات\n(نمایش کامل پنل ممکن نشد؛ خطا ثبت شد.)", {
        reply_markup: new InlineKeyboard().text("🔄 تلاش دوباره", "menu:settings"),
      })
      .catch(() => {});
    throw err;
  }
}

// ---------- داشبورد و آمار ----------

async function showDashboard(ctx: Context) {
  await expireStaleBans();
  const db = getDb();
  const profile = await getAdminProfile(fromId(ctx));

  const [
    [total],
    [active24h],
    [active7d],
    [joined24h],
    [proActive],
    [banned],
    [feedbackPending],
    [openErrors],
    [doneJobs],
    [failedJobs],
    maintenance,
    features,
  ] = await Promise.all([
    db.select({ value: count() }).from(users),
    db.select({ value: count() }).from(users).where(gt(users.lastSeenAt, sql`now() - interval '24 hours'`)),
    db.select({ value: count() }).from(users).where(gt(users.lastSeenAt, sql`now() - interval '7 days'`)),
    db.select({ value: count() }).from(users).where(gt(users.createdAt, sql`now() - interval '24 hours'`)),
    db.select({ value: count() }).from(users).where(gt(users.proUntil, sql`now()`)),
    db.select({ value: count() }).from(users).where(eq(users.isBanned, true)),
    db.select({ value: count() }).from(feedback).where(eq(feedback.status, "pending")),
    db.select({ value: count() }).from(operationalErrors).where(isNull(operationalErrors.resolvedAt)),
    db
      .select({ value: count() })
      .from(voiceJobs)
      .where(and(eq(voiceJobs.status, "done"), gt(voiceJobs.createdAt, sql`now() - interval '24 hours'`))),
    db
      .select({ value: count() })
      .from(voiceJobs)
      .where(and(eq(voiceJobs.status, "failed"), gt(voiceJobs.createdAt, sql`now() - interval '24 hours'`))),
    getMaintenanceMode(),
    getAllFeatureStates(),
  ]);

  const paused = features.filter((f) => !f.enabled);
  const kb = new InlineKeyboard();
  if (feedbackPending.value > 0 && profile.permissions.has("feedback_manage")) {
    kb.text(`📮 بازخوردهای منتظر (${feedbackPending.value})`, "admin:feedback");
  }
  if (openErrors.value > 0 && profile.permissions.has("errors_view")) {
    kb.text(`🚨 خطاهای باز (${openErrors.value})`, "admin:errors");
  }
  if (
    (feedbackPending.value > 0 && profile.permissions.has("feedback_manage")) ||
    (openErrors.value > 0 && profile.permissions.has("errors_view"))
  ) {
    kb.row();
  }
  if (profile.permissions.has("users_view")) {
    kb.text("🟢 کاربران فعال ۲۴س", "admin:users:f:active")
      .text("💎 کاربران پرو", "admin:users:f:pro")
      .row();
  }
  kb.text("🔄 بروزرسانی", "admin:dashboard").text("🔙 بازگشت", "menu:settings");

  await render(
    ctx,
    [
      "📊 <b>داشبورد مدیریت</b>",
      "",
      "<b>👥 کاربران</b>",
      `▫️ کل کاربران: <b>${total.value}</b> (عضویت ۲۴س اخیر: +${joined24h.value})`,
      `▫️ فعال ۲۴ ساعت: <b>${active24h.value}</b> · فعال ۷ روز: <b>${active7d.value}</b>`,
      `▫️ اشتراک Pro فعال: <b>${proActive.value}</b>`,
      `▫️ مسدود فعلی: <b>${banned.value}</b>`,
      "",
      "<b>⚙️ عملکرد ۲۴ ساعت اخیر</b>",
      `▫️ تبدیل ویس موفق: <b>${doneJobs.value}</b> · ناموفق: <b>${failedJobs.value}</b>`,
      `▫️ بازخوردهای منتظر بررسی: <b>${feedbackPending.value}</b>`,
      `▫️ خطاهای عملیاتی باز: <b>${openErrors.value}</b>`,
      "",
      "<b>📡 وضعیت سرویس</b>",
      `▫️ حالت تعمیرات: ${maintenance ? "🔴 فعال" : "🟢 غیرفعال"}`,
      `▫️ قابلیت‌ها: ${paused.length === 0 ? "همه فعال ✅" : `متوقف: ${paused.map((p) => p.label).join("، ")}`}`,
    ].join("\n"),
    kb
  );
}

// ---------- کاربران، فیلتر سریع و جستجو ----------

async function buildUsersWhere(search: string, filter: UserFilter) {
  const term = cleanUserSearchTerm(search);
  const numericId = /^\d+$/.test(term) ? Number(term) : NaN;
  const conditions = [];

  if (term) {
    conditions.push(
      or(
        ilike(users.username, `%${escapeLike(term)}%`),
        ilike(users.firstName, `%${escapeLike(term)}%`),
        Number.isSafeInteger(numericId) && numericId > 0 ? eq(users.telegramId, numericId) : undefined
      )
    );
  }

  if (filter === "active") {
    conditions.push(gt(users.lastSeenAt, sql`now() - interval '24 hours'`));
  } else if (filter === "pro") {
    conditions.push(gt(users.proUntil, sql`now()`));
  } else if (filter === "banned") {
    conditions.push(eq(users.isBanned, true));
  } else if (filter === "admins") {
    const staffRows = await listAdmins();
    const ids = staffRows.map((a) => a.userId);
    const owner = ownerId();
    if (owner) ids.push(owner);
    conditions.push(ids.length > 0 ? inArray(users.telegramId, ids) : sql`false`);
  }

  return conditions.length > 0 ? and(...conditions) : undefined;
}

async function showUsers(ctx: Context, stateOverride?: Partial<UsersBrowseState>) {
  await expireStaleBans();
  const adminId = fromId(ctx);
  const state = stateOverride
    ? await setUsersBrowseState(adminId, stateOverride)
    : await getUsersBrowseState(adminId);

  const db = getDb();
  const where = await buildUsersWhere(state.search, state.filter);
  const [matched] = await db.select({ value: count() }).from(users).where(where);
  const totalPages = Math.max(1, Math.ceil(matched.value / PAGE_SIZE));
  const currentPage = Math.min(Math.max(0, state.page), totalPages - 1);
  if (currentPage !== state.page) {
    await setUsersBrowseState(adminId, { page: currentPage });
  }

  const orderBy = state.filter === "new" ? desc(users.createdAt) : desc(users.lastSeenAt);
  const [rows, staffRows] = await Promise.all([
    db
      .select({
        id: users.telegramId,
        username: users.username,
        firstName: users.firstName,
        banned: users.isBanned,
        banUntil: users.banUntil,
        proUntil: users.proUntil,
        lastSeen: users.lastSeenAt,
      })
      .from(users)
      .where(where)
      .orderBy(orderBy)
      .limit(PAGE_SIZE)
      .offset(currentPage * PAGE_SIZE),
    listAdmins(),
  ]);

  const staffSet = new Set(staffRows.map((s) => s.userId));
  const now = Date.now();
  const keyboard = new InlineKeyboard();

  // ردیف فیلترهای سریع
  USER_FILTERS.forEach((f, idx) => {
    const active = state.filter === f.key;
    keyboard.text(active ? `• ${f.label} •` : f.label, `admin:users:f:${f.key}`);
    if (idx === 3 || idx === USER_FILTERS.length - 1) keyboard.row();
  });

  // فهرست کاربران
  for (const user of rows) {
    const activelyBanned = isUserActivelyBanned(
      { isBanned: user.banned, banUntil: user.banUntil },
      user.id
    );
    const isPro = !!user.proUntil && user.proUntil.getTime() > now;
    const isRecent = now - user.lastSeen.getTime() < 24 * 60 * 60 * 1000;
    const icon = isOwner(user.id)
      ? "👑"
      : staffSet.has(user.id)
        ? "🛡"
        : activelyBanned
          ? "⛔️"
          : isPro
            ? "💎"
            : isRecent
              ? "🟢"
              : "👤";
    const name = user.username
      ? `@${user.username}`
      : user.firstName
        ? `${user.firstName} (${user.id})`
        : String(user.id);
    keyboard.text(`${icon} ${name}`.slice(0, 60), `admin:user:${user.id}`).row();
  }

  if (currentPage > 0) keyboard.text("⬅️ قبلی", `admin:users:page:${currentPage - 1}`);
  if (currentPage + 1 < totalPages) keyboard.text("بعدی ➡️", `admin:users:page:${currentPage + 1}`);
  if (currentPage > 0 || currentPage + 1 < totalPages) keyboard.row();

  keyboard.text("🔎 جستجو", "admin:users:search");
  if (state.search || state.filter !== "all") {
    keyboard.text("🧹 پاک‌کردن فیلتر/جستجو", "admin:users:clear");
  }
  keyboard.row().text("🔙 بازگشت به پنل", "menu:settings");

  const filterMeta = USER_FILTERS.find((f) => f.key === state.filter)?.label ?? "همه";
  const searchLine = state.search ? `\n🔎 جستجو: <code>${escapeHtml(state.search)}</code>` : "";
  await render(
    ctx,
    [
      `👥 <b>مدیریت کاربران</b> · فیلتر: <b>${filterMeta}</b>${searchLine}`,
      `${matched.value} کاربر · صفحه ${currentPage + 1} از ${totalPages}`,
      matched.value === 0 ? "\n<i>کاربری با این مشخصات پیدا نشد.</i>" : "",
    ]
      .filter(Boolean)
      .join("\n"),
    keyboard
  );
}

async function showUser(ctx: Context, id: number, backTarget = "admin:users:back") {
  await expireStaleBans();
  const db = getDb();
  const viewerId = fromId(ctx);
  const viewer = await getAdminProfile(viewerId);

  const [[user], [adminRow]] = await Promise.all([
    db.select().from(users).where(eq(users.telegramId, id)),
    db.select().from(admins).where(eq(admins.userId, id)),
  ]);

  if (!user) {
    await render(
      ctx,
      "⚠️ کاربری با این شناسه در دیتابیس ربات پیدا نشد (احتمالاً هنوز ربات را استارت نزده است).",
      new InlineKeyboard().text("⬅️ بازگشت به کاربران", "admin:users:back").row().text("⚙️ پنل", "menu:settings")
    );
    return;
  }

  const quota = await getUserQuotaSummary(id, user.proUntil);
  const activelyBanned = isUserActivelyBanned(user, id);
  const targetIsOwner = isOwner(id);
  const targetIsAdmin = targetIsOwner || !!adminRow;

  const keyboard = new InlineKeyboard();

  if (viewer.permissions.has("users_manage")) {
    // اشتراک پرو
    keyboard
      .text("💎 +۷ روز", `admin:user:pro:${id}:7`)
      .text("💎 +۳۰ روز", `admin:user:pro:${id}:30`)
      .text("💎 +۹۰ روز", `admin:user:pro:${id}:90`);
    if (quota.isPro) {
      keyboard.row().text("❌ لغو اشتراک Pro", `admin:user:pro:${id}:0`);
    }
    keyboard.row();

    // سهمیه و پیام مستقیم
    keyboard
      .text("🔄 ریست سهمیه امروز", `admin:user:qreset:${id}`)
      .text("✉️ پیام به کاربر", `admin:user:msg:${id}`)
      .row();

    // مسدودسازی (فقط برای کاربران غیر ادمین و غیر خود)
    if (!targetIsAdmin && id !== viewerId) {
      if (activelyBanned) {
        keyboard.text("✅ رفع مسدودی فوری", `admin:user:unban:${id}`).row();
      } else {
        keyboard
          .text("⛔️ ۱ ساعت", `admin:user:ban:${id}:1`)
          .text("⛔️ ۲۴ ساعت", `admin:user:ban:${id}:24`)
          .text("⛔️ ۷ روز", `admin:user:ban:${id}:168`)
          .row()
          .text("⛔️ مسدودی دائمی…", `admin:user:ban_ask:${id}`)
          .row();
      }
    }
  }

  // مدیریت نقش ادمین (ویژه ادمین اصلی)
  if (viewer.isOwner && !targetIsOwner) {
    if (adminRow) {
      keyboard.text(`🛡 تنظیمات دسترسی ادمین (${adminRow.title ?? "ادمین"})`, `admin:staff:open:${id}`).row();
    } else {
      keyboard.text("➕ ارتقا به ادمین", `admin:staff:add:${id}`).row();
    }
  }

  keyboard
    .text("🔄 بروزرسانی", `admin:user:${id}`)
    .text("⬅️ بازگشت", backTarget)
    .row()
    .text("⚙️ پنل مدیریت", "menu:settings");

  const roleText = targetIsOwner
    ? "👑 ادمین اصلی"
    : adminRow
      ? `🛡 ادمین (${escapeHtml(adminRow.title ?? "ادمین")})`
      : "👤 کاربر عادی";

  const proText =
    quota.isPro && user.proUntil
      ? `💎 فعال تا ${formatFaDate(user.proUntil)} (${remainingDaysFa(user.proUntil)})`
      : "ندارد";

  const banWhen = user.banUntil ? `تا ${formatFaDateTime(user.banUntil)}` : "دائمی";
  const banReasonText = quota.activeBanReason ? ` · دلیل: ${escapeHtml(quota.activeBanReason)}` : "";
  const statusText = activelyBanned
    ? `⛔️ مسدود (${banWhen}${banReasonText})`
    : "✅ فعال";

  await render(
    ctx,
    [
      `👤 <b>پروفایل کاربر</b> ${user.username ? `@${escapeHtml(user.username)}` : ""}`,
      `▫️ شناسه: <code>${user.telegramId}</code>`,
      `▫️ نام: ${escapeHtml(user.firstName ?? "—")} · زبان: ${escapeHtml(user.language ?? "—")}`,
      `▫️ نقش: ${roleText}`,
      `▫️ وضعیت: ${statusText}${quota.totalBans > 0 ? ` (سابقه مسدودی: ${quota.totalBans})` : ""}`,
      "",
      `💎 <b>اشتراک Pro:</b> ${proText}`,
      `📊 <b>مصرف امروز:</b> توکن ویس ${quota.tokensUsed}/${quota.tokensLimit} · ارز ${quota.coinUsed}/${quota.coinLimit}`,
      `🎙 <b>ویس ۲۴س اخیر:</b> ${quota.voiceJobs24h} مورد`,
      "",
      `📅 عضویت: ${formatFaDate(user.createdAt)}`,
      `🕒 آخرین فعالیت: ${relativeTimeFa(user.lastSeenAt)} (${formatFaDateTime(user.lastSeenAt)})`,
    ].join("\n"),
    keyboard
  );
}

// ---------- مدیریت ادمین‌های فرعی ----------

async function showStaffList(ctx: Context) {
  const list = await listAdmins();
  const names = await getUserNamesMap(list.map((a) => a.userId));
  const keyboard = new InlineKeyboard().text("➕ افزودن ادمین جدید", "admin:staff:new").row();

  for (const admin of list) {
    const userLabel = names.get(admin.userId) ?? String(admin.userId);
    keyboard
      .text(
        `🛡 ${admin.title ?? "ادمین"} · ${userLabel} (${admin.permissions.length})`.slice(0, 60),
        `admin:staff:open:${admin.userId}`
      )
      .row();
  }
  keyboard.text("🔙 بازگشت به پنل", "menu:settings");

  await render(
    ctx,
    [
      "🛡 <b>مدیریت ادمین‌ها</b>",
      `👑 ادمین اصلی: <code>${ownerId() ?? "تنظیم نشده"}</code>`,
      `👥 تعداد ادمین‌های فرعی: <b>${list.length}</b>`,
      "",
      list.length
        ? "برای تغییر مجوزها، قالب نقش یا لقب روی نام هر ادمین بزن:"
        : "هنوز ادمین فرعی اضافه نشده است. با دکمهٔ «➕ افزودن ادمین جدید» به سادگی اضافه کن.",
    ].join("\n"),
    keyboard
  );
}

async function showStaff(ctx: Context, userId: number) {
  const [admin] = await getDb().select().from(admins).where(eq(admins.userId, userId));
  if (!admin) return void (await render(ctx, "⚠️ این کاربر در فهرست ادمین‌ها نیست.", BACK));

  const names = await getUserNamesMap([userId]);
  const userLabel = names.get(userId) ?? "نامشخص";

  const keyboard = new InlineKeyboard();
  // نوار تغییر سریع قالب
  keyboard
    .text("📮 پشتیبان", `admin:staff:setup:${userId}:support`)
    .text("🛡 ناظر", `admin:staff:setup:${userId}:moderator`)
    .text("⚙️ مدیر فنی", `admin:staff:setup:${userId}:operator`)
    .row()
    .text("🌟 همه مجوزها", `admin:staff:setup:${userId}:full`)
    .text("▫️ بدون مجوز", `admin:staff:setup:${userId}:custom`)
    .row();

  // تک‌تک مجوزها
  for (const permission of ADMIN_PERMISSIONS) {
    const enabled = admin.permissions.includes(permission.key);
    keyboard
      .text(`${enabled ? "✅" : "▫️"} ${permission.label}`, `admin:staff:toggle:${userId}:${permission.key}`)
      .row();
  }

  keyboard
    .text("✏️ تغییر لقب", `admin:staff:title:${userId}`)
    .text("👤 پروفایل کاربر", `admin:user:${userId}`)
    .row()
    .text("🗑 حذف دسترسی ادمین…", `admin:staff:rm_ask:${userId}`)
    .row()
    .text("⬅️ فهرست ادمین‌ها", "admin:staff:list")
    .text("⚙️ پنل", "menu:settings");

  await render(
    ctx,
    [
      "🛡 <b>تنظیمات دسترسی ادمین</b>",
      `▫️ کاربر: ${escapeHtml(userLabel)} (<code>${userId}</code>)`,
      `▫️ لقب فعلی: <b>${escapeHtml(admin.title ?? "ادمین")}</b>`,
      `▫️ مجوزهای فعال: <b>${admin.permissions.length}</b> از ${ADMIN_PERMISSIONS.length}`,
      "",
      "می‌توانی با یک دکمه قالب آماده اعمال کنی یا مجوزها را تک‌به‌تک تغییر دهی:",
    ].join("\n"),
    keyboard
  );
}

function addAdminWizardKeyboard(userId: number) {
  return new InlineKeyboard()
    .text("📮 پشتیبان", `admin:staff:setup:${userId}:support`)
    .text("🛡 ناظر", `admin:staff:setup:${userId}:moderator`)
    .row()
    .text("⚙️ مدیر فنی", `admin:staff:setup:${userId}:operator`)
    .text("🌟 دسترسی کامل", `admin:staff:setup:${userId}:full`)
    .row()
    .text("🎛 انتخاب دستی", `admin:staff:setup:${userId}:custom`)
    .row()
    .text("❌ انصراف", "admin:staff:list");
}

async function beginAddAdmin(ctx: Context, userId: number) {
  if (!Number.isSafeInteger(userId) || userId <= 0 || isOwner(userId)) {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: "شناسهٔ کاربر معتبر نیست.", show_alert: true }).catch(() => {});
    } else {
      await ctx.reply("⚠️ شناسهٔ کاربر معتبر نیست یا متعلق به ادمین اصلی است.");
    }
    return;
  }
  const [existing] = await getDb().select({ userId: admins.userId }).from(admins).where(eq(admins.userId, userId));
  if (existing) {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: "این کاربر از قبل ادمین است." }).catch(() => {});
    }
    await showStaff(ctx, userId);
    return;
  }
  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
  const names = await getUserNamesMap([userId]);
  const nameInfo = names.get(userId);
  await render(
    ctx,
    [
      "➕ <b>افزودن ادمین جدید</b>",
      `کاربر: ${nameInfo ? `${escapeHtml(nameInfo)} · ` : ""}<code>${userId}</code>`,
      "",
      "یک قالب نقش انتخاب کن (بعداً هم می‌توانی هر مجوز و لقب را جداگانه ویرایش کنی):",
    ].join("\n"),
    addAdminWizardKeyboard(userId)
  );
}

// ---------- بازخوردها و پاسخ مستقیم ----------

async function showFeedback(ctx: Context, statusFilter: "pending" | "resolved" = "pending", page = 0) {
  const db = getDb();
  const [[pendingCount], [resolvedCount]] = await Promise.all([
    db.select({ value: count() }).from(feedback).where(eq(feedback.status, "pending")),
    db.select({ value: count() }).from(feedback).where(eq(feedback.status, "resolved")),
  ]);

  const total = statusFilter === "pending" ? pendingCount.value : resolvedCount.value;
  const totalPages = Math.max(1, Math.ceil(total / FEEDBACK_PAGE_SIZE));
  const currentPage = Math.min(Math.max(0, page), totalPages - 1);

  const rows = await db
    .select()
    .from(feedback)
    .where(eq(feedback.status, statusFilter))
    .orderBy(statusFilter === "pending" ? feedback.id : desc(feedback.id))
    .limit(FEEDBACK_PAGE_SIZE)
    .offset(currentPage * FEEDBACK_PAGE_SIZE);

  const names = await getUserNamesMap(rows.map((r) => r.userId));
  const keyboard = new InlineKeyboard()
    .text(
      `${statusFilter === "pending" ? "• " : ""}⏳ در انتظار (${pendingCount.value})`,
      "admin:fb:list:pending:0"
    )
    .text(
      `${statusFilter === "resolved" ? "• " : ""}✅ بررسی‌شده (${resolvedCount.value})`,
      "admin:fb:list:resolved:0"
    )
    .row();

  for (const item of rows) {
    const who = names.get(item.userId) ?? String(item.userId);
    const snippet = item.message.replace(/\s+/g, " ").slice(0, 24);
    keyboard
      .text(`📮 #${item.id} · ${who}: ${snippet}`.slice(0, 60), `admin:feedback:item:${item.id}`)
      .row();
  }

  if (currentPage > 0) {
    keyboard.text("⬅️ قبلی", `admin:fb:list:${statusFilter}:${currentPage - 1}`);
  }
  if (currentPage + 1 < totalPages) {
    keyboard.text("بعدی ➡️", `admin:fb:list:${statusFilter}:${currentPage + 1}`);
  }
  if (currentPage > 0 || currentPage + 1 < totalPages) keyboard.row();
  keyboard.text("🔙 بازگشت به پنل", "menu:settings");

  await render(
    ctx,
    [
      "📮 <b>مدیریت بازخوردها</b>",
      `وضعیت: <b>${statusFilter === "pending" ? "در انتظار بررسی" : "بررسی‌شده"}</b> · صفحه ${currentPage + 1} از ${totalPages}`,
      total === 0 ? "\n✅ موردی در این بخش وجود ندارد." : "\nبرای مشاهدهٔ متن کامل و پاسخ‌دادن به کاربر روی مورد دلخواه بزن:",
    ].join("\n"),
    keyboard
  );
}

async function showFeedbackItem(ctx: Context, id: number) {
  const [item] = await getDb().select().from(feedback).where(eq(feedback.id, id));
  if (!item) return void (await render(ctx, "⚠️ این بازخورد پیدا نشد.", BACK));

  const viewer = await getAdminProfile(fromId(ctx));
  const names = await getUserNamesMap([item.userId, ...(item.handledBy ? [item.handledBy] : [])]);
  const senderLabel = names.get(item.userId) ?? String(item.userId);

  const keyboard = new InlineKeyboard().text("💬 پاسخ به کاربر", `admin:fb:reply:${id}`);
  if (item.status === "pending") {
    keyboard.text("✅ بستن بدون پاسخ", `admin:feedback:close:${id}`);
  } else {
    keyboard.text("↩️ بازگشایی", `admin:fb:reopen:${id}`);
  }
  keyboard.row().text("🗑 حذف بازخورد", `admin:fb:delete:${id}`).row();

  if (viewer.permissions.has("users_view")) {
    keyboard.text("👤 مشاهده پروفایل کاربر", `admin:fb:user:${item.userId}:${id}`).row();
  }

  const returnList = item.status === "pending" ? "admin:fb:list:pending:0" : "admin:fb:list:resolved:0";
  keyboard.text("⬅️ فهرست بازخوردها", returnList).text("⚙️ پنل", "menu:settings");

  const statusLine =
    item.status === "pending"
      ? "⏳ در انتظار بررسی"
      : `✅ بررسی‌شده${item.handledBy ? ` توسط ${escapeHtml(names.get(item.handledBy) ?? String(item.handledBy))}` : ""}`;

  await render(
    ctx,
    [
      `📮 <b>بازخورد #${id}</b>`,
      `▫️ فرستنده: ${escapeHtml(senderLabel)} (<code>${item.userId}</code>)`,
      `▫️ وضعیت: ${statusLine}`,
      `▫️ زمان ثبت: ${formatFaDateTime(item.createdAt)}`,
      "",
      `${escapeHtml(item.message).slice(0, 2800)}`,
    ].join("\n"),
    keyboard
  );
}

async function showFeedbackDeleteConfirmation(ctx: Context, id: number) {
  const [item] = await getDb()
    .select({ id: feedback.id, message: feedback.message })
    .from(feedback)
    .where(eq(feedback.id, id));
  if (!item) {
    return void (await render(
      ctx,
      "⚠️ این بازخورد پیدا نشد یا قبلاً حذف شده است.",
      new InlineKeyboard().text("📮 فهرست بازخوردها", "admin:feedback")
    ));
  }

  const keyboard = new InlineKeyboard()
    .text("🗑 حذف دائمی", `admin:fb:delete:confirm:${id}`)
    .text("↩️ انصراف", `admin:feedback:item:${id}`);
  await render(
    ctx,
    [
      "🗑 <b>تأیید حذف بازخورد</b>",
      "",
      `آیا از حذف دائمی بازخورد <code>#${id}</code> مطمئنی؟`,
      "",
      `«${escapeHtml(item.message).slice(0, 500)}»`,
      "",
      "این عملیات قابل بازگشت نیست.",
    ].join("\n"),
    keyboard
  );
}

// ---------- صفحات تنظیمات، تعمیرات، قابلیت‌ها، نرخ، راهنما، استیکر ----------

async function showMaintenance(ctx: Context) {
  const enabled = await getMaintenanceMode();
  await render(
    ctx,
    [
      "🛠 <b>حالت تعمیرات ربات</b>",
      `وضعیت فعلی: ${enabled ? "🔴 <b>فعال (ربات برای کاربران عادی قفل است)</b>" : "🟢 <b>غیرفعال (ربات برای همه باز است)</b>"}`,
      "",
      "در زمان فعال‌بودن حالت تعمیرات، کاربران عادی پیام «در حال تعمیر» دریافت می‌کنند اما ادمین‌ها بدون محدودیت به همهٔ بخش‌ها دسترسی دارند.",
    ].join("\n"),
    new InlineKeyboard()
      .text(
        enabled ? "🟢 خاموش‌کردن حالت تعمیرات" : "🔴 روشن‌کردن حالت تعمیرات",
        "admin:maintenance:toggle"
      )
      .row()
      .text("🔙 بازگشت به پنل", "menu:settings")
  );
}

async function showFeatures(ctx: Context) {
  const states = await getAllFeatureStates();
  const keyboard = new InlineKeyboard();
  for (const item of states) {
    keyboard
      .text(
        `${item.enabled ? "🟢 فعال" : "⏸ متوقف"} · ${item.emoji} ${item.label}`,
        `admin:feature:${item.key}`
      )
      .row();
  }
  if (states.some((s) => !s.enabled)) {
    keyboard.text("✅ فعال‌سازی همهٔ قابلیت‌ها", "admin:features:enable_all").row();
  }
  keyboard.text("🔙 بازگشت به پنل", "menu:settings");

  await render(
    ctx,
    [
      "🎛 <b>مدیریت قابلیت‌های ربات</b>",
      "با زدن روی هر قابلیت، وضعیت آن برای کاربران عادی فوراً تغییر می‌کند (ادمین‌ها همچنان برای تست دسترسی دارند):",
    ].join("\n"),
    keyboard
  );
}

async function showRateLimit(ctx: Context) {
  const settings = await getAdminRateLimit();
  const redisConfigured = Boolean(
    (process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL) &&
      (process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN)
  );
  const kb = new InlineKeyboard();
  RATE_LIMIT_PRESETS.forEach((p, idx) => {
    const active = p.limit === settings.limit && p.windowSeconds === settings.windowSeconds;
    kb.text(`${active ? "✅ " : ""}${p.label}`, `admin:rate:preset:${p.limit}:${p.windowSeconds}`);
    if (idx % 2 === 1) kb.row();
  });
  kb.text("✏️ عدد دلخواه", "admin:rate:set").row().text("🔙 بازگشت به پنل", "menu:settings");

  await render(
    ctx,
    [
      "⏱ <b>محدودیت نرخ پیام ( ضد اسپم )</b>",
      `▫️ مقدار فعلی: <b>${settings.limit} پیام در ${settings.windowSeconds} ثانیه</b>`,
      `▫️ وضعیت Redis: ${redisConfigured ? "🟢 متصل و فعال" : "⚠️ تنظیم نشده (محدودیت اعمال نمی‌شود)"}`,
      "",
      "یکی از گزینه‌های استاندارد را با یک کلیک انتخاب کن یا مقدار دلخواه بفرست:",
    ].join("\n"),
    kb
  );
}

// ---------- متن ورودی دکمه‌های منو ----------

async function showIntroManager(ctx: Context) {
  const intros = await getAllButtonIntros();
  const customCount = [...intros.values()].filter(Boolean).length;

  const kb = new InlineKeyboard();
  const lines = [
    "🔤 <b>متن پیام دکمه‌های منو</b>",
    customCount > 0 ? `وضعیت: <b>${customCount} دکمه متن اختصاصی دارد</b>` : "وضعیت: همه روی متن خود ربات",
    "",
    "برای هر دکمه یک متن بفرست؛ همان متن (بدون هیچ تغییری) به‌جای پاسخ ربات فرستاده می‌شود.",
    "با «🔁 برگشت به متن خود ربات» هر دکمه جدا برمی‌گردد؛ بقیه دست‌نخورده می‌مانند.",
    "",
    ...BUTTON_INTRO_BUTTONS.map((entry) => {
      const text = intros.get(entry.key);
      return text
        ? `▫️ ${BTN[entry.btn]} — <b>متن شما ✅</b> (${[...text].length} نویسه)`
        : `▫️ ${BTN[entry.btn]} — متن خود ربات`;
    }),
  ];

  BUTTON_INTRO_BUTTONS.forEach((entry) => {
    const hasCustom = Boolean(intros.get(entry.key));
    kb.text(`${hasCustom ? "✅" : "▫️"} ${BTN[entry.btn]}`, `admin:intro:edit:${entry.key}`).row();
    if (hasCustom) {
      kb.text("🔁 برگشت به متن خود ربات", `admin:intro:reset:${entry.key}`).row();
    }
  });
  kb.text("🔙 بازگشت به پنل", "menu:settings");

  await render(ctx, lines.join("\n"), kb);
}

async function showStickerManager(ctx: Context) {
  const current = await getThinkingSticker();
  const kb = new InlineKeyboard().text("📤 ارسال استیکر جدید", "admin:sticker:set");
  if (current) {
    kb.text("👁 نمایش فعلی", "admin:sticker:preview").row();
    kb.text("🗑 بازنشانی به 🔎", "admin:sticker:reset").row();
  } else {
    kb.row();
  }
  kb.text("🔙 بازگشت به پنل", "menu:settings");

  await render(
    ctx,
    [
      "🎞 <b>استیکر پردازش (فکرکردن ربات)</b>",
      `وضعیت فعلی: ${current ? "<b>استیکر اختصاصی تنظیم شده است ✅</b>" : "<b>پیش‌فرض (ایموجی 🔎)</b>"}`,
      "",
      "این استیکر هنگام پردازش ویس نمایش داده می‌شود و پس از آماده شدن پاسخ به صورت خودکار پاک می‌شود.",
    ].join("\n"),
    kb
  );
}

// ---------- خطاها و گزارش اقدامات ----------

async function showErrors(ctx: Context, filter: "open" | "resolved" = "open", page = 0) {
  const db = getDb();
  const where =
    filter === "open" ? isNull(operationalErrors.resolvedAt) : isNotNull(operationalErrors.resolvedAt);

  const [[openCount], [resolvedCount]] = await Promise.all([
    db.select({ value: count() }).from(operationalErrors).where(isNull(operationalErrors.resolvedAt)),
    db.select({ value: count() }).from(operationalErrors).where(isNotNull(operationalErrors.resolvedAt)),
  ]);

  const total = filter === "open" ? openCount.value : resolvedCount.value;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.min(Math.max(0, page), totalPages - 1);

  const rows = await db
    .select()
    .from(operationalErrors)
    .where(where)
    .orderBy(desc(operationalErrors.lastSeenAt))
    .limit(PAGE_SIZE)
    .offset(currentPage * PAGE_SIZE);

  const keyboard = new InlineKeyboard()
    .text(`${filter === "open" ? "• " : ""}🔴 حل‌نشده (${openCount.value})`, "admin:err:list:open:0")
    .text(`${filter === "resolved" ? "• " : ""}✅ حل‌شده (${resolvedCount.value})`, "admin:err:list:resolved:0")
    .row();

  for (const row of rows) {
    const badge = filter === "open" ? "🚨" : "✅";
    keyboard
      .text(`${badge} ${row.source} · ${row.occurrences}×`.slice(0, 60), `admin:error:${row.id}`)
      .row();
  }

  if (currentPage > 0) keyboard.text("⬅️ قبلی", `admin:err:list:${filter}:${currentPage - 1}`);
  if (currentPage + 1 < totalPages) keyboard.text("بعدی ➡️", `admin:err:list:${filter}:${currentPage + 1}`);
  if (currentPage > 0 || currentPage + 1 < totalPages) keyboard.row();

  if (filter === "open" && openCount.value > 0) {
    keyboard.text("✅ بستن همهٔ خطاهای باز", "admin:errors:resolve_all");
  }
  keyboard.text("🧹 پاک‌سازی +۳۰ روز", "admin:errors:cleanup").row();
  keyboard.text("🔙 بازگشت به پنل", "menu:settings");

  await render(
    ctx,
    [
      "🚨 <b>خطاهای عملیاتی سامانه</b>",
      `نمایش: <b>${filter === "open" ? "حل‌نشده" : "حل‌شده"}</b> · صفحه ${currentPage + 1} از ${totalPages}`,
      total === 0 ? "\n✅ هیچ خطایی در این فهرست وجود ندارد." : "\nبرای مشاهدهٔ جزئیات کامل روی خطا بزن:",
    ].join("\n"),
    keyboard
  );
}

async function showAuditLogs(ctx: Context, category: AuditCategory = "all", page = 0) {
  const db = getDb();
  const where =
    category === "users"
      ? ilike(adminAuditLogs.action, "user.%")
      : category === "staff"
        ? ilike(adminAuditLogs.action, "admin.%")
        : category === "settings"
          ? and(
              sql`${adminAuditLogs.action} not ilike 'user.%'`,
              sql`${adminAuditLogs.action} not ilike 'admin.%'`
            )
          : undefined;

  const [totalRow] = await db.select({ value: count() }).from(adminAuditLogs).where(where);
  const totalPages = Math.max(1, Math.ceil(totalRow.value / PAGE_SIZE));
  const currentPage = Math.min(Math.max(0, page), totalPages - 1);

  const rows = await db
    .select()
    .from(adminAuditLogs)
    .where(where)
    .orderBy(desc(adminAuditLogs.id))
    .limit(PAGE_SIZE)
    .offset(currentPage * PAGE_SIZE);

  const relatedIds: number[] = [];
  for (const r of rows) {
    if (r.actorId > 0) relatedIds.push(r.actorId);
    if (r.targetId && r.targetId > 0) relatedIds.push(r.targetId);
  }
  const names = await getUserNamesMap(relatedIds);

  const cats: { key: AuditCategory; label: string }[] = [
    { key: "all", label: "همه" },
    { key: "users", label: "👥 کاربران" },
    { key: "settings", label: "⚙️ تنظیمات" },
    { key: "staff", label: "🛡 ادمین‌ها" },
  ];

  const kb = new InlineKeyboard();
  for (const c of cats) {
    kb.text(c.key === category ? `• ${c.label} •` : c.label, `admin:audit:${c.key}:0`);
  }
  kb.row();

  if (currentPage > 0) kb.text("⬅️ قبلی", `admin:audit:${category}:${currentPage - 1}`);
  if (currentPage + 1 < totalPages) kb.text("بعدی ➡️", `admin:audit:${category}:${currentPage + 1}`);
  if (currentPage > 0 || currentPage + 1 < totalPages) kb.row();
  kb.text("🔄 بروزرسانی", `admin:audit:${category}:${currentPage}`).text("🔙 بازگشت", "menu:settings");

  const body = rows.length
    ? rows
        .map((row) => {
          const actorLabel =
            row.actorId === 0
              ? "پنل وب"
              : `${escapeHtml(names.get(row.actorId) ?? String(row.actorId))}`;
          const targetPart = row.targetId
            ? ` ← هدف: <code>${row.targetId}</code>${names.has(row.targetId) ? ` (${escapeHtml(names.get(row.targetId)!)})` : ""}`
            : "";
          const descText = escapeHtml(formatAuditAction(row.action, row.details));
          return `▫️ <b>${descText}</b>\n   توسط ${actorLabel}${targetPart} · ${formatFaDateTime(row.createdAt)}`;
        })
        .join("\n\n")
    : "هنوز اقدامی در این دسته ثبت نشده است.";

  await render(
    ctx,
    `🧾 <b>گزارش اقدامات مدیریتی</b> (صفحه ${currentPage + 1} از ${totalPages})\n\n${body}`,
    kb
  );
}

// ---------- جستجوی هوشمند کاربر با آیدی، یوزرنیم یا فوروارد ----------

async function resolveSingleUserByQuery(rawQuery: string): Promise<number | null> {
  const cleaned = cleanUserSearchTerm(rawQuery);
  const asId = parsePositiveInt(cleaned);
  if (asId) {
    const [u] = await getDb()
      .select({ id: users.telegramId })
      .from(users)
      .where(eq(users.telegramId, asId));
    return u?.id ?? asId;
  }
  if (/^[a-zA-Z0-9_]{3,32}$/.test(cleaned)) {
    const matches = await getDb()
      .select({ id: users.telegramId })
      .from(users)
      .where(ilike(users.username, escapeLike(cleaned)))
      .limit(2);
    if (matches.length === 1) return matches[0].id;
  }
  return null;
}

// ---------- تشخیص دقیق دلیل رد شدن دسترسی ----------

/**
 * وقتی پنل باز نمی‌شود، کاربر باید بداند «چرا»؛ پیام مبهم «فقط ادمین» باعث
 * اشتباه گرفتن این حالت با خرابی دکمه می‌شود.
 */
function adminAccessDiagnosis(uid: number): string {
  const owner = ownerId();
  if (!owner) {
    return "⚠️ پنل مدیریت هنوز پیکربندی نشده است:\nمتغیر محیطی OWNER_ID در تنظیمات ربات خالی است.\nآن را با آیدی عددی خودتان پر کنید و ربات را دوباره دیپلوی کنید.";
  }
  if (owner !== uid) {
    return `⛔️ شما ادمین این ربات نیستید.\nمالک ثبت‌شده با آیدی دیگری تنظیم شده است.\nآیدی عددی شما: ${uid}`;
  }
  return "⛔️ فقط ادمین.";
}

const NOT_ADMIN_SHORT = "⛔️ فقط ادمین — OWNER_ID تنظیم نشده یا آیدی شما ادمین نیست.";
const NOT_ADMIN_HINT = (uid: number) => adminAccessDiagnosis(uid);

// ---------- ثبت هندلرهای تلگرام ----------

/**
 * باز کردن پنل برای هر ورودی (دکمه یا دستور).
 * چرا جدا شده: هندلر عمیق در bot.ts هنگام تنظیم نشدن OWNER_ID بی‌صدا رد می‌شد
 * و کاربر فقط «به دکمه‌های پایین مراجعه کن» می‌گرفت.
 */
export async function openAdminPanel(ctx: Context): Promise<void> {
  await showSettings(ctx);
}

export function registerAdminPanel(bot: Bot) {
  // ورود به پنل ادمین فقط با دکمهٔ «⚙️ تنظیمات» (هیچ دستوری برای پنل وجود ندارد)
  bot.hears(BTN.settings, async (ctx) => {
    const uid = fromId(ctx);
    // هر خطای این مسیر قبلاً بی‌صدا بالا می‌رفت و کاربر سکوت مطلق می‌دید.
    try {
      if (!(await isAdminUser(uid))) {
        await ctx.reply(NOT_ADMIN_HINT(uid));
        return;
      }
      await clearMode(uid).catch(() => {});
      await showSettings(ctx);
    } catch (err) {
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.error("adminPanel settings entry failed:", detail);
      await logOperationalError("adminPanel.settings", err);
      await ctx
        .reply("⚠️ باز کردن پنل با خطا مواجه شد. یک بار دیگر تلاش کن؛ اگر تکرار شد به مالک بگو.", {
          reply_markup: new InlineKeyboard().text("🔄 تلاش دوباره", "menu:settings"),
        })
        .catch(() => {});
    }
  });

  const startFeedback = async (ctx: Context) => {
    const userId = fromId(ctx);
    await clearMode(userId);
    await takePendingSticker(userId);
    await setAdminInput(userId, { kind: "feedback", back: "menu:home" });
    const markup = cancelMenu("نظرت رو بنویس و بفرست ✍️");
    if (await sendButtonIntro(ctx, "feedback", markup)) return;
    await ctx.reply(
      "📮 <b>نظرت چیه؟</b>\nانتقاد یا پیشنهادت رو همین‌جا بنویس (۱۰ تا ۲۰۰۰ نویسه):",
      { ...HTML, reply_markup: markup }
    );
  };
  bot.command("comment", startFeedback);
  // پشتیبانی از کیبوردهای قدیمی که هنوز در چت کاربران نمایش داده می‌شوند.
  bot.hears(BTN.feedback, startFeedback);

  // پشتیبانی از فوروارد پیام غیرمتنی (مثلاً عکس/ویس) هنگام جستجوی کاربر یا افزودن ادمین
  bot.on("message", async (ctx, next) => {
    if ("text" in ctx.message && typeof ctx.message.text === "string") return next();
    const origin = ctx.message.forward_origin;
    if (!origin) return next();

    const pending = await getAdminInput(ctx.from.id);
    if (!pending || (pending.kind !== "search" && pending.kind !== "staff_add")) return next();

    if (origin.type === "hidden_user") {
      await ctx.reply("⚠️ حریم خصوصی فوروارد این کاربر بسته است. لطفاً آیدی عددی یا @نام_کاربری او را بفرست.");
      return;
    }
    if (origin.type === "user") {
      await takeAdminInput(ctx.from.id);
      if (pending.kind === "search") {
        if (await hasAdminPermission(ctx.from.id, "users_view")) {
          await showUser(ctx, origin.sender_user.id);
        }
      } else if (pending.kind === "staff_add" && isOwner(ctx.from.id)) {
        await beginAddAdmin(ctx, origin.sender_user.id);
      }
      return;
    }
    return next();
  });

  // پردازش ورودی‌های متنی منتظر (بدون تداخل با دکمه‌های منو یا دستورات /)
  // نکته: هیچ trimming یا تغییر دیگری روی متن انجام نمی‌شود تا متن راهنما
  // دقیقاً همان‌طور که ادمین فرستاده ذخیره و نمایش داده شود.
  bot.on("message:text", async (ctx, next) => {
    const rawText = ctx.message.text;
    if (rawText.startsWith("/") || ALL_MENU_BUTTONS.has(rawText)) {
      await clearAdminInput(ctx.from.id).catch(() => {});
      return next();
    }

    const state = await takeAdminInput(ctx.from.id);
    if (!state) return next();
    const text = rawText;
    const origin = ctx.message.forward_origin;

    if (state.kind === "feedback") {
      if ([...text].length < 10 || [...text].length > 2000) {
        await promptInput(ctx, "⚠️ متن باید ۱۰ تا ۲۰۰۰ نویسه باشه؛\nدوباره بفرست:", state, state.back);
        return;
      }
      const [created] = await getDb()
        .insert(feedback)
        .values({ userId: ctx.from.id, message: text })
        .returning({ id: feedback.id });
      await ctx.reply("✅ بازخوردت ثبت شد. مرسی از وقتت! 🙏", {
        reply_markup: mainMenu(await isAdminUser(ctx.from.id)),
      });
      const recipients = await getAdminsWithPermission("feedback_manage");
      const sender = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name;
      for (const adminId of recipients) {
        if (adminId === ctx.from.id && recipients.length > 1) continue;
        await ctx.api
          .sendMessage(adminId, `📮 بازخورد جدید #${created.id} از ${sender} ثبت شد.`, {
            reply_markup: new InlineKeyboard().text(
              `📮 مشاهده و پاسخ (#${created.id})`,
              `admin:feedback:item:${created.id}`
            ),
          })
          .catch((e) => console.error("feedback notification error:", e));
      }
      return;
    }

    if (state.kind === "search") {
      if (!(await hasAdminPermission(ctx.from.id, "users_view"))) {
        return void (await ctx.reply("⛔️ دسترسی جستجوی کاربران برای شما فعال نیست."));
      }
      if (origin?.type === "user") {
        await showUser(ctx, origin.sender_user.id);
        return;
      }
      if (origin?.type === "hidden_user") {
        await promptInput(
          ctx,
          "⚠️ فوروارد این کاربر مخفی است؛ لطفاً آیدی عددی یا @نام_کاربری او را بفرست:",
          state,
          state.back
        );
        return;
      }
      if (text.length > 64) {
        await promptInput(ctx, "⚠️ عبارت جستجو حداکثر ۶۴ نویسه است؛ دوباره بفرست:", state, state.back);
        return;
      }
      const cleaned = cleanUserSearchTerm(text);
      const directId = await resolveSingleUserByQuery(text);
      if (
        directId !== null &&
        (parsePositiveInt(cleaned) !== null || text.startsWith("@") || text.includes("t.me/"))
      ) {
        await setUsersBrowseState(ctx.from.id, { search: cleaned, filter: "all", page: 0 });
        await showUser(ctx, directId);
        return;
      }
      await showUsers(ctx, { search: cleaned, filter: "all", page: 0 });
      return;
    }

    if (state.kind === "staff_add") {
      if (!isOwner(ctx.from.id)) return void (await ctx.reply("⛔️ فقط ادمین اصلی."));
      if (origin?.type === "user") {
        await beginAddAdmin(ctx, origin.sender_user.id);
        return;
      }
      if (origin?.type === "hidden_user") {
        await promptInput(
          ctx,
          "⚠️ فوروارد این کاربر مخفی است؛ آیدی عددی یا @نام_کاربری او را بفرست:",
          state,
          "admin:staff:list"
        );
        return;
      }
      const resolved = await resolveSingleUserByQuery(text);
      if (!resolved) {
        await promptInput(
          ctx,
          "⚠️ کاربر پیدا نشد. آیدی عددی معتبر (یا @نام_کاربری کاربری که ربات را استارت زده) بفرست:",
          state,
          "admin:staff:list"
        );
        return;
      }
      await beginAddAdmin(ctx, resolved);
      return;
    }

    if (state.kind === "title" && state.target) {
      if (!isOwner(ctx.from.id)) return void (await ctx.reply("⛔️ فقط ادمین اصلی."));
      if ([...text].length < 2 || [...text].length > 32 || /[\u0000-\u001f]/.test(text)) {
        await promptInput(ctx, "⚠️ لقب باید بین ۲ تا ۳۲ نویسه باشد؛ دوباره بفرست:", state, state.back);
        return;
      }
      await updateAdmin(state.target, { title: text });
      await recordAdminAction(ctx.from.id, "admin.title.update", state.target, { title: text });
      await ctx.reply(`✅ لقب ادمین به «${text}» تغییر کرد.`);
      await showStaff(ctx, state.target);
      return;
    }

    if (state.kind === "rate") {
      if (!(await hasAdminPermission(ctx.from.id, "rate_limit_manage"))) {
        return void (await ctx.reply("⛔️ دسترسی تغییر محدودیت نرخ را ندارید."));
      }
      const normalized = normalizeDigits(text);
      const match = /^(\d{1,3})[\s,،/:]+(\d{1,2})$/.exec(normalized);
      if (!match) {
        await promptInput(
          ctx,
          "⚠️ دو عدد بفرست: تعداد پیام (۱ تا ۱۰۰) و بازه به ثانیه (۱ تا ۶۰)، مثلاً <code>10 5</code>:",
          state,
          "admin:rate"
        );
        return;
      }
      const settings = { limit: Number(match[1]), windowSeconds: Number(match[2]) };
      if (
        settings.limit < 1 ||
        settings.limit > 100 ||
        settings.windowSeconds < 1 ||
        settings.windowSeconds > 60
      ) {
        await promptInput(ctx, "⚠️ مقادیر خارج از محدوده‌اند (۱..۱۰۰ و ۱..۶۰). نمونه: <code>10 5</code>", state, "admin:rate");
        return;
      }
      await setAdminRateLimit(settings);
      await recordAdminAction(ctx.from.id, "rate_limit.update", null, settings);
      await ctx.reply(`✅ محدودیت نرخ به ${settings.limit} پیام در ${settings.windowSeconds} ثانیه تغییر کرد.`);
      await showRateLimit(ctx);
      return;
    }

    if (state.kind === "intro") {
      if (!(await hasAdminPermission(ctx.from.id, "help_manage"))) {
        return void (await ctx.reply("⛔️ دسترسی ویرایش متن دکمه‌ها برای شما فعال نیست."));
      }
      const key = state.buttonIntroKey;
      const entry = BUTTON_INTRO_BUTTONS.find((item) => item.key === key);
      if (!key || !entry) {
        await clearAdminInput(ctx.from.id).catch(() => {});
        return void (await ctx.reply("⚠️ دکمه نامشخص است؛ از پنل دوباره شروع کن."));
      }
      // متن و قالب‌بندی (entities: بولد، نقل‌قول و ...) دقیقاً همان‌طور که آمده ذخیره می‌شود.
      const length = [...text].length;
      if (length < 1 || length > 3500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
        await promptInput(
          ctx,
          "⚠️ متن باید بین ۱ تا ۳۵۰۰ نویسه باشد؛ دوباره بفرست:",
          state,
          `admin:intro:edit:${key}`
        );
        return;
      }
      await setButtonIntro(key, text, ctx.message?.entities);
      await recordAdminAction(ctx.from.id, "button_intro.update", null, { button: key, length });
      await ctx.reply(`✅ متن دکمهٔ «${BTN[entry.btn]}» با حفظ کامل قالب‌بندی ذخیره شد و از این پس همان متن برای کاربران می‌رود.`);
      await showIntroManager(ctx);
      return;
    }

    if (state.kind === "feedback_reply" && state.target) {
      if (!(await hasAdminPermission(ctx.from.id, "feedback_manage"))) {
        return void (await ctx.reply("⛔️ دسترسی مدیریت بازخورد برای شما فعال نیست."));
      }
      if ([...text].length < 2 || [...text].length > 2000) {
        await promptInput(ctx, "⚠️ متن پاسخ باید بین ۲ تا ۲۰۰۰ نویسه باشد؛ دوباره بفرست:", state, state.back);
        return;
      }
      const [item] = await getDb().select().from(feedback).where(eq(feedback.id, state.target));
      if (!item) {
        await ctx.reply("⚠️ این بازخورد پیدا نشد.");
        return;
      }
      let delivered = true;
      await ctx.api
        .sendMessage(
          item.userId,
          `📩 <b>پاسخ پشتیبانی به پیام شما (#${item.id}):</b>\n\n${escapeHtml(text)}`,
          HTML
        )
        .catch(() => {
          delivered = false;
        });
      await getDb()
        .update(feedback)
        .set({ status: "resolved", handledBy: ctx.from.id, handledAt: new Date() })
        .where(eq(feedback.id, item.id));
      await recordAdminAction(ctx.from.id, "feedback.reply", item.userId, {
        feedbackId: item.id,
        delivered,
      });
      await ctx.reply(
        delivered
          ? `✅ پاسخ شما برای کاربر ارسال شد و بازخورد #${item.id} بسته شد.`
          : `⚠️ ارسال پیام به کاربر ناموفق بود (احتمالاً ربات را بلاک کرده)، اما بازخورد #${item.id} بسته شد.`
      );
      await showFeedbackItem(ctx, item.id);
      return;
    }

    if (state.kind === "user_message" && state.target) {
      if (!(await hasAdminPermission(ctx.from.id, "users_manage"))) {
        return void (await ctx.reply("⛔️ دسترسی ارسال پیام به کاربر برای شما فعال نیست."));
      }
      if ([...text].length < 2 || [...text].length > 2000) {
        await promptInput(ctx, "⚠️ متن پیام باید بین ۲ تا ۲۰۰۰ نویسه باشد؛ دوباره بفرست:", state, state.back);
        return;
      }
      let delivered = true;
      await ctx.api
        .sendMessage(
          state.target,
          `📩 <b>پیام از طرف مدیریت ربات:</b>\n\n${escapeHtml(text)}`,
          HTML
        )
        .catch(() => {
          delivered = false;
        });
      await recordAdminAction(ctx.from.id, "user.message.send", state.target, { delivered });
      await ctx.reply(
        delivered
          ? "✅ پیام با موفقیت برای کاربر ارسال شد."
          : "⚠️ ارسال پیام ممکن نشد (کاربر ربات را مسدود یا متوقف کرده است)."
      );
      await showUser(ctx, state.target);
      return;
    }

    return next();
  });

  // انصراف از ورودی متنی (بازگشت مستقیم یک‌کلیکی به همان صفحهٔ قبلی)
  bot.callbackQuery(/^admin:input:cancel(?::(.+))?$/, async (ctx) => {
    await clearTransientAdminStates(ctx.from.id);
    await ctx.answerCallbackQuery({ text: "عملیات لغو شد" });
    const back = ctx.match[1];
    if (back && back !== "menu:home" && (await isAdminUser(ctx.from.id))) {
      if (back === "admin:users:back" || back === "admin:users") {
        await showUsers(ctx);
      } else if (back === "admin:intro") {
        await showIntroManager(ctx);
      } else if (back.startsWith("admin:intro:edit:")) {
        await showIntroManager(ctx);
      } else if (back === "admin:rate") {
        await showRateLimit(ctx);
      } else if (back === "admin:staff:list") {
        await showStaffList(ctx);
      } else if (back.startsWith("admin:staff:open:")) {
        await showStaff(ctx, Number(back.slice("admin:staff:open:".length)));
      } else if (back.startsWith("admin:user:")) {
        await showUser(ctx, Number(back.slice("admin:user:".length)));
      } else if (back.startsWith("admin:feedback:item:")) {
        await showFeedbackItem(ctx, Number(back.slice("admin:feedback:item:".length)));
      } else {
        await showSettings(ctx);
      }
      return;
    }
    await render(ctx, "✅ عملیات لغو شد.", new InlineKeyboard().text("🏠 منوی اصلی", "menu:home"));
  });

  // هر ناوبری در پنل ادمین حالت‌های موقت رهاشده را پاک می‌کند تا تداخلی پیش نیاید
  bot.callbackQuery(/^admin:(?!input:cancel|sticker:preview)/, async (ctx, next) => {
    await clearTransientAdminStates(ctx.from.id);
    return next();
  });

  bot.callbackQuery("menu:settings", async (ctx) => {
    // adminPanelEntryGuard acknowledges this callback before DB-backed middleware.
    if (!(await isAdminUser(ctx.from.id))) {
      await ctx.reply(NOT_ADMIN_SHORT);
      return;
    }
    await showSettings(ctx);
  });

  bot.callbackQuery("admin:dashboard", async (ctx) => {
    // adminPanelEntryGuard acknowledges and locks this callback before DB work.
    if (!(await permitted(ctx, "dashboard", true))) return;
    await showDashboard(ctx);
  });

  // ---------- متن پیام دکمه‌های منو ----------

  bot.callbackQuery("admin:intro", async (ctx) => {
    if (!(await permitted(ctx, "help_manage"))) return;
    await ctx.answerCallbackQuery();
    await showIntroManager(ctx);
  });

  bot.callbackQuery(/^admin:intro:edit:(.+)$/, async (ctx) => {
    if (!(await permitted(ctx, "help_manage"))) return;
    const key = ctx.match[1];
    const entry = BUTTON_INTRO_BUTTONS.find((item) => item.key === key);
    if (!entry) {
      await ctx.answerCallbackQuery({ text: "⚠️ دکمه نامشخص است.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    const current = await getButtonIntro(key);
    await promptInput(
      ctx,
      [
        `✏️ متن «${BTN[entry.btn]}» را در یک پیام بفرست (۱ تا ۳۵۰۰ نویسه).`,
        "متن دقیقاً همان‌طور که می‌فرستی ذخیره و برای کاربران فرستاده می‌شود؛ بدون هیچ تغییری.",
        current
          ? "▫️ الان متن سفارشی فعال است؛ متن جدید جای آن را می‌گیرد."
          : "▫️ تا متن جدید نفرستی، همان پاسخ خود ربات می‌رود.",
      ].join("\n"),
      { kind: "intro", buttonIntroKey: entry.key },
      "admin:intro"
    );
  });

  bot.callbackQuery(/^admin:intro:reset:(.+)$/, async (ctx) => {
    if (!(await permitted(ctx, "help_manage"))) return;
    const key = ctx.match[1];
    if (!BUTTON_INTRO_BUTTONS.some((entry) => entry.key === key)) {
      await ctx.answerCallbackQuery({ text: "⚠️ دکمه نامشخص است.", show_alert: true });
      return;
    }
    await setButtonIntro(key, null);
    await recordAdminAction(ctx.from.id, "button_intro.reset", null, { button: key });
    await ctx.answerCallbackQuery({ text: "✅ متن پیش‌فرض ربات فعال شد." });
    await showIntroManager(ctx);
  });

  // ---------- کاربران ----------

  bot.callbackQuery("admin:users", async (ctx) => {
    if (!(await permitted(ctx, "users_view"))) return;
    await ctx.answerCallbackQuery();
    await showUsers(ctx, { page: 0 });
  });

  bot.callbackQuery("admin:users:back", async (ctx) => {
    if (!(await permitted(ctx, "users_view"))) return;
    await ctx.answerCallbackQuery();
    await showUsers(ctx);
  });

  bot.callbackQuery(/^admin:users:f:(all|active|pro|banned|new|admins)$/, async (ctx) => {
    if (!(await permitted(ctx, "users_view"))) return;
    await ctx.answerCallbackQuery();
    await showUsers(ctx, { filter: ctx.match[1] as UserFilter, page: 0 });
  });

  bot.callbackQuery("admin:users:search", async (ctx) => {
    if (!(await permitted(ctx, "users_view"))) return;
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      "🔎 <b>جستجوی کاربر</b>\nآیدی عددی، @نام_کاربری یا نام کاربر را بفرست (یا پیامی از او فوروارد کن):",
      { kind: "search" },
      "admin:users:back"
    );
  });

  bot.callbackQuery("admin:users:clear", async (ctx) => {
    if (!(await permitted(ctx, "users_view"))) return;
    await ctx.answerCallbackQuery({ text: "فیلتر و جستجو پاک شد." });
    await showUsers(ctx, { search: "", filter: "all", page: 0 });
  });

  bot.callbackQuery(/^admin:users:page:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "users_view"))) return;
    await ctx.answerCallbackQuery();
    await showUsers(ctx, { page: Number(ctx.match[1]) });
  });

  bot.callbackQuery(/^admin:user:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "users_view"))) return;
    await ctx.answerCallbackQuery();
    await showUser(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^admin:user:pro:(\d+):(0|7|30|90)$/, async (ctx) => {
    if (!(await permitted(ctx, "users_manage"))) return;
    const id = Number(ctx.match[1]);
    const days = Number(ctx.match[2]);
    await updateUserPro({ actorId: ctx.from.id, userId: id, days, via: "telegram" });
    await ctx.answerCallbackQuery({
      text: days === 0 ? "اشتراک Pro لغو شد." : `💎 ${days} روز به اشتراک Pro اضافه شد.`,
    });
    await showUser(ctx, id);
  });

  bot.callbackQuery(/^admin:user:qreset:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "users_manage"))) return;
    const id = Number(ctx.match[1]);
    await resetUserDailyQuota({ actorId: ctx.from.id, userId: id, via: "telegram" });
    await ctx.answerCallbackQuery({ text: "✅ سهمیهٔ امروز کاربر صفر شد." });
    await showUser(ctx, id);
  });

  bot.callbackQuery(/^admin:user:msg:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "users_manage"))) return;
    const id = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      `✉️ متن پیامی که می‌خواهی برای کاربر <code>${id}</code> ارسال شود را بنویس:`,
      { kind: "user_message", target: id },
      `admin:user:${id}`
    );
  });

  bot.callbackQuery(/^admin:user:ban_ask:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "users_manage"))) return;
    const id = Number(ctx.match[1]);
    if (id === ctx.from.id || isOwner(id) || (await isAdminUser(id))) {
      await ctx.answerCallbackQuery({ text: "این حساب را نمی‌توان مسدود کرد.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      `⚠️ <b>تأیید مسدودی دائمی</b>\nآیا از مسدودکردن دائمی کاربر <code>${id}</code> مطمئنی؟`,
      new InlineKeyboard()
        .text("⛔️ بله، مسدود دائمی شود", `admin:user:ban:${id}:0`)
        .row()
        .text("↩️ انصراف و بازگشت", `admin:user:${id}`)
    );
  });

  bot.callbackQuery(/^admin:user:ban:(\d+):(0|1|24|168)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    if (!(await permitted(ctx, "users_manage"))) return;
    const hours = Number(ctx.match[2]) || null;
    const result = await banUserAccount({
      actorId: ctx.from.id,
      userId: id,
      hours,
      via: "telegram",
    });
    if (!result.ok) {
      const msg =
        result.reason === "admin"
          ? "کاربر ادمین است؛ ابتدا دسترسی ادمین او را بردارید."
          : result.reason === "not_found"
            ? "کاربر پیدا نشد."
            : "این کاربر را نمی‌توان مسدود کرد.";
      await ctx.answerCallbackQuery({ text: msg, show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery({ text: "⛔️ کاربر مسدود شد." });
    await showUser(ctx, id);
  });

  bot.callbackQuery(/^admin:user:unban:(\d+)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    if (!(await permitted(ctx, "users_manage"))) return;
    await unbanUserAccount({ actorId: ctx.from.id, userId: id, via: "telegram" });
    await ctx.answerCallbackQuery({ text: "✅ مسدودی برداشته شد." });
    await showUser(ctx, id);
  });

  // ---------- ادمین‌های فرعی ----------

  bot.callbackQuery("admin:staff:list", async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await showStaffList(ctx);
  });

  bot.callbackQuery("admin:staff:new", async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      "➕ <b>افزودن ادمین جدید</b>\nآیدی عددی، @نام_کاربری کاربر را بفرست یا یک پیام از او به اینجا فوروارد کن:",
      { kind: "staff_add" },
      "admin:staff:list"
    );
  });

  bot.callbackQuery(/^admin:staff:open:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void (await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true }));
    }
    await ctx.answerCallbackQuery();
    await showStaff(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^admin:staff:toggle:(\d+):([a-z_]+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void (await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true }));
    }
    const targetId = Number(ctx.match[1]);
    const key = ctx.match[2] as AdminPermission;
    if (!ADMIN_PERMISSIONS.some((item) => item.key === key)) return void (await ctx.answerCallbackQuery());
    const [admin] = await getDb().select().from(admins).where(eq(admins.userId, targetId));
    if (!admin) return void (await ctx.answerCallbackQuery({ text: "ادمین پیدا نشد." }));

    const permissions: AdminPermission[] = admin.permissions.filter(
      (permission): permission is AdminPermission =>
        ADMIN_PERMISSIONS.some((item) => item.key === permission)
    );
    const updatedPermissions = permissions.includes(key)
      ? permissions.filter((permission) => permission !== key)
      : [...permissions, key];

    await updateAdmin(targetId, { permissions: updatedPermissions });
    await recordAdminAction(ctx.from.id, "admin.permission.update", targetId, {
      permission: key,
      enabled: updatedPermissions.includes(key),
    });
    await ctx.answerCallbackQuery({ text: "دسترسی ذخیره شد." });
    await showStaff(ctx, targetId);
  });

  bot.callbackQuery(/^admin:staff:title:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void (await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true }));
    }
    const targetId = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      "✏️ لقب جدید این ادمین را بفرست (۲ تا ۳۲ نویسه):",
      { kind: "title", target: targetId },
      `admin:staff:open:${targetId}`
    );
  });

  bot.callbackQuery(/^admin:staff:rm_ask:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void (await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true }));
    }
    const id = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      `⚠️ <b>حذف دسترسی ادمین</b>\nآیا مطمئنی که می‌خواهی دسترسی ادمین کاربر <code>${id}</code> را حذف کنی؟`,
      new InlineKeyboard()
        .text("🗑 بله، حذف شود", `admin:staff:remove:${id}`)
        .row()
        .text("↩️ انصراف", `admin:staff:open:${id}`)
    );
  });

  bot.callbackQuery(/^admin:staff:remove:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void (await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true }));
    }
    const id = Number(ctx.match[1]);
    await removeAdmin(id);
    await recordAdminAction(ctx.from.id, "admin.remove", id);
    await ctx.answerCallbackQuery({ text: "دسترسی ادمین حذف شد." });
    await showStaffList(ctx);
    await ctx.api.sendMessage(id, "ℹ️ دسترسی مدیریتی شما در ربات برداشته شد.").catch((e) => {
      console.error("admin removal notification error:", e);
    });
  });

  bot.callbackQuery(/^admin:staff:add:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true });
      return;
    }
    await beginAddAdmin(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^admin:staff:setup:(\d+):(support|moderator|operator|full|custom)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "⛔️ فقط ادمین اصلی.", show_alert: true });
      return;
    }
    const userId = Number(ctx.match[1]);
    const presetKey = ctx.match[2];
    const preset = ADMIN_PRESETS[presetKey];
    const added = await addAdmin(userId, ctx.from.id);
    await updateAdmin(
      userId,
      added
        ? { title: preset.title, permissions: preset.permissions }
        : presetKey === "custom"
          ? { permissions: [] }
          : presetKey === "full"
            ? { permissions: [...ALL_PERMISSION_KEYS] }
            : { title: preset.title, permissions: preset.permissions }
    );
    await recordAdminAction(ctx.from.id, added ? "admin.add" : "admin.preset.update", userId, {
      preset: presetKey,
      permissions: preset.permissions,
    });
    await ctx.answerCallbackQuery({ text: `✅ قالب «${preset.title}» اعمال شد.` });
    await showStaff(ctx, userId);
    if (added) {
      await ctx.api
        .sendMessage(
          userId,
          `🛠 شما به‌عنوان «${preset.title}» به تیم مدیریت ربات اضافه شدید. برای ورود به پنل، دکمهٔ «⚙️ تنظیمات» را بزنید.`
        )
        .catch((error) => {
          console.error("admin addition notification error:", error);
        });
    }
  });

  // ---------- گزارش اقدامات، سلامت و خطاها ----------

  bot.callbackQuery("admin:audit", async (ctx) => {
    if (!(await permitted(ctx, "audit_view"))) return;
    await ctx.answerCallbackQuery();
    await showAuditLogs(ctx, "all", 0);
  });

  bot.callbackQuery(/^admin:audit:(all|users|settings|staff):(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "audit_view"))) return;
    await ctx.answerCallbackQuery();
    await showAuditLogs(ctx, ctx.match[1] as AuditCategory, Number(ctx.match[2]));
  });

  bot.callbackQuery("admin:health", async (ctx) => {
    if (!(await permitted(ctx, "health_view"))) return;
    await ctx.answerCallbackQuery({ text: "در حال بررسی سرویس‌ها…" });
    const report = await collectHealthChecks();
    const lines = report.checks.map(({ name, result }) => {
      const icon = result.status === "ok" ? "✅" : result.status === "warning" ? "⚠️" : "❌";
      const latency = result.latencyMs === undefined ? "" : ` · ${result.latencyMs}ms`;
      return `${icon} <b>${name}:</b> ${escapeHtml(result.detail)}${latency}`;
    });
    lines.push(
      "",
      `⏱ زمان فعالیت نمونه: ${Math.floor(report.runtime.uptimeSeconds / 3600)} ساعت و ${Math.floor((report.runtime.uptimeSeconds % 3600) / 60)} دقیقه`,
      `🕒 آخرین بررسی: ${report.runtime.checkedAt}`,
      `📦 نسخه: <code>${escapeHtml(report.runtime.version)}</code>`
    );
    await render(
      ctx,
      `🩺 <b>سلامت سرویس‌ها</b>\n\n${lines.join("\n")}`,
      new InlineKeyboard().text("🔄 بررسی دوباره", "admin:health").row().text("🔙 بازگشت به پنل", "menu:settings")
    );
  });

  bot.callbackQuery("admin:errors", async (ctx) => {
    if (!(await permitted(ctx, "errors_view"))) return;
    await ctx.answerCallbackQuery();
    await showErrors(ctx, "open", 0);
  });

  bot.callbackQuery(/^admin:err:list:(open|resolved):(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "errors_view"))) return;
    await ctx.answerCallbackQuery();
    await showErrors(ctx, ctx.match[1] as "open" | "resolved", Number(ctx.match[2]));
  });

  bot.callbackQuery(/^admin:error:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "errors_view"))) return;
    const [row] = await getDb()
      .select()
      .from(operationalErrors)
      .where(eq(operationalErrors.id, Number(ctx.match[1])));
    if (!row) return void (await ctx.answerCallbackQuery({ text: "خطا پیدا نشد.", show_alert: true }));

    const keyboard = new InlineKeyboard();
    if (!row.resolvedAt) {
      keyboard.text("✅ علامت‌گذاری به‌عنوان حل‌شده", `admin:error:resolve:${row.id}`).row();
    }
    keyboard
      .text("⬅️ فهرست خطاها", row.resolvedAt ? "admin:err:list:resolved:0" : "admin:err:list:open:0")
      .text("⚙️ پنل", "menu:settings");

    await ctx.answerCallbackQuery();
    await render(
      ctx,
      [
        `🚨 <b>جزئیات خطا #${row.id}</b>`,
        `▫️ منبع: <code>${escapeHtml(row.source)}</code> · سطح: <b>${escapeHtml(row.severity)}</b>`,
        `▫️ وضعیت: ${row.resolvedAt ? `✅ حل‌شده (${formatFaDateTime(row.resolvedAt)})` : "🔴 باز"}`,
        `▫️ تعداد تکرار: <b>${row.occurrences}</b> بار`,
        `▫️ اولین رخداد: ${formatFaDateTime(row.firstSeenAt)}`,
        `▫️ آخرین رخداد: ${formatFaDateTime(row.lastSeenAt)}`,
        "",
        `${escapeHtml(row.message)}`,
      ].join("\n"),
      keyboard
    );
  });

  bot.callbackQuery(/^admin:error:resolve:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "errors_view"))) return;
    const id = Number(ctx.match[1]);
    const rows = await getDb()
      .update(operationalErrors)
      .set({ resolvedAt: new Date() })
      .where(and(eq(operationalErrors.id, id), isNull(operationalErrors.resolvedAt)))
      .returning({ id: operationalErrors.id });
    if (rows.length) await recordAdminAction(ctx.from.id, "operational_error.resolve", id);
    await ctx.answerCallbackQuery({ text: rows.length ? "✅ حل‌شده ثبت شد." : "قبلاً بسته شده است." });
    await showErrors(ctx, "open", 0);
  });

  bot.callbackQuery("admin:errors:resolve_all", async (ctx) => {
    if (!(await permitted(ctx, "errors_view"))) return;
    const rows = await getDb()
      .update(operationalErrors)
      .set({ resolvedAt: new Date() })
      .where(isNull(operationalErrors.resolvedAt))
      .returning({ id: operationalErrors.id });
    if (rows.length > 0) {
      await recordAdminAction(ctx.from.id, "operational_errors.resolve_all", null, {
        resolved: rows.length,
      });
    }
    await ctx.answerCallbackQuery({ text: `✅ ${rows.length} خطا بسته شد.` });
    await showErrors(ctx, "open", 0);
  });

  bot.callbackQuery("admin:errors:cleanup", async (ctx) => {
    if (!(await permitted(ctx, "errors_view"))) return;
    const deleted = await getDb()
      .delete(operationalErrors)
      .where(lt(operationalErrors.lastSeenAt, sql`now() - interval '30 days'`))
      .returning({ id: operationalErrors.id });
    await recordAdminAction(ctx.from.id, "operational_errors.cleanup", null, {
      deleted: deleted.length,
    });
    await ctx.answerCallbackQuery({ text: `🧹 ${deleted.length} خطای قدیمی پاک شد.` });
    await showErrors(ctx, "open", 0);
  });

  // ---------- خروجی و پشتیبان ----------

  bot.callbackQuery("admin:export", async (ctx) => {
    if (!(await permitted(ctx, "export_data"))) return;
    const keyboard = new InlineKeyboard()
      .text("📄 کاربران CSV", "admin:export:users-csv")
      .text("🧾 کاربران JSON", "admin:export:users-json")
      .row()
      .text("📊 آمار تجمیعی ۳۰ روزه JSON", "admin:export:analytics")
      .row()
      .text("🛡 راهنمای پشتیبان‌گیری", "admin:backup:guide")
      .row()
      .text("🔙 بازگشت به پنل", "menu:settings");
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      "📤 <b>خروجی داده‌ها و پشتیبان‌گیری</b>\n\nفایل کاربران شناسه و اطلاعات هویتی مستقیم ندارد و شناسهٔ هر کاربر با HMAC ناشناس‌سازی می‌شود. فایل‌ها در همین گفت‌وگو برایت ارسال می‌شوند.",
      keyboard
    );
  });

  bot.callbackQuery(/^admin:export:(users-csv|users-json|analytics)$/, async (ctx) => {
    if (!(await permitted(ctx, "export_data"))) return;
    await ctx.answerCallbackQuery({ text: "در حال آماده‌سازی فایل…" });
    const kind = ctx.match[1] as "users-csv" | "users-json" | "analytics";
    const output = await buildAdminExport(kind);
    if (Buffer.byteLength(output.content, "utf8") > 10 * 1024 * 1024) {
      await ctx.reply("📦 فایل از سقف ۱۰ مگابایت بیشتر شد؛ خروجی را مستقیم از Supabase دریافت کنید.");
      return;
    }
    await ctx.api.sendDocument(
      ctx.from.id,
      new InputFile(Buffer.from(output.content, "utf8"), output.filename),
      { caption: `${output.description}${kind.startsWith("users-") ? "\nسقف خروجی: ۱۰٬۰۰۰ کاربر اول." : ""}` }
    );
    await recordAdminAction(ctx.from.id, "data.export", null, { kind });
  });

  bot.callbackQuery("admin:backup:guide", async (ctx) => {
    if (!(await permitted(ctx, "export_data"))) return;
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      [
        "🛡 <b>راهنمای پشتیبان‌گیری و بازیابی امن</b>",
        "",
        "۱) در داشبورد Supabase از بخش Database → Backups زمان‌بندی پشتیبان‌گیری خودکار را بررسی کنید.",
        "۲) برای خروجی کامل دستی، از ابزار رسمی <code>pg_dump</code> با رشته اتصال امن استفاده کنید.",
        "۳) فایل پشتیبان را در فضای رمزگذاری‌شده و خصوصی نگهداری کنید.",
        "۴) پیش از بازیابی روی دیتابیس اصلی، آن را روی یک محیط آزمایشی تست کنید.",
      ].join("\n"),
      new InlineKeyboard().text("⬅️ بازگشت به خروجی‌ها", "admin:export").text("⚙️ پنل", "menu:settings")
    );
  });

  // ---------- استیکر پردازش ----------

  bot.callbackQuery("admin:sticker", async (ctx) => {
    if (!(await permitted(ctx, "sticker_manage"))) return;
    await ctx.answerCallbackQuery();
    await showStickerManager(ctx);
  });

  bot.callbackQuery("admin:sticker:preview", async (ctx) => {
    if (!(await permitted(ctx, "sticker_manage"))) return;
    const current = await getThinkingSticker();
    if (!current) {
      await ctx.answerCallbackQuery({ text: "استیکری تنظیم نشده است." });
      return;
    }
    await ctx.answerCallbackQuery();
    const sent = await ctx.replyWithSticker(current).catch(() => null);
    if (!sent) {
      await ctx.reply("⚠️ فایل استیکر قبلی دیگر معتبر نیست؛ لطفاً استیکر جدیدی تنظیم کن یا آن را بازنشانی کن.");
    }
  });

  bot.callbackQuery("admin:sticker:set", async (ctx) => {
    if (!(await permitted(ctx, "sticker_manage"))) return;
    const uid = ctx.from.id;
    await clearMode(uid);
    await setPendingSticker(uid);
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      "🎞 <b>تغییر استیکر پردازش</b>\nالان استیکر موردنظرت را در همین چت ارسال کن:",
      new InlineKeyboard().text("❌ انصراف", "admin:sticker:cancel")
    );
  });

  bot.callbackQuery("admin:sticker:cancel", async (ctx) => {
    if (!(await permitted(ctx, "sticker_manage"))) return;
    await takePendingSticker(ctx.from.id);
    await ctx.answerCallbackQuery({ text: "لغو شد" });
    await showStickerManager(ctx);
  });

  bot.callbackQuery("admin:sticker:reset", async (ctx) => {
    if (!(await permitted(ctx, "sticker_manage"))) return;
    await takePendingSticker(ctx.from.id);
    await clearThinkingSticker();
    await recordAdminAction(ctx.from.id, "sticker.reset");
    await ctx.answerCallbackQuery({ text: "✅ استیکر به 🔎 بازنشانی شد." });
    await showStickerManager(ctx);
  });

  bot.on("message:sticker", async (ctx, next) => {
    const mode = await getMode(ctx.from.id);
    if (mode === "media_stickers" || mode === "media_video_note") {
      await takePendingSticker(ctx.from.id).catch(() => {});
      return next();
    }
    if (!(await takePendingSticker(ctx.from.id))) return next();
    if (!(await hasAdminPermission(ctx.from.id, "sticker_manage"))) return;
    await setThinkingSticker(ctx.message.sticker.file_id);
    await recordAdminAction(ctx.from.id, "sticker.update");
    await ctx.reply("✅ استیکر پردازش جدید با موفقیت ذخیره شد.");
    await showStickerManager(ctx);
  });

  // ---------- حالت تعمیرات و قابلیت‌ها ----------

  // بازکردن صفحهٔ تعمیرات بدون تغییر ناگهانی وضعیت!
  bot.callbackQuery("admin:maintenance", async (ctx) => {
    if (!(await permitted(ctx, "maintenance_manage"))) return;
    await ctx.answerCallbackQuery();
    await showMaintenance(ctx);
  });

  bot.callbackQuery("admin:maintenance:toggle", async (ctx) => {
    if (!(await permitted(ctx, "maintenance_manage"))) return;
    const nextState = !(await getMaintenanceMode());
    await setMaintenanceMode(nextState);
    await recordAdminAction(ctx.from.id, "maintenance.toggle", null, { enabled: nextState });
    await ctx.answerCallbackQuery({
      text: nextState ? "🔴 حالت تعمیرات فعال شد." : "🟢 حالت تعمیرات غیرفعال شد.",
    });
    await showMaintenance(ctx);
  });

  bot.callbackQuery("admin:features", async (ctx) => {
    if (!(await permitted(ctx, "features_manage"))) return;
    await ctx.answerCallbackQuery();
    await showFeatures(ctx);
  });

  bot.callbackQuery("admin:features:enable_all", async (ctx) => {
    if (!(await permitted(ctx, "features_manage"))) return;
    await enableAllFeatures();
    await recordAdminAction(ctx.from.id, "feature.enable_all");
    await ctx.answerCallbackQuery({ text: "✅ همهٔ قابلیت‌ها فعال شدند." });
    await showFeatures(ctx);
  });

  bot.callbackQuery(/^admin:feature:([a-z]+)$/, async (ctx) => {
    if (!(await permitted(ctx, "features_manage"))) return;
    const feature = MANAGED_FEATURES.find((item) => item.key === ctx.match[1]);
    if (!feature) return void (await ctx.answerCallbackQuery());
    const enabled = !(await isFeatureEnabled(feature.key));
    await setFeatureEnabled(feature.key, enabled);
    await recordAdminAction(ctx.from.id, "feature.toggle", null, {
      feature: feature.key,
      enabled,
    });
    await ctx.answerCallbackQuery({
      text: enabled ? `✅ «${feature.label}» فعال شد.` : `⏸ «${feature.label}» متوقف شد.`,
    });
    await showFeatures(ctx);
  });

  // ---------- محدودیت نرخ ----------

  bot.callbackQuery("admin:rate", async (ctx) => {
    if (!(await permitted(ctx, "rate_limit_manage"))) return;
    await ctx.answerCallbackQuery();
    await showRateLimit(ctx);
  });

  bot.callbackQuery(/^admin:rate:preset:(\d+):(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "rate_limit_manage"))) return;
    const settings = { limit: Number(ctx.match[1]), windowSeconds: Number(ctx.match[2]) };
    await setAdminRateLimit(settings);
    await recordAdminAction(ctx.from.id, "rate_limit.update", null, settings);
    await ctx.answerCallbackQuery({
      text: `✅ محدودیت به ${settings.limit} در ${settings.windowSeconds} ثانیه تغییر کرد.`,
    });
    await showRateLimit(ctx);
  });

  bot.callbackQuery("admin:rate:set", async (ctx) => {
    if (!(await permitted(ctx, "rate_limit_manage"))) return;
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      "⏱ تعداد مجاز پیام و طول بازه (به ثانیه) را بفرست؛ نمونه: <code>10 5</code>",
      { kind: "rate" },
      "admin:rate"
    );
  });

  // ---------- بازخوردها ----------

  bot.callbackQuery("admin:feedback", async (ctx) => {
    if (!(await permitted(ctx, "feedback_manage"))) return;
    await ctx.answerCallbackQuery();
    await showFeedback(ctx, "pending", 0);
  });

  bot.callbackQuery(/^admin:fb:list:(pending|resolved):(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "feedback_manage"))) return;
    await ctx.answerCallbackQuery();
    await showFeedback(ctx, ctx.match[1] as "pending" | "resolved", Number(ctx.match[2]));
  });

  bot.callbackQuery(/^admin:feedback:item:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "feedback_manage"))) return;
    await ctx.answerCallbackQuery();
    await showFeedbackItem(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^admin:fb:delete:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "feedback_manage"))) return;
    await ctx.answerCallbackQuery();
    await showFeedbackDeleteConfirmation(ctx, Number(ctx.match[1]));
  });

  bot.callbackQuery(/^admin:fb:delete:confirm:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "feedback_manage"))) return;
    const id = Number(ctx.match[1]);
    const [item] = await getDb()
      .select({ id: feedback.id, userId: feedback.userId, status: feedback.status })
      .from(feedback)
      .where(eq(feedback.id, id));
    if (!item) {
      await ctx.answerCallbackQuery({ text: "این بازخورد قبلاً حذف شده است." });
      await showFeedback(ctx, "pending", 0);
      return;
    }

    const deleted = await getDb()
      .delete(feedback)
      .where(eq(feedback.id, id))
      .returning({ id: feedback.id });
    if (deleted.length) {
      await recordAdminAction(ctx.from.id, "feedback.delete", null, {
        feedbackId: id,
        userId: item.userId,
        status: item.status,
      });
    }
    await ctx.answerCallbackQuery({
      text: deleted.length ? "🗑 بازخورد حذف شد." : "این بازخورد قبلاً حذف شده است.",
    });
    await showFeedback(ctx, item.status === "resolved" ? "resolved" : "pending", 0);
  });

  bot.callbackQuery(/^admin:fb:user:(\d+):(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "users_view"))) return;
    await ctx.answerCallbackQuery();
    await showUser(ctx, Number(ctx.match[1]), `admin:feedback:item:${ctx.match[2]}`);
  });

  bot.callbackQuery(/^admin:fb:reply:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "feedback_manage"))) return;
    const id = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      `💬 پاسخ خود به بازخورد <code>#${id}</code> را بنویس (مستقیماً برای کاربر ارسال می‌شود و بازخورد بسته خواهد شد):`,
      { kind: "feedback_reply", target: id },
      `admin:feedback:item:${id}`
    );
  });

  bot.callbackQuery(/^admin:feedback:close:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "feedback_manage"))) return;
    const id = Number(ctx.match[1]);
    const rows = await getDb()
      .update(feedback)
      .set({ status: "resolved", handledBy: ctx.from.id, handledAt: new Date() })
      .where(and(eq(feedback.id, id), eq(feedback.status, "pending")))
      .returning({ id: feedback.id });
    if (rows.length) await recordAdminAction(ctx.from.id, "feedback.resolve", id);
    await ctx.answerCallbackQuery({ text: rows.length ? "✅ بازخورد بسته شد." : "قبلاً بسته شده است." });
    await showFeedback(ctx, "pending", 0);
  });

  bot.callbackQuery(/^admin:fb:reopen:(\d+)$/, async (ctx) => {
    if (!(await permitted(ctx, "feedback_manage"))) return;
    const id = Number(ctx.match[1]);
    const rows = await getDb()
      .update(feedback)
      .set({ status: "pending", handledBy: null, handledAt: null })
      .where(and(eq(feedback.id, id), eq(feedback.status, "resolved")))
      .returning({ id: feedback.id });
    if (rows.length) await recordAdminAction(ctx.from.id, "feedback.reopen", id);
    await ctx.answerCallbackQuery({ text: "↩️ بازخورد مجدداً باز شد." });
    await showFeedbackItem(ctx, id);
  });
}
