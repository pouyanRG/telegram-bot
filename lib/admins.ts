import { and, count, desc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { Context } from "grammy";
import { LIMITS, TOKENS } from "./config";
import { getDb } from "./db";
import { adminAuditLogs, admins, bans, cache, quotas, users, voiceJobs } from "./schema";

export const ADMIN_PERMISSIONS = [
  { key: "dashboard", label: "داشبورد و آمار" },
  { key: "users_view", label: "مشاهده و جستجوی کاربران" },
  { key: "users_manage", label: "مدیریت کاربران (مسدودی/پرو/سهمیه)" },
  { key: "audit_view", label: "گزارش اقدامات ادمین‌ها" },
  { key: "sticker_manage", label: "تنظیم استیکر پردازش" },
  { key: "help_manage", label: "ویرایش متن راهنما" },
  { key: "feedback_manage", label: "مدیریت، پاسخ و حذف بازخوردها" },
  { key: "maintenance_manage", label: "حالت تعمیرات" },
  { key: "features_manage", label: "فعال/غیرفعال‌کردن قابلیت‌ها" },
  { key: "rate_limit_manage", label: "تنظیم محدودیت نرخ" },
  { key: "health_view", label: "پایش سلامت سرویس‌ها" },
  { key: "errors_view", label: "مشاهده و مدیریت خطاها" },
  { key: "export_data", label: "خروجی داده‌ها" },
] as const;

export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number]["key"];

export const ALL_PERMISSION_KEYS: AdminPermission[] = ADMIN_PERMISSIONS.map((p) => p.key);

export const ADMIN_PRESETS: Record<
  string,
  { title: string; permissions: AdminPermission[]; label: string }
> = {
  support: {
    title: "پشتیبان",
    label: "📮 پشتیبان",
    permissions: ["dashboard", "users_view", "feedback_manage"],
  },
  moderator: {
    title: "ناظر",
    label: "🛡 ناظر",
    permissions: ["dashboard", "users_view", "users_manage", "feedback_manage", "audit_view"],
  },
  operator: {
    title: "مدیر فنی",
    label: "⚙️ مدیر فنی",
    permissions: [
      "dashboard",
      "sticker_manage",
      "maintenance_manage",
      "features_manage",
      "rate_limit_manage",
      "help_manage",
      "health_view",
      "errors_view",
      "audit_view",
    ],
  },
  full: {
    title: "مدیر ارشد",
    label: "🌟 دسترسی کامل",
    permissions: [...ALL_PERMISSION_KEYS],
  },
  custom: {
    title: "ادمین",
    label: "🎛 انتخاب دستی",
    permissions: [],
  },
};

// ---------- ابزار ارقام فارسی/عربی ----------

export function normalizeDigits(value: string): string {
  return value
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}

export function parsePositiveInt(raw: unknown): number | null {
  const cleaned = normalizeDigits(String(raw ?? "").trim());
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** پاک‌سازی ورودی جستجو (پشتیبانی از لینک t.me، علامت @ و ارقام فارسی/عربی) */
export function cleanUserSearchTerm(raw: string): string {
  return normalizeDigits(raw.trim())
    .replace(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\//i, "")
    .replace(/^@/, "")
    .trim();
}

// ---------- نقش‌ها ----------

export function ownerId(): number | null {
  const n = Number(process.env.OWNER_ID);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export const isOwner = (id: number) => ownerId() === id;

export type AdminProfile = {
  isAdmin: boolean;
  isOwner: boolean;
  title: string;
  permissions: Set<AdminPermission>;
};

/** دریافت کامل نقش و مجوزهای ادمین فقط با یک کوئری (برای مالک بدون کوئری) */
export async function getAdminProfile(id: number): Promise<AdminProfile> {
  if (isOwner(id)) {
    return {
      isAdmin: true,
      isOwner: true,
      title: "ادمین اصلی",
      permissions: new Set(ALL_PERMISSION_KEYS),
    };
  }
  const [row] = await getDb()
    .select({ title: admins.title, permissions: admins.permissions })
    .from(admins)
    .where(eq(admins.userId, id));

  if (!row) {
    return {
      isAdmin: false,
      isOwner: false,
      title: "کاربر",
      permissions: new Set(),
    };
  }

  const valid = new Set<AdminPermission>(
    row.permissions.filter((p): p is AdminPermission =>
      ADMIN_PERMISSIONS.some((item) => item.key === p)
    )
  );
  if (valid.has("users_manage")) valid.add("users_view");
  return {
    isAdmin: true,
    isOwner: false,
    title: row.title ?? "ادمین",
    permissions: valid,
  };
}

const adminCheckCache = new Map<number, { value: boolean; expiresAt: number }>();
const ADMIN_CACHE_MS = 20_000;

export function invalidateAdminCache(userId?: number) {
  if (userId === undefined) adminCheckCache.clear();
  else adminCheckCache.delete(userId);
}

export async function isAdminUser(id: number) {
  if (isOwner(id)) return true;
  // مقدار منفی در کش نباید بچسبد: هر بار ست‌شدن OWNER_ID یا افزودن ادمین جدید
  // تا ۲۰ ثانیه بی‌اثر می‌ماند و کاربر «فقط ادمین» می‌گیرد. رد شدن کش نمی‌شود.
  const cached = adminCheckCache.get(id);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const [r] = await getDb().select({ userId: admins.userId }).from(admins).where(eq(admins.userId, id));
  const value = !!r;
  if (value) {
    adminCheckCache.set(id, { value, expiresAt: Date.now() + ADMIN_CACHE_MS });
  } else {
    adminCheckCache.delete(id);
  }
  return value;
}

export async function hasAdminPermission(id: number, permission: AdminPermission) {
  if (isOwner(id)) return true;
  const [row] = await getDb()
    .select({ permissions: admins.permissions })
    .from(admins)
    .where(eq(admins.userId, id));
  if (!row) return false;
  if (row.permissions.includes(permission)) return true;
  if (permission === "users_view" && row.permissions.includes("users_manage")) return true;
  return false;
}

export async function getAdminsWithPermission(permission: AdminPermission): Promise<number[]> {
  const rows = await getDb()
    .select({ userId: admins.userId, permissions: admins.permissions })
    .from(admins);
  const result = new Set<number>();
  const owner = ownerId();
  if (owner) result.add(owner);
  for (const r of rows) {
    if (
      r.permissions.includes(permission) ||
      (permission === "users_view" && r.permissions.includes("users_manage"))
    ) {
      result.add(r.userId);
    }
  }
  return [...result];
}

export async function addAdmin(userId: number, addedBy: number) {
  const rows = await getDb()
    .insert(admins)
    .values({ userId, addedBy, permissions: [] })
    .onConflictDoNothing()
    .returning({ userId: admins.userId });
  invalidateAdminCache(userId);
  return rows.length > 0;
}

export async function removeAdmin(userId: number) {
  await getDb().delete(admins).where(eq(admins.userId, userId));
  invalidateAdminCache(userId);
}

export async function listAdmins() {
  return getDb().select().from(admins).orderBy(admins.createdAt);
}

export async function getAdminTitle(userId: number) {
  if (isOwner(userId)) return "ادمین اصلی";
  const [row] = await getDb()
    .select({ title: admins.title })
    .from(admins)
    .where(eq(admins.userId, userId));
  return row?.title ?? "ادمین";
}

export async function updateAdmin(
  userId: number,
  patch: { title?: string | null; permissions?: AdminPermission[] }
) {
  await getDb().update(admins).set(patch).where(eq(admins.userId, userId));
}

export async function recordAdminAction(
  actorId: number,
  action: string,
  targetId: number | null = null,
  details: Record<string, unknown> = {}
) {
  await getDb().insert(adminAuditLogs).values({ actorId, action, targetId, details });
}

// ---------- عملیات مشترک مدیریت کاربران (تلگرام + وب) ----------

export function isUserActivelyBanned(
  user: { isBanned: boolean; banUntil: Date | null },
  telegramId?: number
) {
  if (telegramId !== undefined && isOwner(telegramId)) return false;
  if (!user.isBanned) return false;
  if (!user.banUntil) return true;
  return user.banUntil.getTime() > Date.now();
}

/** پاک‌سازی مسدودی‌های موقتی که زمانشان گذشته است */
export async function expireStaleBans() {
  const unbannedAt = new Date();
  const [result] = await getDb().execute<{
    expired_count: number | string;
    updated_bans_count: number | string;
  }>(sql`
    WITH expired AS (
      UPDATE users
      SET is_banned = false, ban_until = null
      WHERE is_banned = true
        AND ban_until IS NOT NULL
        AND ban_until <= now()
      RETURNING telegram_id
    ), updated_bans AS (
      UPDATE bans AS b
      SET unbanned_at = ${unbannedAt}
      FROM expired AS e
      WHERE b.user_id = e.telegram_id
        AND b.unbanned_at IS NULL
      RETURNING b.id
    )
    SELECT
      (SELECT count(*) FROM expired)::int AS expired_count,
      (SELECT count(*) FROM updated_bans)::int AS updated_bans_count
  `);

  return Number(result?.expired_count ?? 0);
}

export type BanResult =
  | { ok: true; until: Date | null }
  | { ok: false; reason: "owner" | "self" | "admin" | "not_found" };

export async function banUserAccount(params: {
  actorId: number;
  userId: number;
  hours: number | null;
  reason?: string;
  via?: "telegram" | "web";
}): Promise<BanResult> {
  const { actorId, userId, hours, via = "telegram" } = params;
  if (isOwner(userId)) return { ok: false, reason: "owner" };
  if (actorId > 0 && actorId === userId) return { ok: false, reason: "self" };
  if (await isAdminUser(userId)) return { ok: false, reason: "admin" };

  const until = hours === null ? null : new Date(Date.now() + hours * 60 * 60 * 1000);
  const banReason = params.reason ?? (hours === null ? "admin_permanent" : `admin_${hours}h`);

  const updated = await getDb().transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: users.telegramId })
      .from(users)
      .where(eq(users.telegramId, userId));
    if (!existing) return false;

    await tx
      .update(users)
      .set({ isBanned: true, banUntil: until })
      .where(eq(users.telegramId, userId));
    await tx
      .update(bans)
      .set({ unbannedAt: new Date() })
      .where(and(eq(bans.userId, userId), isNull(bans.unbannedAt)));
    await tx.insert(bans).values({
      userId,
      reason: banReason,
      bannedBy: actorId > 0 ? String(actorId) : "web_admin",
      banUntil: until,
    });
    return true;
  });

  if (!updated) return { ok: false, reason: "not_found" };
  await recordAdminAction(actorId, "user.ban", userId, { hours, via });
  return { ok: true, until };
}

export async function unbanUserAccount(params: {
  actorId: number;
  userId: number;
  via?: "telegram" | "web";
}) {
  const { actorId, userId, via = "telegram" } = params;
  await getDb().transaction(async (tx) => {
    await tx
      .update(users)
      .set({ isBanned: false, banUntil: null })
      .where(eq(users.telegramId, userId));
    await tx
      .update(bans)
      .set({ unbannedAt: new Date() })
      .where(and(eq(bans.userId, userId), isNull(bans.unbannedAt)));
  });
  await recordAdminAction(actorId, "user.unban", userId, { via });
}

export async function updateUserPro(params: {
  actorId: number;
  userId: number;
  days: number;
  via?: "telegram" | "web";
}) {
  const { actorId, userId, days, via = "telegram" } = params;
  if (!Number.isInteger(days) || days < 0 || days > 3650) {
    throw new Error("Invalid Pro days");
  }
  await getDb()
    .update(users)
    .set({
      proUntil:
        days === 0
          ? null
          : sql`greatest(coalesce(${users.proUntil}, now()), now()) + (${days} * interval '1 day')`,
    })
    .where(eq(users.telegramId, userId));

  await recordAdminAction(actorId, "user.pro.update", userId, { days, via });
}

export async function getUserQuotaSummary(userId: number, proUntil: Date | null) {
  const day = new Date().toISOString().slice(0, 10);
  const isPro = !!proUntil && proUntil.getTime() > Date.now();
  const db = getDb();

  const [quotaRows, [banCount], [openBan], [voice24h]] = await Promise.all([
    db
      .select({ feature: quotas.feature, used: quotas.used })
      .from(quotas)
      .where(and(eq(quotas.userId, userId), eq(quotas.day, day))),
    db.select({ value: count() }).from(bans).where(eq(bans.userId, userId)),
    db
      .select({ reason: bans.reason, bannedAt: bans.bannedAt })
      .from(bans)
      .where(and(eq(bans.userId, userId), isNull(bans.unbannedAt)))
      .orderBy(desc(bans.id))
      .limit(1),
    db
      .select({ value: count() })
      .from(voiceJobs)
      .where(and(eq(voiceJobs.userId, userId), gt(voiceJobs.createdAt, sql`now() - interval '24 hours'`))),
  ]);

  const usedMap = new Map(quotaRows.map((r) => [r.feature, r.used]));
  return {
    isPro,
    tokensUsed: usedMap.get("tokens") ?? 0,
    tokensLimit: isPro ? TOKENS.dailyPro : TOKENS.dailyFree,
    coinUsed: usedMap.get("coin") ?? 0,
    coinLimit: LIMITS.coin,
    totalBans: banCount?.value ?? 0,
    activeBanReason: openBan?.reason ?? null,
    voiceJobs24h: voice24h?.value ?? 0,
  };
}

export async function resetUserDailyQuota(params: {
  actorId: number;
  userId: number;
  via?: "telegram" | "web";
}) {
  const { actorId, userId, via = "telegram" } = params;
  const day = new Date().toISOString().slice(0, 10);
  await getDb()
    .delete(quotas)
    .where(and(eq(quotas.userId, userId), eq(quotas.day, day)));
  await recordAdminAction(actorId, "user.quota.reset", userId, { day, via });
}

// ---------- توضیح فارسی گزارش اقدامات ----------

const PERM_LABEL_MAP = new Map<string, string>(ADMIN_PERMISSIONS.map((p) => [p.key, p.label]));

export function formatAuditAction(action: string, details: Record<string, unknown> = {}): string {
  switch (action) {
    case "user.ban": {
      const h = details.hours;
      return h ? `مسدودسازی کاربر (${h} ساعت)` : "مسدودسازی دائمی کاربر";
    }
    case "user.unban":
      return "رفع مسدودی کاربر";
    case "user.pro.update": {
      const d = Number(details.days ?? 0);
      return d === 0 ? "لغو اشتراک Pro کاربر" : `افزودن ${d} روز اشتراک Pro`;
    }
    case "user.quota.reset":
      return "ریست سهمیهٔ روزانهٔ کاربر";
    case "user.message.send":
      return "ارسال پیام مستقیم به کاربر";
    case "admin.add":
      return `افزودن ادمین جدید (${String(details.preset ?? "سفارشی")})`;
    case "admin.remove":
      return "حذف دسترسی ادمین";
    case "admin.preset.update":
      return `اعمال قالب دسترسی (${String(details.preset ?? "")})`;
    case "admin.permission.update": {
      const p = String(details.permission ?? "");
      const label = PERM_LABEL_MAP.get(p) ?? p;
      return `${details.enabled ? "فعال‌سازی" : "لغو"} مجوز «${label}»`;
    }
    case "admin.title.update":
      return `تغییر لقب ادمین به «${String(details.title ?? "")}»`;
    case "feedback.resolve":
      return "بستن بازخورد";
    case "feedback.reply":
      return "پاسخ به بازخورد کاربر";
    case "feedback.reopen":
      return "بازگشایی بازخورد";
    case "feedback.delete":
      return `حذف بازخورد #${String(details.feedbackId ?? "")}`;
    case "maintenance.toggle":
      return details.enabled ? "روشن‌کردن حالت تعمیرات" : "خاموش‌کردن حالت تعمیرات";
    case "feature.toggle":
      return `${details.enabled ? "فعال‌سازی" : "غیرفعال‌سازی"} قابلیت «${String(details.feature ?? "")}»`;
    case "feature.enable_all":
      return "فعال‌سازی همهٔ قابلیت‌ها";
    case "rate_limit.update":
      return `تغییر محدودیت نرخ به ${String(details.limit ?? "")} در ${String(details.windowSeconds ?? "")} ثانیه`;
    case "help.update":
      return "ویرایش متن راهنمای ربات";
    case "help.reset":
      return "بازگردانی متن راهنما به پیش‌فرض";
    case "sticker.update":
      return "تغییر استیکر پردازش";
    case "sticker.reset":
      return "بازنشانی استیکر پردازش به 🔎";
    case "operational_error.resolve":
      return "علامت‌گذاری خطا به‌عنوان حل‌شده";
    case "operational_errors.resolve_all":
      return `بستن یکجای خطاها (${String(details.resolved ?? 0)} مورد)`;
    case "operational_errors.cleanup":
      return `پاک‌سازی خطاهای قدیمی (${String(details.deleted ?? 0)} مورد)`;
    case "data.export":
      return `دریافت خروجی داده (${String(details.kind ?? "")})`;
    default:
      return action;
  }
}

// ---------- استیکر فکرکردن ----------

const STICKER_KEY = "thinking_sticker";

// اگر استیکری تنظیم نباشد (یا ارسالش خطا بدهد) این ایموجی فرستاده می‌شود
const FALLBACK_THINKING = "🔎";

export async function getThinkingSticker(): Promise<string | null> {
  const [row] = await getDb().select().from(cache).where(eq(cache.key, STICKER_KEY));
  return (row?.data as { fileId?: string } | undefined)?.fileId ?? null;
}

export async function setThinkingSticker(fileId: string) {
  const data = { fileId };
  await getDb()
    .insert(cache)
    .values({ key: STICKER_KEY, data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
}

export async function clearThinkingSticker() {
  await getDb().delete(cache).where(eq(cache.key, STICKER_KEY));
}

/** ارسال استیکر (یا 🔎)، اجرای کار، و حذف پیام بعد از پایان (چه موفق چه خطا) */
export async function withThinking<T>(ctx: Context, fn: () => Promise<T>): Promise<T> {
  let thinkingMsgId: number | undefined;
  try {
    const fileId = await getThinkingSticker();
    let sent: { message_id: number } | null = null;
    if (fileId) sent = await ctx.replyWithSticker(fileId).catch(() => null);
    if (!sent) sent = await ctx.reply(FALLBACK_THINKING);
    thinkingMsgId = sent.message_id;
  } catch (e) {
    console.error("thinking message error"); // خطای اینجا نباید کار اصلی را خراب کند
  }
  try {
    return await fn();
  } finally {
    if (thinkingMsgId && ctx.chat) {
      await ctx.api.deleteMessage(ctx.chat.id, thinkingMsgId).catch(() => {});
    }
  }
}

// ---------- حالت «منتظر استیکر» (چون سرورلس است، در دیتابیس) ----------

const pendingKey = (id: number) => `pending_sticker:${id}`;

export async function setPendingSticker(userId: number) {
  const data = { at: Date.now() };
  await getDb()
    .insert(cache)
    .values({ key: pendingKey(userId), data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
}

/** اگر در انتظار استیکر بود، true برمی‌گرداند و حالت را پاک می‌کند */
export async function takePendingSticker(userId: number) {
  const rows = await getDb()
    .delete(cache)
    .where(eq(cache.key, pendingKey(userId)))
    .returning({ key: cache.key });
  return rows.length > 0;
}

// ---------- وضعیت ورودی متنی پنل ادمین / بازخورد ----------

export type PendingAdminInput = {
  kind:
    | "feedback"
    | "search"
    | "title"
    | "rate"
    | "help"
    | "feedback_reply"
    | "user_message"
    | "staff_add"
    | "intro";
  target?: number;
  /** فقط برای kind="intro": کلید دکمهٔ منو */
  buttonIntroKey?: string;
  back?: string;
};

const adminInputKey = (id: number) => `admin_input:${id}`;

export async function setAdminInput(userId: number, value: PendingAdminInput) {
  await getDb()
    .insert(cache)
    .values({ key: adminInputKey(userId), data: value })
    .onConflictDoUpdate({
      target: cache.key,
      set: { data: value, updatedAt: new Date() },
    });
}

export async function getAdminInput(userId: number): Promise<PendingAdminInput | null> {
  const [row] = await getDb()
    .select({ data: cache.data })
    .from(cache)
    .where(eq(cache.key, adminInputKey(userId)));
  const data = row?.data as PendingAdminInput | undefined;
  return data && typeof data.kind === "string" ? data : null;
}

export async function clearAdminInput(userId: number) {
  await getDb().delete(cache).where(eq(cache.key, adminInputKey(userId)));
}

export async function takeAdminInput(userId: number): Promise<PendingAdminInput | null> {
  const [row] = await getDb()
    .delete(cache)
    .where(eq(cache.key, adminInputKey(userId)))
    .returning({ data: cache.data });
  const data = row?.data as PendingAdminInput | undefined;
  return data && typeof data.kind === "string" ? data : null;
}
