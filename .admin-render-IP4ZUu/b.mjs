var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// lib/adminPanel.ts
import { and as and2, count as count3, desc as desc3, eq as eq4, gt as gt2, ilike, inArray, isNotNull as isNotNull2, isNull as isNull2, lt, or, sql as sql4 } from "drizzle-orm";
import { GrammyError, InlineKeyboard, InputFile } from "grammy";

// lib/db.ts
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

// lib/schema.ts
var schema_exports = {};
__export(schema_exports, {
  adminAuditLogs: () => adminAuditLogs,
  admins: () => admins,
  bans: () => bans,
  cache: () => cache,
  downloaderCache: () => downloaderCache,
  feedback: () => feedback,
  mediaJobs: () => mediaJobs,
  musicCache: () => musicCache,
  operationalErrors: () => operationalErrors,
  processedUpdates: () => processedUpdates,
  quotas: () => quotas,
  users: () => users,
  voiceJobs: () => voiceJobs
});
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex
} from "drizzle-orm/pg-core";
var ts = (name) => timestamp(name, { withTimezone: true });
var users = pgTable("users", {
  telegramId: bigint("telegram_id", { mode: "number" }).primaryKey(),
  username: text("username"),
  firstName: text("first_name"),
  language: text("language"),
  proUntil: ts("pro_until"),
  isBanned: boolean("is_banned").default(false).notNull(),
  banUntil: ts("ban_until"),
  createdAt: ts("created_at").defaultNow().notNull(),
  lastSeenAt: ts("last_seen_at").defaultNow().notNull()
});
var bans = pgTable("bans", {
  id: serial("id").primaryKey(),
  userId: bigint("user_id", { mode: "number" }).notNull().references(() => users.telegramId, { onDelete: "cascade" }),
  reason: text("reason"),
  bannedBy: text("banned_by").default("admin").notNull(),
  bannedAt: ts("banned_at").defaultNow().notNull(),
  banUntil: ts("ban_until"),
  unbannedAt: ts("unbanned_at")
});
var quotas = pgTable(
  "quotas",
  {
    userId: bigint("user_id", { mode: "number" }).notNull().references(() => users.telegramId, { onDelete: "cascade" }),
    feature: text("feature").notNull(),
    day: text("day").notNull(),
    used: integer("used").default(0).notNull()
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.feature, t.day] })
  })
);
var cache = pgTable("cache", {
  key: text("key").primaryKey(),
  data: jsonb("data").notNull(),
  updatedAt: ts("updated_at").defaultNow().notNull()
});
var voiceJobs = pgTable(
  "voice_jobs",
  {
    id: serial("id").primaryKey(),
    userId: bigint("user_id", { mode: "number" }).notNull().references(() => users.telegramId, { onDelete: "cascade" }),
    chatId: bigint("chat_id", { mode: "number" }).notNull(),
    messageId: integer("message_id").notNull(),
    fileUniqueId: text("file_unique_id").notNull(),
    declaredSec: integer("declared_sec").notNull(),
    billedSec: integer("billed_sec"),
    status: text("status").default("processing").notNull(),
    chargedCost: integer("charged_cost").default(0).notNull(),
    chargedDay: text("charged_day"),
    createdAt: ts("created_at").defaultNow().notNull(),
    finishedAt: ts("finished_at")
  },
  (t) => ({
    // ضد تکرار وبهوک تلگرام
    uniqMsg: uniqueIndex("voice_jobs_chat_msg_uq").on(t.chatId, t.messageId),
    // هر کاربر حداکثر یک job در حال پردازش
    oneActive: uniqueIndex("voice_jobs_one_active_uq").on(t.userId).where(sql`status = 'processing'`),
    byUser: index("voice_jobs_user_idx").on(t.userId, t.createdAt)
  })
);
var admins = pgTable("admins", {
  userId: bigint("user_id", { mode: "number" }).primaryKey(),
  addedBy: bigint("added_by", { mode: "number" }).notNull(),
  title: text("title"),
  permissions: jsonb("permissions").$type().default([]).notNull(),
  createdAt: ts("created_at").defaultNow().notNull()
});
var adminAuditLogs = pgTable(
  "admin_audit_logs",
  {
    id: serial("id").primaryKey(),
    actorId: bigint("actor_id", { mode: "number" }).notNull(),
    action: text("action").notNull(),
    targetId: bigint("target_id", { mode: "number" }),
    details: jsonb("details").$type().default(sql`'{}'::jsonb`).notNull(),
    createdAt: ts("created_at").defaultNow().notNull()
  },
  (t) => ({
    byActor: index("admin_audit_actor_idx").on(t.actorId, t.createdAt),
    byCreated: index("admin_audit_created_idx").on(t.createdAt)
  })
);
var feedback = pgTable(
  "feedback",
  {
    id: serial("id").primaryKey(),
    userId: bigint("user_id", { mode: "number" }).notNull().references(() => users.telegramId, { onDelete: "cascade" }),
    message: text("message").notNull(),
    status: text("status").default("pending").notNull(),
    handledBy: bigint("handled_by", { mode: "number" }),
    handledAt: ts("handled_at"),
    createdAt: ts("created_at").defaultNow().notNull()
  },
  (t) => ({ byStatus: index("feedback_status_idx").on(t.status, t.id) })
);
var operationalErrors = pgTable(
  "operational_errors",
  {
    id: serial("id").primaryKey(),
    fingerprint: text("fingerprint").notNull().unique(),
    source: text("source").notNull(),
    severity: text("severity").default("error").notNull(),
    message: text("message").notNull(),
    occurrences: integer("occurrences").default(1).notNull(),
    firstSeenAt: ts("first_seen_at").defaultNow().notNull(),
    lastSeenAt: ts("last_seen_at").defaultNow().notNull(),
    lastNotifiedAt: ts("last_notified_at"),
    resolvedAt: ts("resolved_at")
  },
  (t) => ({
    byLastSeen: index("operational_errors_last_seen_idx").on(t.lastSeenAt),
    bySource: index("operational_errors_source_idx").on(t.source, t.lastSeenAt)
  })
);
var processedUpdates = pgTable(
  "processed_updates",
  {
    updateId: bigint("update_id", { mode: "number" }).primaryKey(),
    createdAt: ts("created_at").defaultNow().notNull()
  },
  (t) => ({
    byCreated: index("processed_updates_created_idx").on(t.createdAt)
  })
);
var mediaJobs = pgTable(
  "media_jobs",
  {
    id: serial("id").primaryKey(),
    userId: bigint("user_id", { mode: "number" }).notNull(),
    chatId: bigint("chat_id", { mode: "number" }).notNull(),
    messageId: integer("message_id").notNull(),
    kind: text("kind").notNull(),
    status: text("status").default("processing").notNull(),
    durationMs: integer("duration_ms"),
    createdAt: ts("created_at").defaultNow().notNull(),
    finishedAt: ts("finished_at"),
    // قفل را در این لحظه باید رهاشده فرض کرد (تابع قطع شده باشد)
    expiresAt: ts("expires_at").notNull()
  },
  (t) => ({
    // هر پیام فقط یک بار پردازش می‌شود
    uniqMsg: uniqueIndex("media_jobs_chat_msg_uq").on(t.chatId, t.messageId),
    byStatus: index("media_jobs_status_idx").on(t.status, t.expiresAt)
  })
);
var musicCache = pgTable(
  "music_cache",
  {
    id: serial("id").primaryKey(),
    cacheKey: text("cache_key").notNull().unique(),
    title: text("title").notNull(),
    artist: text("artist").notNull(),
    source: text("source").notNull(),
    youtubeId: text("youtube_id"),
    youtubeUrl: text("youtube_url"),
    mp3Url: text("mp3_url"),
    telegramFileId: text("telegram_file_id").notNull(),
    durationSec: integer("duration_sec"),
    coverUrl: text("cover_url"),
    hitCount: integer("hit_count").default(1).notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
    updatedAt: ts("updated_at").defaultNow().notNull()
  },
  (t) => ({
    byYoutubeId: index("music_cache_yt_idx").on(t.youtubeId),
    byTrack: index("music_cache_track_idx").on(t.title, t.artist)
  })
);
var downloaderCache = pgTable(
  "downloader_cache",
  {
    cacheKey: text("cache_key").primaryKey(),
    platform: text("platform").notNull(),
    mediaId: text("media_id").notNull(),
    author: text("author"),
    caption: text("caption"),
    durationSec: integer("duration_sec"),
    coverUrl: text("cover_url"),
    provider: text("provider"),
    /** آرایه‌ای از {type,fileId,width,height} — کاروسل/اسلایدشو چند آیتم دارد */
    items: jsonb("items").$type().notNull(),
    hitCount: integer("hit_count").default(1).notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
    updatedAt: ts("updated_at").defaultNow().notNull()
  },
  (t) => ({
    byMediaId: index("downloader_cache_media_idx").on(t.platform, t.mediaId)
  })
);

// lib/db.ts
var _db = null;
function poolSize() {
  const n = Number(process.env.DB_POOL_MAX);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : 3;
}
function createDb() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL must be set to connect to Supabase Postgres");
  }
  const client = postgres(databaseUrl, {
    max: poolSize(),
    prepare: false,
    connect_timeout: 5,
    // اگر اتصال گیر کرد، بعد از ۵ ثانیه خطا بده
    idle_timeout: 20
  });
  return drizzle(client, { schema: schema_exports });
}
function getDb() {
  return _db ??= createDb();
}
function setDbForTests(db) {
  _db = db;
}

// lib/admins.ts
import { and, count, desc, eq, gt, isNotNull, isNull, lte, sql as sql2 } from "drizzle-orm";

// lib/config.ts
function intEnv(name, def) {
  const raw = process.env[name];
  if (raw === void 0 || raw === "")
    return def;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : def;
}
var TOKENS = {
  dailyFree: intEnv("TOKENS_DAILY_FREE", 10),
  dailyPro: intEnv("TOKENS_DAILY_PRO", 50)
};
var VOICE = {
  maxSeconds: 600,
  maxBytes: 6 * 1024 * 1024,
  staleJobMs: 12e4,
  // به ترتیب صعودی؛ مدت (ثانیه‌ی گردشده به بالا) در اولین ردیفی که جا شود، قرار می‌گیرد
  tiers: [
    { maxSec: 59, cost: 2, pro: false },
    { maxSec: 300, cost: 5, pro: false },
    { maxSec: 600, cost: 10, pro: true }
  ]
};
var FEATURES = {
  assistant: { label: "\u062F\u0633\u062A\u06CC\u0627\u0631 \u0634\u062E\u0635\u06CC", emoji: "\u{1F9E0}", limit: 10 },
  persona: { label: "\u0634\u062E\u0635\u06CC\u062A\u200C\u0647\u0627", emoji: "\u{1F3AD}", limit: 10 },
  voice: { label: "\u{1F399}\u0648\u06CC\u0633 \u27F5 \u0645\u062A\u0646", emoji: "\u{1F399}", limit: TOKENS.dailyFree },
  coin: { label: "\u0642\u06CC\u0645\u062A \u0627\u0631\u0632\u0647\u0627", emoji: "\u{1FA99}", limit: 30 }
};
var FEATURE_KEYS = Object.keys(FEATURES);
function resolveLimit(feature) {
  const raw = process.env[`LIMIT_${feature.toUpperCase()}`];
  const n = raw === void 0 ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : FEATURES[feature].limit;
}
var LIMITS = Object.fromEntries(
  FEATURE_KEYS.map((f) => [f, resolveLimit(f)])
);
var SETTINGS = {
  // مدت اعتبار کش قیمت‌ها در دیتابیس
  pricesTtlMs: 2 * 60 * 1e3,
  // مدت اعتبار کش حافظه‌ای جستجوی تک‌ارز
  coinTtlMs: 60 * 1e3,
  // تایم‌اوت درخواست به APIهای بیرونی
  fetchTimeoutMs: 8e3,
  // ورودی‌ای که به‌عنوان نام/نماد ارز بررسی می‌شود
  coinQueryPattern: /^[A-Za-z0-9 .\-]{1,30}$/,
  // حداکثر ردیف جدول ادمین
  adminPageSize: 50
};

// lib/admins.ts
var ADMIN_PERMISSIONS = [
  { key: "dashboard", label: "\u062F\u0627\u0634\u0628\u0648\u0631\u062F \u0648 \u0622\u0645\u0627\u0631" },
  { key: "users_view", label: "\u0645\u0634\u0627\u0647\u062F\u0647 \u0648 \u062C\u0633\u062A\u062C\u0648\u06CC \u06A9\u0627\u0631\u0628\u0631\u0627\u0646" },
  { key: "users_manage", label: "\u0645\u062F\u06CC\u0631\u06CC\u062A \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 (\u0645\u0633\u062F\u0648\u062F\u06CC/\u067E\u0631\u0648/\u0633\u0647\u0645\u06CC\u0647)" },
  { key: "audit_view", label: "\u06AF\u0632\u0627\u0631\u0634 \u0627\u0642\u062F\u0627\u0645\u0627\u062A \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627" },
  { key: "sticker_manage", label: "\u062A\u0646\u0638\u06CC\u0645 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u067E\u0631\u062F\u0627\u0632\u0634" },
  { key: "help_manage", label: "\u0648\u06CC\u0631\u0627\u06CC\u0634 \u0645\u062A\u0646 \u0631\u0627\u0647\u0646\u0645\u0627" },
  { key: "feedback_manage", label: "\u0645\u062F\u06CC\u0631\u06CC\u062A \u0648 \u067E\u0627\u0633\u062E \u0628\u0647 \u0628\u0627\u0632\u062E\u0648\u0631\u062F\u0647\u0627" },
  { key: "maintenance_manage", label: "\u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A" },
  { key: "features_manage", label: "\u0641\u0639\u0627\u0644/\u063A\u06CC\u0631\u0641\u0639\u0627\u0644\u200C\u06A9\u0631\u062F\u0646 \u0642\u0627\u0628\u0644\u06CC\u062A\u200C\u0647\u0627" },
  { key: "rate_limit_manage", label: "\u062A\u0646\u0638\u06CC\u0645 \u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0646\u0631\u062E" },
  { key: "health_view", label: "\u067E\u0627\u06CC\u0634 \u0633\u0644\u0627\u0645\u062A \u0633\u0631\u0648\u06CC\u0633\u200C\u0647\u0627" },
  { key: "errors_view", label: "\u0645\u0634\u0627\u0647\u062F\u0647 \u0648 \u0645\u062F\u06CC\u0631\u06CC\u062A \u062E\u0637\u0627\u0647\u0627" },
  { key: "export_data", label: "\u062E\u0631\u0648\u062C\u06CC \u062F\u0627\u062F\u0647\u200C\u0647\u0627" }
];
var ALL_PERMISSION_KEYS = ADMIN_PERMISSIONS.map((p) => p.key);
var ADMIN_PRESETS = {
  support: {
    title: "\u067E\u0634\u062A\u06CC\u0628\u0627\u0646",
    label: "\u{1F4EE} \u067E\u0634\u062A\u06CC\u0628\u0627\u0646",
    permissions: ["dashboard", "users_view", "feedback_manage"]
  },
  moderator: {
    title: "\u0646\u0627\u0638\u0631",
    label: "\u{1F6E1} \u0646\u0627\u0638\u0631",
    permissions: ["dashboard", "users_view", "users_manage", "feedback_manage", "audit_view"]
  },
  operator: {
    title: "\u0645\u062F\u06CC\u0631 \u0641\u0646\u06CC",
    label: "\u2699\uFE0F \u0645\u062F\u06CC\u0631 \u0641\u0646\u06CC",
    permissions: [
      "dashboard",
      "sticker_manage",
      "maintenance_manage",
      "features_manage",
      "rate_limit_manage",
      "help_manage",
      "health_view",
      "errors_view",
      "audit_view"
    ]
  },
  full: {
    title: "\u0645\u062F\u06CC\u0631 \u0627\u0631\u0634\u062F",
    label: "\u{1F31F} \u062F\u0633\u062A\u0631\u0633\u06CC \u06A9\u0627\u0645\u0644",
    permissions: [...ALL_PERMISSION_KEYS]
  },
  custom: {
    title: "\u0627\u062F\u0645\u06CC\u0646",
    label: "\u{1F39B} \u0627\u0646\u062A\u062E\u0627\u0628 \u062F\u0633\u062A\u06CC",
    permissions: []
  }
};
function normalizeDigits(value) {
  return value.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632));
}
function parsePositiveInt(raw) {
  const cleaned = normalizeDigits(String(raw ?? "").trim());
  if (!/^\d+$/.test(cleaned))
    return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
function cleanUserSearchTerm(raw) {
  return normalizeDigits(raw.trim()).replace(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\//i, "").replace(/^@/, "").trim();
}
function ownerId() {
  const n = Number(process.env.OWNER_ID);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
var isOwner = (id) => ownerId() === id;
async function getAdminProfile(id) {
  if (isOwner(id)) {
    return {
      isAdmin: true,
      isOwner: true,
      title: "\u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC",
      permissions: new Set(ALL_PERMISSION_KEYS)
    };
  }
  const [row] = await getDb().select({ title: admins.title, permissions: admins.permissions }).from(admins).where(eq(admins.userId, id));
  if (!row) {
    return {
      isAdmin: false,
      isOwner: false,
      title: "\u06A9\u0627\u0631\u0628\u0631",
      permissions: /* @__PURE__ */ new Set()
    };
  }
  const valid = new Set(
    row.permissions.filter(
      (p) => ADMIN_PERMISSIONS.some((item) => item.key === p)
    )
  );
  if (valid.has("users_manage"))
    valid.add("users_view");
  return {
    isAdmin: true,
    isOwner: false,
    title: row.title ?? "\u0627\u062F\u0645\u06CC\u0646",
    permissions: valid
  };
}
var adminCheckCache = /* @__PURE__ */ new Map();
var ADMIN_CACHE_MS = 2e4;
function invalidateAdminCache(userId) {
  if (userId === void 0)
    adminCheckCache.clear();
  else
    adminCheckCache.delete(userId);
}
async function isAdminUser(id) {
  if (isOwner(id))
    return true;
  const cached = adminCheckCache.get(id);
  if (cached && cached.expiresAt > Date.now())
    return cached.value;
  const [r] = await getDb().select({ userId: admins.userId }).from(admins).where(eq(admins.userId, id));
  const value = !!r;
  if (value) {
    adminCheckCache.set(id, { value, expiresAt: Date.now() + ADMIN_CACHE_MS });
  } else {
    adminCheckCache.delete(id);
  }
  return value;
}
async function hasAdminPermission(id, permission) {
  if (isOwner(id))
    return true;
  const [row] = await getDb().select({ permissions: admins.permissions }).from(admins).where(eq(admins.userId, id));
  if (!row)
    return false;
  if (row.permissions.includes(permission))
    return true;
  if (permission === "users_view" && row.permissions.includes("users_manage"))
    return true;
  return false;
}
async function getAdminsWithPermission(permission) {
  const rows = await getDb().select({ userId: admins.userId, permissions: admins.permissions }).from(admins);
  const result = /* @__PURE__ */ new Set();
  const owner = ownerId();
  if (owner)
    result.add(owner);
  for (const r of rows) {
    if (r.permissions.includes(permission) || permission === "users_view" && r.permissions.includes("users_manage")) {
      result.add(r.userId);
    }
  }
  return [...result];
}
async function addAdmin(userId, addedBy) {
  const rows = await getDb().insert(admins).values({ userId, addedBy, permissions: [] }).onConflictDoNothing().returning({ userId: admins.userId });
  invalidateAdminCache(userId);
  return rows.length > 0;
}
async function removeAdmin(userId) {
  await getDb().delete(admins).where(eq(admins.userId, userId));
  invalidateAdminCache(userId);
}
async function listAdmins() {
  return getDb().select().from(admins).orderBy(admins.createdAt);
}
async function updateAdmin(userId, patch) {
  await getDb().update(admins).set(patch).where(eq(admins.userId, userId));
}
async function recordAdminAction(actorId, action, targetId = null, details = {}) {
  await getDb().insert(adminAuditLogs).values({ actorId, action, targetId, details });
}
function isUserActivelyBanned(user, telegramId) {
  if (telegramId !== void 0 && isOwner(telegramId))
    return false;
  if (!user.isBanned)
    return false;
  if (!user.banUntil)
    return true;
  return user.banUntil.getTime() > Date.now();
}
async function expireStaleBans() {
  const db = getDb();
  const expired = await db.update(users).set({ isBanned: false, banUntil: null }).where(and(eq(users.isBanned, true), isNotNull(users.banUntil), lte(users.banUntil, sql2`now()`))).returning({ id: users.telegramId });
  if (expired.length > 0) {
    for (const u of expired) {
      await db.update(bans).set({ unbannedAt: /* @__PURE__ */ new Date() }).where(and(eq(bans.userId, u.id), isNull(bans.unbannedAt)));
    }
  }
  return expired.length;
}
async function banUserAccount(params) {
  const { actorId, userId, hours, via = "telegram" } = params;
  if (isOwner(userId))
    return { ok: false, reason: "owner" };
  if (actorId > 0 && actorId === userId)
    return { ok: false, reason: "self" };
  if (await isAdminUser(userId))
    return { ok: false, reason: "admin" };
  const until = hours === null ? null : new Date(Date.now() + hours * 60 * 60 * 1e3);
  const banReason = params.reason ?? (hours === null ? "admin_permanent" : `admin_${hours}h`);
  const updated = await getDb().transaction(async (tx) => {
    const [existing] = await tx.select({ id: users.telegramId }).from(users).where(eq(users.telegramId, userId));
    if (!existing)
      return false;
    await tx.update(users).set({ isBanned: true, banUntil: until }).where(eq(users.telegramId, userId));
    await tx.update(bans).set({ unbannedAt: /* @__PURE__ */ new Date() }).where(and(eq(bans.userId, userId), isNull(bans.unbannedAt)));
    await tx.insert(bans).values({
      userId,
      reason: banReason,
      bannedBy: actorId > 0 ? String(actorId) : "web_admin",
      banUntil: until
    });
    return true;
  });
  if (!updated)
    return { ok: false, reason: "not_found" };
  await recordAdminAction(actorId, "user.ban", userId, { hours, via });
  return { ok: true, until };
}
async function unbanUserAccount(params) {
  const { actorId, userId, via = "telegram" } = params;
  await getDb().transaction(async (tx) => {
    await tx.update(users).set({ isBanned: false, banUntil: null }).where(eq(users.telegramId, userId));
    await tx.update(bans).set({ unbannedAt: /* @__PURE__ */ new Date() }).where(and(eq(bans.userId, userId), isNull(bans.unbannedAt)));
  });
  await recordAdminAction(actorId, "user.unban", userId, { via });
}
async function updateUserPro(params) {
  const { actorId, userId, days, via = "telegram" } = params;
  if (!Number.isInteger(days) || days < 0 || days > 3650) {
    throw new Error("Invalid Pro days");
  }
  await getDb().update(users).set({
    proUntil: days === 0 ? null : sql2`greatest(coalesce(${users.proUntil}, now()), now()) + (${days} * interval '1 day')`
  }).where(eq(users.telegramId, userId));
  await recordAdminAction(actorId, "user.pro.update", userId, { days, via });
}
async function getUserQuotaSummary(userId, proUntil) {
  const day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  const isPro = !!proUntil && proUntil.getTime() > Date.now();
  const db = getDb();
  const [quotaRows, [banCount], [openBan], [voice24h]] = await Promise.all([
    db.select({ feature: quotas.feature, used: quotas.used }).from(quotas).where(and(eq(quotas.userId, userId), eq(quotas.day, day))),
    db.select({ value: count() }).from(bans).where(eq(bans.userId, userId)),
    db.select({ reason: bans.reason, bannedAt: bans.bannedAt }).from(bans).where(and(eq(bans.userId, userId), isNull(bans.unbannedAt))).orderBy(desc(bans.id)).limit(1),
    db.select({ value: count() }).from(voiceJobs).where(and(eq(voiceJobs.userId, userId), gt(voiceJobs.createdAt, sql2`now() - interval '24 hours'`)))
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
    voiceJobs24h: voice24h?.value ?? 0
  };
}
async function resetUserDailyQuota(params) {
  const { actorId, userId, via = "telegram" } = params;
  const day = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
  await getDb().delete(quotas).where(and(eq(quotas.userId, userId), eq(quotas.day, day)));
  await recordAdminAction(actorId, "user.quota.reset", userId, { day, via });
}
var PERM_LABEL_MAP = new Map(ADMIN_PERMISSIONS.map((p) => [p.key, p.label]));
function formatAuditAction(action, details = {}) {
  switch (action) {
    case "user.ban": {
      const h = details.hours;
      return h ? `\u0645\u0633\u062F\u0648\u062F\u0633\u0627\u0632\u06CC \u06A9\u0627\u0631\u0628\u0631 (${h} \u0633\u0627\u0639\u062A)` : "\u0645\u0633\u062F\u0648\u062F\u0633\u0627\u0632\u06CC \u062F\u0627\u0626\u0645\u06CC \u06A9\u0627\u0631\u0628\u0631";
    }
    case "user.unban":
      return "\u0631\u0641\u0639 \u0645\u0633\u062F\u0648\u062F\u06CC \u06A9\u0627\u0631\u0628\u0631";
    case "user.pro.update": {
      const d = Number(details.days ?? 0);
      return d === 0 ? "\u0644\u063A\u0648 \u0627\u0634\u062A\u0631\u0627\u06A9 Pro \u06A9\u0627\u0631\u0628\u0631" : `\u0627\u0641\u0632\u0648\u062F\u0646 ${d} \u0631\u0648\u0632 \u0627\u0634\u062A\u0631\u0627\u06A9 Pro`;
    }
    case "user.quota.reset":
      return "\u0631\u06CC\u0633\u062A \u0633\u0647\u0645\u06CC\u0647\u0654 \u0631\u0648\u0632\u0627\u0646\u0647\u0654 \u06A9\u0627\u0631\u0628\u0631";
    case "user.message.send":
      return "\u0627\u0631\u0633\u0627\u0644 \u067E\u06CC\u0627\u0645 \u0645\u0633\u062A\u0642\u06CC\u0645 \u0628\u0647 \u06A9\u0627\u0631\u0628\u0631";
    case "admin.add":
      return `\u0627\u0641\u0632\u0648\u062F\u0646 \u0627\u062F\u0645\u06CC\u0646 \u062C\u062F\u06CC\u062F (${String(details.preset ?? "\u0633\u0641\u0627\u0631\u0634\u06CC")})`;
    case "admin.remove":
      return "\u062D\u0630\u0641 \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u062F\u0645\u06CC\u0646";
    case "admin.preset.update":
      return `\u0627\u0639\u0645\u0627\u0644 \u0642\u0627\u0644\u0628 \u062F\u0633\u062A\u0631\u0633\u06CC (${String(details.preset ?? "")})`;
    case "admin.permission.update": {
      const p = String(details.permission ?? "");
      const label2 = PERM_LABEL_MAP.get(p) ?? p;
      return `${details.enabled ? "\u0641\u0639\u0627\u0644\u200C\u0633\u0627\u0632\u06CC" : "\u0644\u063A\u0648"} \u0645\u062C\u0648\u0632 \xAB${label2}\xBB`;
    }
    case "admin.title.update":
      return `\u062A\u063A\u06CC\u06CC\u0631 \u0644\u0642\u0628 \u0627\u062F\u0645\u06CC\u0646 \u0628\u0647 \xAB${String(details.title ?? "")}\xBB`;
    case "feedback.resolve":
      return "\u0628\u0633\u062A\u0646 \u0628\u0627\u0632\u062E\u0648\u0631\u062F";
    case "feedback.reply":
      return "\u067E\u0627\u0633\u062E \u0628\u0647 \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u06A9\u0627\u0631\u0628\u0631";
    case "feedback.reopen":
      return "\u0628\u0627\u0632\u06AF\u0634\u0627\u06CC\u06CC \u0628\u0627\u0632\u062E\u0648\u0631\u062F";
    case "maintenance.toggle":
      return details.enabled ? "\u0631\u0648\u0634\u0646\u200C\u06A9\u0631\u062F\u0646 \u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A" : "\u062E\u0627\u0645\u0648\u0634\u200C\u06A9\u0631\u062F\u0646 \u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A";
    case "feature.toggle":
      return `${details.enabled ? "\u0641\u0639\u0627\u0644\u200C\u0633\u0627\u0632\u06CC" : "\u063A\u06CC\u0631\u0641\u0639\u0627\u0644\u200C\u0633\u0627\u0632\u06CC"} \u0642\u0627\u0628\u0644\u06CC\u062A \xAB${String(details.feature ?? "")}\xBB`;
    case "feature.enable_all":
      return "\u0641\u0639\u0627\u0644\u200C\u0633\u0627\u0632\u06CC \u0647\u0645\u0647\u0654 \u0642\u0627\u0628\u0644\u06CC\u062A\u200C\u0647\u0627";
    case "rate_limit.update":
      return `\u062A\u063A\u06CC\u06CC\u0631 \u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0646\u0631\u062E \u0628\u0647 ${String(details.limit ?? "")} \u062F\u0631 ${String(details.windowSeconds ?? "")} \u062B\u0627\u0646\u06CC\u0647`;
    case "help.update":
      return "\u0648\u06CC\u0631\u0627\u06CC\u0634 \u0645\u062A\u0646 \u0631\u0627\u0647\u0646\u0645\u0627\u06CC \u0631\u0628\u0627\u062A";
    case "help.reset":
      return "\u0628\u0627\u0632\u06AF\u0631\u062F\u0627\u0646\u06CC \u0645\u062A\u0646 \u0631\u0627\u0647\u0646\u0645\u0627 \u0628\u0647 \u067E\u06CC\u0634\u200C\u0641\u0631\u0636";
    case "sticker.update":
      return "\u062A\u063A\u06CC\u06CC\u0631 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u067E\u0631\u062F\u0627\u0632\u0634";
    case "sticker.reset":
      return "\u0628\u0627\u0632\u0646\u0634\u0627\u0646\u06CC \u0627\u0633\u062A\u06CC\u06A9\u0631 \u067E\u0631\u062F\u0627\u0632\u0634 \u0628\u0647 \u{1F50E}";
    case "operational_error.resolve":
      return "\u0639\u0644\u0627\u0645\u062A\u200C\u06AF\u0630\u0627\u0631\u06CC \u062E\u0637\u0627 \u0628\u0647\u200C\u0639\u0646\u0648\u0627\u0646 \u062D\u0644\u200C\u0634\u062F\u0647";
    case "operational_errors.resolve_all":
      return `\u0628\u0633\u062A\u0646 \u06CC\u06A9\u062C\u0627\u06CC \u062E\u0637\u0627\u0647\u0627 (${String(details.resolved ?? 0)} \u0645\u0648\u0631\u062F)`;
    case "operational_errors.cleanup":
      return `\u067E\u0627\u06A9\u200C\u0633\u0627\u0632\u06CC \u062E\u0637\u0627\u0647\u0627\u06CC \u0642\u062F\u06CC\u0645\u06CC (${String(details.deleted ?? 0)} \u0645\u0648\u0631\u062F)`;
    case "data.export":
      return `\u062F\u0631\u06CC\u0627\u0641\u062A \u062E\u0631\u0648\u062C\u06CC \u062F\u0627\u062F\u0647 (${String(details.kind ?? "")})`;
    default:
      return action;
  }
}
var STICKER_KEY = "thinking_sticker";
async function getThinkingSticker() {
  const [row] = await getDb().select().from(cache).where(eq(cache.key, STICKER_KEY));
  return row?.data?.fileId ?? null;
}
async function setThinkingSticker(fileId) {
  const data = { fileId };
  await getDb().insert(cache).values({ key: STICKER_KEY, data }).onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: /* @__PURE__ */ new Date() } });
}
async function clearThinkingSticker() {
  await getDb().delete(cache).where(eq(cache.key, STICKER_KEY));
}
var pendingKey = (id) => `pending_sticker:${id}`;
async function setPendingSticker(userId) {
  const data = { at: Date.now() };
  await getDb().insert(cache).values({ key: pendingKey(userId), data }).onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: /* @__PURE__ */ new Date() } });
}
async function takePendingSticker(userId) {
  const rows = await getDb().delete(cache).where(eq(cache.key, pendingKey(userId))).returning({ key: cache.key });
  return rows.length > 0;
}
var adminInputKey = (id) => `admin_input:${id}`;
async function setAdminInput(userId, value) {
  await getDb().insert(cache).values({ key: adminInputKey(userId), data: value }).onConflictDoUpdate({
    target: cache.key,
    set: { data: value, updatedAt: /* @__PURE__ */ new Date() }
  });
}
async function getAdminInput(userId) {
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, adminInputKey(userId)));
  const data = row?.data;
  return data && typeof data.kind === "string" ? data : null;
}
async function clearAdminInput(userId) {
  await getDb().delete(cache).where(eq(cache.key, adminInputKey(userId)));
}
async function takeAdminInput(userId) {
  const [row] = await getDb().delete(cache).where(eq(cache.key, adminInputKey(userId))).returning({ data: cache.data });
  const data = row?.data;
  return data && typeof data.kind === "string" ? data : null;
}

// lib/adminControls.ts
import { eq as eq2 } from "drizzle-orm";
var MANAGED_FEATURES = [
  { key: "voice", label: "\u0648\u06CC\u0633 \u0628\u0647 \u0645\u062A\u0646", emoji: "\u{1F399}" },
  { key: "music", label: "\u0645\u0648\u0632\u06CC\u06A9 \u0648 \u0634\u0632\u0645", emoji: "\u{1F3B5}" },
  { key: "downloader", label: "\u062F\u0627\u0646\u0644\u0648\u062F\u0631 \u0627\u06CC\u0646\u0633\u062A\u0627 \u0648 \u062A\u06CC\u06A9\u200C\u062A\u0627\u06A9", emoji: "\u{1F4E5}" },
  { key: "coin", label: "\u0631\u0645\u0632\u0627\u0631\u0632\u0647\u0627 \u0648 \u0642\u06CC\u0645\u062A", emoji: "\u{1F4B0}" },
  { key: "news", label: "\u0627\u062E\u0628\u0627\u0631 \u0631\u0648\u0632", emoji: "\u{1F4F0}" },
  { key: "media", label: "\u062A\u0628\u062F\u06CC\u0644 \u0631\u0633\u0627\u0646\u0647", emoji: "\u{1F3A8}" }
];
var runtimeCache = /* @__PURE__ */ new Map();
var SETTINGS_CACHE_MS = 2e4;
var INTRO_CACHE_MS = 5e3;
function clearAdminRuntimeCache() {
  runtimeCache.clear();
}
async function getSetting(key, fallback, ttlMs = SETTINGS_CACHE_MS) {
  const cached = runtimeCache.get(key);
  if (cached && cached.expiresAt > Date.now())
    return cached.value;
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq2(cache.key, key));
  const value = row?.data?.value ?? fallback;
  runtimeCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}
async function setSetting(key, value, ttlMs = SETTINGS_CACHE_MS) {
  const data = { value };
  await getDb().insert(cache).values({ key, data }).onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: /* @__PURE__ */ new Date() } });
  runtimeCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}
var BUTTON_INTRO_BUTTONS = [
  { key: "voice", btn: "voice" },
  { key: "music", btn: "music" },
  { key: "downloader", btn: "downloader" },
  { key: "news", btn: "news" },
  { key: "prices", btn: "prices" },
  { key: "media_video_note", btn: "mediaVideoNote" },
  { key: "media_stickers", btn: "mediaStickers" },
  { key: "feedback", btn: "feedback" },
  { key: "help", btn: "help" }
];
var buttonIntroKey = (key) => `admin:button_intro:${key}`;
function isButtonIntroKey(value) {
  return BUTTON_INTRO_BUTTONS.some((entry) => entry.key === value);
}
async function getButtonIntroEntry(key) {
  if (!isButtonIntroKey(key))
    return null;
  const raw = await getSetting(buttonIntroKey(key), null, INTRO_CACHE_MS);
  if (!raw)
    return null;
  if (typeof raw === "string")
    return { text: raw };
  if (typeof raw.text === "string" && raw.text.length > 0) {
    return {
      text: raw.text,
      entities: Array.isArray(raw.entities) && raw.entities.length > 0 ? raw.entities : void 0
    };
  }
  return null;
}
async function getButtonIntro(key) {
  return (await getButtonIntroEntry(key))?.text ?? null;
}
async function getAllButtonIntros() {
  const entries = await Promise.all(
    BUTTON_INTRO_BUTTONS.map(async (entry) => [entry.key, await getButtonIntro(entry.key)])
  );
  return new Map(entries);
}
async function setButtonIntro(key, text2, entities) {
  if (!isButtonIntroKey(key))
    return;
  if (text2 === null) {
    await getDb().delete(cache).where(eq2(cache.key, buttonIntroKey(key)));
    runtimeCache.set(buttonIntroKey(key), { value: null, expiresAt: Date.now() + INTRO_CACHE_MS });
    return;
  }
  const value = entities && entities.length > 0 ? { text: text2, entities } : text2;
  await setSetting(buttonIntroKey(key), value, INTRO_CACHE_MS);
}
async function sendButtonIntro(ctx, key, replyMarkup) {
  if (!isButtonIntroKey(key))
    return false;
  const entry = await getButtonIntroEntry(key);
  if (!entry)
    return false;
  const other = {};
  if (entry.entities?.length)
    other.entities = entry.entities;
  if (replyMarkup !== void 0)
    other.reply_markup = replyMarkup;
  if (Object.keys(other).length > 0) {
    await ctx.reply(entry.text, other);
  } else {
    await ctx.reply(entry.text);
  }
  return true;
}
async function getMaintenanceMode() {
  return getSetting("admin:maintenance", false);
}
async function setMaintenanceMode(enabled) {
  await setSetting("admin:maintenance", enabled);
}
async function isFeatureEnabled(feature) {
  return getSetting(`admin:feature:${feature}`, true);
}
async function setFeatureEnabled(feature, enabled) {
  await setSetting(`admin:feature:${feature}`, enabled);
}
async function getAllFeatureStates() {
  return Promise.all(
    MANAGED_FEATURES.map(async (feature) => ({
      ...feature,
      enabled: await isFeatureEnabled(feature.key)
    }))
  );
}
async function enableAllFeatures() {
  await Promise.all(MANAGED_FEATURES.map((feature) => setFeatureEnabled(feature.key, true)));
}
var RATE_LIMIT_PRESETS = [
  { label: "\u0633\u062E\u062A\u200C\u06AF\u06CC\u0631\u0627\u0646\u0647 (\u06F5 \u062F\u0631 \u06F5 \u062B\u0627\u0646\u06CC\u0647)", limit: 5, windowSeconds: 5 },
  { label: "\u067E\u06CC\u0634\u200C\u0641\u0631\u0636 (\u06F1\u06F0 \u062F\u0631 \u06F5 \u062B\u0627\u0646\u06CC\u0647)", limit: 10, windowSeconds: 5 },
  { label: "\u0631\u0648\u0627\u0646 (\u06F2\u06F0 \u062F\u0631 \u06F5 \u062B\u0627\u0646\u06CC\u0647)", limit: 20, windowSeconds: 5 },
  { label: "\u0622\u0632\u0627\u062F (\u06F3\u06F0 \u062F\u0631 \u06F1\u06F0 \u062B\u0627\u0646\u06CC\u0647)", limit: 30, windowSeconds: 10 }
];
async function getAdminRateLimit() {
  const value = await getSetting("admin:rate_limit", {
    limit: 10,
    windowSeconds: 5
  });
  if (!value || !Number.isInteger(value.limit) || value.limit < 1 || value.limit > 100 || !Number.isInteger(value.windowSeconds) || value.windowSeconds < 1 || value.windowSeconds > 60) {
    return { limit: 10, windowSeconds: 5 };
  }
  return value;
}
async function setAdminRateLimit(settings) {
  if (!Number.isInteger(settings.limit) || settings.limit < 1 || settings.limit > 100 || !Number.isInteger(settings.windowSeconds) || settings.windowSeconds < 1 || settings.windowSeconds > 60) {
    throw new Error("Invalid rate limit settings");
  }
  await setSetting("admin:rate_limit", settings);
}

// lib/menu.ts
var DEFS = {
  help: { emoji: "\u2753", text: "\u0631\u0627\u0647\u0646\u0645\u0627" },
  feedback: { emoji: "\u{1F4EE}", text: "\u0646\u0638\u0631\u062A \u0686\u06CC\u0647\u061F" },
  prices: { emoji: "\u{1F4B0}", text: "\u0642\u06CC\u0645\u062A \u0627\u0631\u0632\u0647\u0627" },
  voice: { emoji: "\u{1F399}", text: "\u0648\u06CC\u0633 \u27F5 \u0645\u062A\u0646" },
  music: { emoji: "\u{1F3B5}", text: "\u0645\u0648\u0632\u06CC\u06A9 \u06CC\u0627\u0628" },
  downloader: { emoji: "\u{1F4E5}", text: "\u062F\u0627\u0646\u0644\u0648\u062F\u0631" },
  news: { emoji: "\u{1F4F0}", text: "\u062E\u0628\u0631\u0647\u0627\u06CC \u0627\u0645\u0631\u0648\u0632" },
  mediaStickers: { emoji: "\u{1F3A8}", text: "\u0627\u0633\u062A\u06CC\u06A9\u0631 \u0648 \u06AF\u06CC\u0641 \u0628\u0633\u0627\u0632" },
  mediaVideoNote: { emoji: "\u{1F4FD}\uFE0F", text: "\u0648\u06CC\u062F\u06CC\u0648 \u0645\u0633\u06CC\u062C \u0628\u0633\u0627\u0632" },
  settings: { emoji: "\u2699\uFE0F", text: "\u062A\u0646\u0638\u06CC\u0645\u0627\u062A" },
  menu: { emoji: "\u{1F3E0}", text: "\u0645\u0646\u0648\u06CC \u0627\u0635\u0644\u06CC" }
};
var label = (key) => `${DEFS[key].emoji} ${DEFS[key].text}`;
var BTN = {
  help: label("help"),
  feedback: label("feedback"),
  prices: label("prices"),
  voice: label("voice"),
  music: label("music"),
  downloader: label("downloader"),
  news: label("news"),
  mediaStickers: label("mediaStickers"),
  mediaVideoNote: label("mediaVideoNote"),
  settings: label("settings"),
  menu: label("menu"),
  cancel: "\u2716\uFE0F \u0644\u063A\u0648",
  cryptoMarket: "\u{1F4C8} \u0648\u0636\u0639\u06CC\u062A \u0628\u0627\u0632\u0627\u0631",
  cryptoFearGreed: "\u{1F628} \u062A\u0631\u0633 \u06CC\u0627 \u0637\u0645\u0639\u061F",
  cryptoMarketCap: "\u{1F4B0} \u062D\u062C\u0645 \u0628\u0627\u0632\u0627\u0631",
  cryptoDominance: "\u{1F451} \u0633\u0647\u0645 \u0628\u0627\u0632\u0627\u0631 \u0628\u06CC\u062A\u200C\u06A9\u0648\u06CC\u0646",
  cryptoGainers: "\u{1F680} \u0686\u06CC \u0628\u06CC\u0634\u062A\u0631 \u0631\u0634\u062F \u06A9\u0631\u062F\u061F",
  cryptoLosers: "\u{1F4C9} \u0686\u06CC \u0628\u06CC\u0634\u062A\u0631 \u0627\u0641\u062A \u06A9\u0631\u062F\u061F",
  cryptoTop: "\u{1F3C6} \u0627\u0631\u0632\u0647\u0627\u06CC \u0628\u0631\u062A\u0631",
  cryptoTrending: "\u{1F525} \u062A\u0631\u0646\u062F\u0647\u0627",
  cryptoPopular: "\u{1F440} \u0645\u062D\u0628\u0648\u0628\u200C\u062A\u0631\u06CC\u0646\u200C\u0647\u0627",
  cryptoUsdt: "\u{1F4B5} \u0642\u06CC\u0645\u062A \u062A\u062A\u0631",
  cryptoCalculator: "\u{1F9EE}\u0645\u0642\u0627\u06CC\u0633\u0647 \u062F\u0648 \u0627\u0631\u0632"
};
function mainMenu(_isAdmin = false) {
  const keyboard = [
    [BTN.voice, BTN.music],
    [BTN.downloader],
    [BTN.news, BTN.prices],
    [BTN.mediaVideoNote, BTN.mediaStickers],
    [BTN.feedback, BTN.help],
    [BTN.settings]
  ];
  return {
    keyboard,
    resize_keyboard: true,
    input_field_placeholder: "\u06CC\u06A9\u06CC \u0627\u0632 \u062F\u06A9\u0645\u0647\u200C\u0647\u0627 \u0631\u0648 \u0628\u0632\u0646 \u2728"
  };
}
function cancelMenu(placeholder = "\u0628\u0631\u0627\u06CC \u062E\u0631\u0648\u062C\u060C \xAB\u2716\uFE0F \u0644\u063A\u0648\xBB \u0631\u0648 \u0628\u0632\u0646") {
  return {
    keyboard: [[BTN.cancel]],
    resize_keyboard: true,
    input_field_placeholder: placeholder
  };
}

// lib/mode.ts
import { eq as eq3 } from "drizzle-orm";
var modeKey = (userId) => `mode:${userId}`;
async function clearMode(userId) {
  await getDb().delete(cache).where(eq3(cache.key, modeKey(userId)));
}
async function getMode(userId) {
  const [row] = await getDb().select().from(cache).where(eq3(cache.key, modeKey(userId)));
  return row?.data?.mode;
}

// lib/adminObservability.ts
import { createHmac } from "node:crypto";
import { count as count2, desc as desc2, gte, sql as sql3, sum } from "drizzle-orm";

// lib/geminiKeys.ts
import { createHash } from "node:crypto";

// lib/rateLimit.ts
import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
var _redis;
function setRedisForTests(client) {
  _redis = client;
}

// lib/geminiKeys.ts
var COOLDOWN_MS = 10 * 60 * 1e3;
var COOLDOWN_SEC = Math.floor(COOLDOWN_MS / 1e3);
function geminiKeys() {
  const configured = [process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY];
  return [
    ...new Set(
      configured.flatMap((raw) => (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean))
    )
  ];
}

// lib/adminObservability.ts
async function probe(name, run) {
  const started = Date.now();
  try {
    const detail = await run();
    const warning = detail.startsWith("WARN:");
    return {
      status: warning ? "warning" : "ok",
      detail: warning ? detail.slice("WARN:".length) : detail,
      latencyMs: Date.now() - started
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : `${name} unavailable`;
    const notConfigured = message.startsWith("NOT_CONFIGURED:");
    return {
      status: notConfigured ? "warning" : "error",
      detail: notConfigured ? message.slice("NOT_CONFIGURED:".length) : message.slice(0, 100),
      latencyMs: Date.now() - started
    };
  }
}
async function httpCheck(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5e3) });
  if (!response.ok)
    throw new Error(`HTTP ${response.status}`);
  return response;
}
async function collectHealthChecks() {
  const db = probe("database", async () => {
    await getDb().execute(sql3`select 1`);
    return "\u0627\u062A\u0635\u0627\u0644 \u0628\u0631\u0642\u0631\u0627\u0631 \u0627\u0633\u062A";
  });
  const telegram = probe("telegram", async () => {
    const token = process.env.BOT_TOKEN;
    if (!token)
      throw new Error("BOT_TOKEN \u062A\u0646\u0638\u06CC\u0645 \u0646\u06CC\u0633\u062A");
    const response = await httpCheck(`https://api.telegram.org/bot${token}/getWebhookInfo`);
    const payload = await response.json();
    if (!payload.ok || !payload.result)
      throw new Error("\u067E\u0627\u0633\u062E Telegram \u0646\u0627\u0645\u0639\u062A\u0628\u0631 \u0627\u0633\u062A");
    const expectedUrl = process.env.APP_URL ? `${process.env.APP_URL.replace(/\/$/, "")}/api/webhook` : null;
    const matches = !expectedUrl || payload.result.url === expectedUrl;
    const queue = payload.result.pending_update_count ?? 0;
    const warning = !matches || Boolean(payload.result.last_error_message) || queue > 100;
    const detail = [
      matches ? "\u0648\u0628\u0647\u0648\u06A9 \u062B\u0628\u062A \u0627\u0633\u062A" : "\u0647\u0634\u062F\u0627\u0631: \u0622\u062F\u0631\u0633 \u0648\u0628\u0647\u0648\u06A9 \u0628\u0627 APP_URL \u0647\u0645\u0627\u0647\u0646\u06AF \u0646\u06CC\u0633\u062A",
      `${queue} \u0622\u067E\u062F\u06CC\u062A \u0645\u0639\u0637\u0644`,
      payload.result.last_error_message ? "\u0647\u0634\u062F\u0627\u0631: \u062E\u0637\u0627\u06CC \u0627\u062E\u06CC\u0631 \u062B\u0628\u062A \u0634\u062F\u0647" : "\u0628\u062F\u0648\u0646 \u062E\u0637\u0627\u06CC \u0627\u062E\u06CC\u0631"
    ].join(" \xB7 ");
    return warning ? `WARN:${detail}` : detail;
  });
  const redis = probe("redis", async () => {
    const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
    if (!url || !token)
      throw new Error("NOT_CONFIGURED:Upstash \u062A\u0646\u0638\u06CC\u0645 \u0646\u0634\u062F\u0647");
    const response = await httpCheck(`${url.replace(/\/$/, "")}/ping`, {
      headers: { authorization: `Bearer ${token}` }
    });
    const payload = await response.json();
    if (payload.result !== "PONG")
      throw new Error("\u067E\u0627\u0633\u062E Redis \u0646\u0627\u0645\u0639\u062A\u0628\u0631 \u0627\u0633\u062A");
    return "\u0627\u062A\u0635\u0627\u0644 \u0628\u0631\u0642\u0631\u0627\u0631 \u0627\u0633\u062A";
  });
  const configuredGeminiKey = geminiKeys()[0];
  const gemini = probe("gemini", async () => {
    if (!configuredGeminiKey)
      throw new Error("NOT_CONFIGURED:\u06A9\u0644\u06CC\u062F Gemini \u062A\u0646\u0638\u06CC\u0645 \u0646\u0634\u062F\u0647");
    await httpCheck("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
      headers: { "x-goog-api-key": configuredGeminiKey }
    });
    return "API \u062F\u0631 \u062F\u0633\u062A\u0631\u0633 \u0627\u0633\u062A";
  });
  const coinGecko = probe("coingecko", async () => {
    await httpCheck("https://api.coingecko.com/api/v3/ping");
    return "API \u062F\u0631 \u062F\u0633\u062A\u0631\u0633 \u0627\u0633\u062A";
  });
  const results = await Promise.all([db, telegram, redis, gemini, coinGecko]);
  return {
    checks: [
      { name: "\u062F\u06CC\u062A\u0627\u0628\u06CC\u0633", result: results[0] },
      { name: "\u062A\u0644\u06AF\u0631\u0627\u0645 \u0648 \u0648\u0628\u0647\u0648\u06A9", result: results[1] },
      { name: "Upstash Redis", result: results[2] },
      { name: "Gemini", result: results[3] },
      { name: "CoinGecko", result: results[4] }
    ],
    runtime: {
      uptimeSeconds: Math.floor(process.uptime()),
      checkedAt: (/* @__PURE__ */ new Date()).toLocaleString("fa-IR", { timeZone: "Asia/Tehran" }),
      version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) ?? "\u0645\u062D\u06CC\u0637 \u0645\u062D\u0644\u06CC"
    }
  };
}
function userReference(id) {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32)
    throw new Error("SESSION_SECRET \u0645\u0639\u062A\u0628\u0631 \u0628\u0631\u0627\u06CC \u0646\u0627\u0634\u0646\u0627\u0633\u200C\u0633\u0627\u0632\u06CC \u062E\u0631\u0648\u062C\u06CC \u0644\u0627\u0632\u0645 \u0627\u0633\u062A");
  return createHmac("sha256", secret).update(`export-user:${id}`).digest("hex").slice(0, 16);
}
function safeCsv(value) {
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}
async function analyticsData() {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1e3);
  const [usersTotal, usersActive, usersBanned, actions, errors] = await Promise.all([
    getDb().select({ value: count2() }).from(users),
    getDb().select({ value: count2() }).from(users).where(gte(users.lastSeenAt, since)),
    getDb().select({ value: count2() }).from(users).where(sql3`${users.isBanned} = true`),
    getDb().select({ action: adminAuditLogs.action, total: count2() }).from(adminAuditLogs).where(gte(adminAuditLogs.createdAt, since)).groupBy(adminAuditLogs.action).orderBy(desc2(count2())),
    getDb().select({
      source: operationalErrors.source,
      uniqueErrors: count2(),
      occurrences: sum(operationalErrors.occurrences)
    }).from(operationalErrors).where(gte(operationalErrors.lastSeenAt, since)).groupBy(operationalErrors.source).orderBy(desc2(sum(operationalErrors.occurrences)))
  ]);
  return {
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    periodDays: 30,
    users: {
      total: usersTotal[0]?.value ?? 0,
      activeLast30Days: usersActive[0]?.value ?? 0,
      currentlyBanned: usersBanned[0]?.value ?? 0
    },
    adminActionsByType: actions.map((row) => ({ action: row.action, count: row.total })),
    operationalErrorsBySource: errors.map((row) => ({
      source: row.source,
      uniqueErrors: row.uniqueErrors,
      occurrences: Number(row.occurrences ?? 0)
    }))
  };
}
async function buildAdminExport(kind) {
  await expireStaleBans();
  if (kind === "analytics") {
    return {
      filename: `bot-analytics-${Date.now()}.json`,
      content: JSON.stringify(await analyticsData(), null, 2),
      description: "\u0622\u0645\u0627\u0631 \u062A\u062C\u0645\u06CC\u0639\u06CC \u06F3\u06F0 \u0631\u0648\u0632\u0647\u061B \u0628\u062F\u0648\u0646 \u0634\u0646\u0627\u0633\u0647\u0654 \u06A9\u0627\u0631\u0628\u0631\u0627\u0646"
    };
  }
  const MAX_ROWS = 1e4;
  const [total] = await getDb().select({ value: count2() }).from(users);
  const rows = await getDb().select({
    id: users.telegramId,
    createdAt: users.createdAt,
    lastSeenAt: users.lastSeenAt,
    isBanned: users.isBanned,
    proUntil: users.proUntil
  }).from(users).orderBy(users.telegramId).limit(MAX_ROWS);
  const safeRows = rows.map((row) => ({
    userRef: userReference(row.id),
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    banned: row.isBanned,
    proUntil: row.proUntil?.toISOString() ?? null
  }));
  const note = `\u0631\u062F\u06CC\u0641\u200C\u0647\u0627\u06CC \u062E\u0631\u0648\u062C\u06CC: ${rows.length} \u0627\u0632 ${total.value}\u061B \u0634\u0646\u0627\u0633\u0647\u200C\u0647\u0627 \u0648 \u0646\u0627\u0645\u200C\u0647\u0627 \u062D\u0630\u0641/\u0646\u0627\u0634\u0646\u0627\u0633\u200C\u0633\u0627\u0632\u06CC \u0634\u062F\u0647\u200C\u0627\u0646\u062F.`;
  if (kind === "users-csv") {
    const headers = ["user_ref", "created_at", "last_seen_at", "banned", "pro_until"];
    const content = [
      headers.join(","),
      ...safeRows.map(
        (row) => [
          row.userRef,
          row.createdAt,
          row.lastSeenAt,
          row.banned,
          row.proUntil ?? ""
        ].map(safeCsv).join(",")
      )
    ].join("\r\n");
    return {
      filename: `bot-users-${Date.now()}.csv`,
      content,
      description: note
    };
  }
  return {
    filename: `bot-users-${Date.now()}.json`,
    content: JSON.stringify({ generatedAt: (/* @__PURE__ */ new Date()).toISOString(), note, users: safeRows }, null, 2),
    description: note
  };
}

// lib/adminPanel.ts
var HTML = { parse_mode: "HTML" };
var PAGE_SIZE = 8;
var FEEDBACK_PAGE_SIZE = 6;
var BACK = new InlineKeyboard().text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
var ALL_MENU_BUTTONS = new Set(Object.values(BTN));
var USER_FILTERS = [
  { key: "all", label: "\u0647\u0645\u0647" },
  { key: "active", label: "\u{1F7E2} \u0641\u0639\u0627\u0644 \u06F2\u06F4\u0633" },
  { key: "pro", label: "\u{1F48E} \u067E\u0631\u0648" },
  { key: "banned", label: "\u26D4\uFE0F \u0645\u0633\u062F\u0648\u062F" },
  { key: "new", label: "\u{1F195} \u062C\u062F\u06CC\u062F\u062A\u0631\u06CC\u0646" },
  { key: "admins", label: "\u{1F6E1} \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627" }
];
var escapeHtml = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
var escapeLike = (value) => value.replace(/[\\%_]/g, "\\$&");
function fromId(ctx) {
  if (!ctx.from)
    throw new Error("Telegram user is required for admin interaction");
  return ctx.from.id;
}
function formatFaDate(date) {
  return date.toLocaleDateString("fa-IR", { timeZone: "Asia/Tehran" });
}
function formatFaDateTime(date) {
  return date.toLocaleString("fa-IR", { timeZone: "Asia/Tehran" });
}
function relativeTimeFa(date) {
  const diffSec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1e3));
  if (diffSec < 60)
    return "\u0686\u0646\u062F \u0644\u062D\u0638\u0647 \u067E\u06CC\u0634";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60)
    return `${mins} \u062F\u0642\u06CC\u0642\u0647 \u067E\u06CC\u0634`;
  const hours = Math.floor(mins / 60);
  if (hours < 24)
    return `${hours} \u0633\u0627\u0639\u062A \u067E\u06CC\u0634`;
  const days = Math.floor(hours / 24);
  if (days < 30)
    return `${days} \u0631\u0648\u0632 \u067E\u06CC\u0634`;
  const months = Math.floor(days / 30);
  return `${months} \u0645\u0627\u0647 \u067E\u06CC\u0634`;
}
function remainingDaysFa(until) {
  const diffMs = until.getTime() - Date.now();
  if (diffMs <= 0)
    return "\u0645\u0646\u0642\u0636\u06CC\u200C\u0634\u062F\u0647";
  const days = Math.ceil(diffMs / (24 * 60 * 60 * 1e3));
  return `${days} \u0631\u0648\u0632 \u0645\u0627\u0646\u062F\u0647`;
}
async function render(ctx, text2, keyboard) {
  if (!ctx.callbackQuery) {
    await ctx.reply(text2, { ...HTML, reply_markup: keyboard });
    return;
  }
  try {
    await ctx.editMessageText(text2, { ...HTML, reply_markup: keyboard });
  } catch (error) {
    if (error instanceof GrammyError && error.description.includes("message is not modified"))
      return;
    if (error instanceof GrammyError) {
      await ctx.reply(text2, { ...HTML, reply_markup: keyboard });
      return;
    }
    throw error;
  }
}
async function permitted(ctx, permission) {
  if (await hasAdminPermission(fromId(ctx), permission))
    return true;
  await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u06CC\u0646 \u0628\u062E\u0634 \u0628\u0631\u0627\u06CC \u0634\u0645\u0627 \u0641\u0639\u0627\u0644 \u0646\u06CC\u0633\u062A.", show_alert: true }).catch(() => {
  });
  return false;
}
async function clearTransientAdminStates(userId) {
  await Promise.all([clearAdminInput(userId), takePendingSticker(userId)]).catch(() => {
  });
}
async function promptInput(ctx, prompt, state, cancelBack = "menu:settings") {
  await takePendingSticker(fromId(ctx)).catch(() => {
  });
  await setAdminInput(fromId(ctx), { ...state, back: cancelBack });
  const kb = new InlineKeyboard().text("\u274C \u0627\u0646\u0635\u0631\u0627\u0641", `admin:input:cancel:${cancelBack}`);
  await ctx.reply(prompt, { ...HTML, reply_markup: kb });
}
var usersStateKey = (adminId) => `admin_search:${adminId}`;
async function getUsersBrowseState(adminId) {
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq4(cache.key, usersStateKey(adminId)));
  const raw = row?.data;
  const search = typeof raw?.search === "string" ? raw.search : typeof raw?.value === "string" ? raw.value : "";
  const filter = USER_FILTERS.some((f) => f.key === raw?.filter) ? raw.filter : "all";
  const page = Number.isInteger(raw?.page) && (raw?.page ?? 0) >= 0 ? raw.page : 0;
  return { search, filter, page };
}
async function setUsersBrowseState(adminId, patch) {
  const current = await getUsersBrowseState(adminId);
  const data = { ...current, ...patch };
  await getDb().insert(cache).values({ key: usersStateKey(adminId), data }).onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: /* @__PURE__ */ new Date() } });
  return data;
}
async function getUserNamesMap(ids) {
  const unique = [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!unique.length)
    return /* @__PURE__ */ new Map();
  const rows = await getDb().select({
    id: users.telegramId,
    username: users.username,
    firstName: users.firstName
  }).from(users).where(inArray(users.telegramId, unique));
  const map = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const label2 = r.username ? `@${r.username}` : r.firstName ? r.firstName : String(r.id);
    map.set(r.id, label2);
  }
  return map;
}
function settingsKeyboard(allowed, owner, badges) {
  const kb = new InlineKeyboard();
  if (allowed.has("users_view")) {
    kb.text("\u{1F50E} \u062C\u0633\u062A\u062C\u0648\u06CC \u0633\u0631\u06CC\u0639 \u06A9\u0627\u0631\u0628\u0631", "admin:users:search").text("\u{1F465} \u06A9\u0627\u0631\u0628\u0631\u0627\u0646", "admin:users").row();
  }
  const fbLabel = badges.pendingFeedback > 0 ? `\u{1F4EE} \u0628\u0627\u0632\u062E\u0648\u0631\u062F\u0647\u0627 (${badges.pendingFeedback})` : "\u{1F4EE} \u0628\u0627\u0632\u062E\u0648\u0631\u062F\u0647\u0627";
  if (allowed.has("dashboard"))
    kb.text("\u{1F4CA} \u062F\u0627\u0634\u0628\u0648\u0631\u062F \u0648 \u0622\u0645\u0627\u0631", "admin:dashboard");
  if (allowed.has("feedback_manage"))
    kb.text(fbLabel, "admin:feedback");
  if (allowed.has("dashboard") || allowed.has("feedback_manage"))
    kb.row();
  const featLabel = badges.disabledFeatures > 0 ? `\u{1F39B} \u0642\u0627\u0628\u0644\u06CC\u062A\u200C\u0647\u0627 (${badges.disabledFeatures} \u0645\u062A\u0648\u0642\u0641)` : "\u{1F39B} \u0642\u0627\u0628\u0644\u06CC\u062A\u200C\u0647\u0627";
  const maintLabel = badges.maintenance ? "\u{1F6E0} \u062A\u0639\u0645\u06CC\u0631\u0627\u062A: \u{1F534} \u0641\u0639\u0627\u0644" : "\u{1F6E0} \u062A\u0639\u0645\u06CC\u0631\u0627\u062A: \u062E\u0627\u0645\u0648\u0634";
  if (allowed.has("features_manage"))
    kb.text(featLabel, "admin:features");
  if (allowed.has("maintenance_manage"))
    kb.text(maintLabel, "admin:maintenance");
  if (allowed.has("features_manage") || allowed.has("maintenance_manage"))
    kb.row();
  if (allowed.has("sticker_manage"))
    kb.text("\u{1F39E} \u0627\u0633\u062A\u06CC\u06A9\u0631 \u067E\u0631\u062F\u0627\u0632\u0634", "admin:sticker");
  if (allowed.has("help_manage"))
    kb.text("\u{1F524} \u0645\u062A\u0646 \u062F\u06A9\u0645\u0647\u200C\u0647\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631\u0627\u0646", "admin:intro");
  if (allowed.has("help_manage") || allowed.has("sticker_manage"))
    kb.row();
  if (allowed.has("rate_limit_manage"))
    kb.text("\u23F1 \u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0646\u0631\u062E", "admin:rate");
  if (allowed.has("health_view"))
    kb.text("\u{1FA7A} \u0633\u0644\u0627\u0645\u062A \u0633\u0631\u0648\u06CC\u0633\u200C\u0647\u0627", "admin:health");
  if (allowed.has("rate_limit_manage") || allowed.has("health_view"))
    kb.row();
  const errLabel = badges.openErrors > 0 ? `\u{1F6A8} \u062E\u0637\u0627\u0647\u0627 (${badges.openErrors})` : "\u{1F6A8} \u062E\u0637\u0627\u0647\u0627\u06CC \u0645\u0647\u0645";
  if (allowed.has("errors_view"))
    kb.text(errLabel, "admin:errors");
  if (allowed.has("audit_view"))
    kb.text("\u{1F9FE} \u06AF\u0632\u0627\u0631\u0634 \u0627\u0642\u062F\u0627\u0645\u0627\u062A", "admin:audit");
  if (allowed.has("errors_view") || allowed.has("audit_view"))
    kb.row();
  if (allowed.has("export_data"))
    kb.text("\u{1F4E4} \u062E\u0631\u0648\u062C\u06CC \u0648 \u067E\u0634\u062A\u06CC\u0628\u0627\u0646", "admin:export");
  if (owner)
    kb.text("\u{1F6E1} \u0645\u062F\u06CC\u0631\u06CC\u062A \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627", "admin:staff:list");
  if (allowed.has("export_data") || owner)
    kb.row();
  return kb.text("\u{1F504} \u0628\u0631\u0648\u0632\u0631\u0633\u0627\u0646\u06CC \u067E\u0646\u0644", "menu:settings").text("\u{1F3E0} \u0645\u0646\u0648\u06CC \u0627\u0635\u0644\u06CC", "menu:home");
}
async function showSettings(ctx) {
  const id = fromId(ctx);
  await clearTransientAdminStates(id);
  const profile = await getAdminProfile(id);
  if (!profile.isAdmin) {
    await ctx.reply(NOT_ADMIN_HINT(id));
    return;
  }
  const db = getDb();
  const canStats = profile.permissions.has("dashboard") || profile.permissions.has("users_view");
  const canFb = profile.permissions.has("feedback_manage") || profile.permissions.has("dashboard");
  const canErr = profile.permissions.has("errors_view") || profile.permissions.has("dashboard");
  const [maintenance, features, totalUsers, activeUsers, pendingFb, openErrs] = await Promise.all([
    getMaintenanceMode(),
    getAllFeatureStates(),
    canStats ? db.select({ value: count3() }).from(users).then((r) => r[0]?.value ?? 0) : Promise.resolve(null),
    canStats ? db.select({ value: count3() }).from(users).where(gt2(users.lastSeenAt, sql4`now() - interval '24 hours'`)).then((r) => r[0]?.value ?? 0) : Promise.resolve(null),
    canFb ? db.select({ value: count3() }).from(feedback).where(eq4(feedback.status, "pending")).then((r) => r[0]?.value ?? 0) : Promise.resolve(0),
    canErr ? db.select({ value: count3() }).from(operationalErrors).where(isNull2(operationalErrors.resolvedAt)).then((r) => r[0]?.value ?? 0) : Promise.resolve(0)
  ]);
  const pausedFeatures = features.filter((f) => !f.enabled);
  const lines = [
    "\u2699\uFE0F <b>\u067E\u0646\u0644 \u0645\u062F\u06CC\u0631\u06CC\u062A \u0631\u0628\u0627\u062A</b>",
    `\u{1F464} \u0646\u0642\u0634 \u0634\u0645\u0627: <b>${escapeHtml(profile.title)}</b>`,
    `\u{1F4E1} \u0648\u0636\u0639\u06CC\u062A: ${maintenance ? "\u{1F6E0} <b>\u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A \u0641\u0639\u0627\u0644</b> (\u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0639\u0627\u062F\u06CC \u0645\u0633\u062F\u0648\u062F\u0646\u062F)" : "\u{1F7E2} <b>\u0641\u0639\u0627\u0644 \u0648 \u0639\u0627\u062F\u06CC</b>"}`
  ];
  if (pausedFeatures.length > 0) {
    lines.push(`\u23F8 \u0628\u062E\u0634\u200C\u0647\u0627\u06CC \u0645\u062A\u0648\u0642\u0641: ${pausedFeatures.map((f) => f.label).join("\u060C ")}`);
  }
  const quickItems = [];
  if (totalUsers !== null && activeUsers !== null) {
    quickItems.push(`\u{1F465} ${totalUsers} \u06A9\u0627\u0631\u0628\u0631 (${activeUsers} \u0641\u0639\u0627\u0644 \u06F2\u06F4\u0633)`);
  }
  if (canFb && pendingFb > 0)
    quickItems.push(`\u{1F4EE} ${pendingFb} \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u062C\u062F\u06CC\u062F`);
  if (canErr && openErrs > 0)
    quickItems.push(`\u{1F6A8} ${openErrs} \u062E\u0637\u0627\u06CC \u0628\u0627\u0632`);
  if (quickItems.length > 0) {
    lines.push("", quickItems.join(" \xB7 "));
  }
  lines.push("", "\u{1F4A1} <i>\u0628\u0631\u0627\u06CC \u062C\u0633\u062A\u062C\u0648\u06CC \u06A9\u0627\u0631\u0628\u0631\u060C \u0628\u062E\u0634 \xAB\u{1F465} \u06A9\u0627\u0631\u0628\u0631\u0627\u0646\xBB \u0631\u0627 \u0628\u0627\u0632 \u06A9\u0646.</i>");
  const keyboard = settingsKeyboard(profile.permissions, profile.isOwner, {
    maintenance,
    disabledFeatures: pausedFeatures.length,
    pendingFeedback: pendingFb,
    openErrors: openErrs
  });
  await render(ctx, lines.join("\n"), keyboard);
}
async function showDashboard(ctx) {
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
    features
  ] = await Promise.all([
    db.select({ value: count3() }).from(users),
    db.select({ value: count3() }).from(users).where(gt2(users.lastSeenAt, sql4`now() - interval '24 hours'`)),
    db.select({ value: count3() }).from(users).where(gt2(users.lastSeenAt, sql4`now() - interval '7 days'`)),
    db.select({ value: count3() }).from(users).where(gt2(users.createdAt, sql4`now() - interval '24 hours'`)),
    db.select({ value: count3() }).from(users).where(gt2(users.proUntil, sql4`now()`)),
    db.select({ value: count3() }).from(users).where(eq4(users.isBanned, true)),
    db.select({ value: count3() }).from(feedback).where(eq4(feedback.status, "pending")),
    db.select({ value: count3() }).from(operationalErrors).where(isNull2(operationalErrors.resolvedAt)),
    db.select({ value: count3() }).from(voiceJobs).where(and2(eq4(voiceJobs.status, "done"), gt2(voiceJobs.createdAt, sql4`now() - interval '24 hours'`))),
    db.select({ value: count3() }).from(voiceJobs).where(and2(eq4(voiceJobs.status, "failed"), gt2(voiceJobs.createdAt, sql4`now() - interval '24 hours'`))),
    getMaintenanceMode(),
    getAllFeatureStates()
  ]);
  const paused = features.filter((f) => !f.enabled);
  const kb = new InlineKeyboard();
  if (feedbackPending.value > 0 && profile.permissions.has("feedback_manage")) {
    kb.text(`\u{1F4EE} \u0628\u0627\u0632\u062E\u0648\u0631\u062F\u0647\u0627\u06CC \u0645\u0646\u062A\u0638\u0631 (${feedbackPending.value})`, "admin:feedback");
  }
  if (openErrors.value > 0 && profile.permissions.has("errors_view")) {
    kb.text(`\u{1F6A8} \u062E\u0637\u0627\u0647\u0627\u06CC \u0628\u0627\u0632 (${openErrors.value})`, "admin:errors");
  }
  if (feedbackPending.value > 0 && profile.permissions.has("feedback_manage") || openErrors.value > 0 && profile.permissions.has("errors_view")) {
    kb.row();
  }
  if (profile.permissions.has("users_view")) {
    kb.text("\u{1F7E2} \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0641\u0639\u0627\u0644 \u06F2\u06F4\u0633", "admin:users:f:active").text("\u{1F48E} \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u067E\u0631\u0648", "admin:users:f:pro").row();
  }
  kb.text("\u{1F504} \u0628\u0631\u0648\u0632\u0631\u0633\u0627\u0646\u06CC", "admin:dashboard").text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A", "menu:settings");
  await render(
    ctx,
    [
      "\u{1F4CA} <b>\u062F\u0627\u0634\u0628\u0648\u0631\u062F \u0645\u062F\u06CC\u0631\u06CC\u062A</b>",
      "",
      "<b>\u{1F465} \u06A9\u0627\u0631\u0628\u0631\u0627\u0646</b>",
      `\u25AB\uFE0F \u06A9\u0644 \u06A9\u0627\u0631\u0628\u0631\u0627\u0646: <b>${total.value}</b> (\u0639\u0636\u0648\u06CC\u062A \u06F2\u06F4\u0633 \u0627\u062E\u06CC\u0631: +${joined24h.value})`,
      `\u25AB\uFE0F \u0641\u0639\u0627\u0644 \u06F2\u06F4 \u0633\u0627\u0639\u062A: <b>${active24h.value}</b> \xB7 \u0641\u0639\u0627\u0644 \u06F7 \u0631\u0648\u0632: <b>${active7d.value}</b>`,
      `\u25AB\uFE0F \u0627\u0634\u062A\u0631\u0627\u06A9 Pro \u0641\u0639\u0627\u0644: <b>${proActive.value}</b>`,
      `\u25AB\uFE0F \u0645\u0633\u062F\u0648\u062F \u0641\u0639\u0644\u06CC: <b>${banned.value}</b>`,
      "",
      "<b>\u2699\uFE0F \u0639\u0645\u0644\u06A9\u0631\u062F \u06F2\u06F4 \u0633\u0627\u0639\u062A \u0627\u062E\u06CC\u0631</b>",
      `\u25AB\uFE0F \u062A\u0628\u062F\u06CC\u0644 \u0648\u06CC\u0633 \u0645\u0648\u0641\u0642: <b>${doneJobs.value}</b> \xB7 \u0646\u0627\u0645\u0648\u0641\u0642: <b>${failedJobs.value}</b>`,
      `\u25AB\uFE0F \u0628\u0627\u0632\u062E\u0648\u0631\u062F\u0647\u0627\u06CC \u0645\u0646\u062A\u0638\u0631 \u0628\u0631\u0631\u0633\u06CC: <b>${feedbackPending.value}</b>`,
      `\u25AB\uFE0F \u062E\u0637\u0627\u0647\u0627\u06CC \u0639\u0645\u0644\u06CC\u0627\u062A\u06CC \u0628\u0627\u0632: <b>${openErrors.value}</b>`,
      "",
      "<b>\u{1F4E1} \u0648\u0636\u0639\u06CC\u062A \u0633\u0631\u0648\u06CC\u0633</b>",
      `\u25AB\uFE0F \u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A: ${maintenance ? "\u{1F534} \u0641\u0639\u0627\u0644" : "\u{1F7E2} \u063A\u06CC\u0631\u0641\u0639\u0627\u0644"}`,
      `\u25AB\uFE0F \u0642\u0627\u0628\u0644\u06CC\u062A\u200C\u0647\u0627: ${paused.length === 0 ? "\u0647\u0645\u0647 \u0641\u0639\u0627\u0644 \u2705" : `\u0645\u062A\u0648\u0642\u0641: ${paused.map((p) => p.label).join("\u060C ")}`}`
    ].join("\n"),
    kb
  );
}
async function buildUsersWhere(search, filter) {
  const term = cleanUserSearchTerm(search);
  const numericId = /^\d+$/.test(term) ? Number(term) : NaN;
  const conditions = [];
  if (term) {
    conditions.push(
      or(
        ilike(users.username, `%${escapeLike(term)}%`),
        ilike(users.firstName, `%${escapeLike(term)}%`),
        Number.isSafeInteger(numericId) && numericId > 0 ? eq4(users.telegramId, numericId) : void 0
      )
    );
  }
  if (filter === "active") {
    conditions.push(gt2(users.lastSeenAt, sql4`now() - interval '24 hours'`));
  } else if (filter === "pro") {
    conditions.push(gt2(users.proUntil, sql4`now()`));
  } else if (filter === "banned") {
    conditions.push(eq4(users.isBanned, true));
  } else if (filter === "admins") {
    const staffRows = await listAdmins();
    const ids = staffRows.map((a) => a.userId);
    const owner = ownerId();
    if (owner)
      ids.push(owner);
    conditions.push(ids.length > 0 ? inArray(users.telegramId, ids) : sql4`false`);
  }
  return conditions.length > 0 ? and2(...conditions) : void 0;
}
async function showUsers(ctx, stateOverride) {
  await expireStaleBans();
  const adminId = fromId(ctx);
  const state = stateOverride ? await setUsersBrowseState(adminId, stateOverride) : await getUsersBrowseState(adminId);
  const db = getDb();
  const where = await buildUsersWhere(state.search, state.filter);
  const [matched] = await db.select({ value: count3() }).from(users).where(where);
  const totalPages = Math.max(1, Math.ceil(matched.value / PAGE_SIZE));
  const currentPage = Math.min(Math.max(0, state.page), totalPages - 1);
  if (currentPage !== state.page) {
    await setUsersBrowseState(adminId, { page: currentPage });
  }
  const orderBy = state.filter === "new" ? desc3(users.createdAt) : desc3(users.lastSeenAt);
  const [rows, staffRows] = await Promise.all([
    db.select({
      id: users.telegramId,
      username: users.username,
      firstName: users.firstName,
      banned: users.isBanned,
      banUntil: users.banUntil,
      proUntil: users.proUntil,
      lastSeen: users.lastSeenAt
    }).from(users).where(where).orderBy(orderBy).limit(PAGE_SIZE).offset(currentPage * PAGE_SIZE),
    listAdmins()
  ]);
  const staffSet = new Set(staffRows.map((s) => s.userId));
  const now = Date.now();
  const keyboard = new InlineKeyboard();
  USER_FILTERS.forEach((f, idx) => {
    const active = state.filter === f.key;
    keyboard.text(active ? `\u2022 ${f.label} \u2022` : f.label, `admin:users:f:${f.key}`);
    if (idx === 3 || idx === USER_FILTERS.length - 1)
      keyboard.row();
  });
  for (const user of rows) {
    const activelyBanned = isUserActivelyBanned(
      { isBanned: user.banned, banUntil: user.banUntil },
      user.id
    );
    const isPro = !!user.proUntil && user.proUntil.getTime() > now;
    const isRecent = now - user.lastSeen.getTime() < 24 * 60 * 60 * 1e3;
    const icon = isOwner(user.id) ? "\u{1F451}" : staffSet.has(user.id) ? "\u{1F6E1}" : activelyBanned ? "\u26D4\uFE0F" : isPro ? "\u{1F48E}" : isRecent ? "\u{1F7E2}" : "\u{1F464}";
    const name = user.username ? `@${user.username}` : user.firstName ? `${user.firstName} (${user.id})` : String(user.id);
    keyboard.text(`${icon} ${name}`.slice(0, 60), `admin:user:${user.id}`).row();
  }
  if (currentPage > 0)
    keyboard.text("\u2B05\uFE0F \u0642\u0628\u0644\u06CC", `admin:users:page:${currentPage - 1}`);
  if (currentPage + 1 < totalPages)
    keyboard.text("\u0628\u0639\u062F\u06CC \u27A1\uFE0F", `admin:users:page:${currentPage + 1}`);
  if (currentPage > 0 || currentPage + 1 < totalPages)
    keyboard.row();
  keyboard.text("\u{1F50E} \u062C\u0633\u062A\u062C\u0648", "admin:users:search");
  if (state.search || state.filter !== "all") {
    keyboard.text("\u{1F9F9} \u067E\u0627\u06A9\u200C\u06A9\u0631\u062F\u0646 \u0641\u06CC\u0644\u062A\u0631/\u062C\u0633\u062A\u062C\u0648", "admin:users:clear");
  }
  keyboard.row().text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
  const filterMeta = USER_FILTERS.find((f) => f.key === state.filter)?.label ?? "\u0647\u0645\u0647";
  const searchLine = state.search ? `
\u{1F50E} \u062C\u0633\u062A\u062C\u0648: <code>${escapeHtml(state.search)}</code>` : "";
  await render(
    ctx,
    [
      `\u{1F465} <b>\u0645\u062F\u06CC\u0631\u06CC\u062A \u06A9\u0627\u0631\u0628\u0631\u0627\u0646</b> \xB7 \u0641\u06CC\u0644\u062A\u0631: <b>${filterMeta}</b>${searchLine}`,
      `${matched.value} \u06A9\u0627\u0631\u0628\u0631 \xB7 \u0635\u0641\u062D\u0647 ${currentPage + 1} \u0627\u0632 ${totalPages}`,
      matched.value === 0 ? "\n<i>\u06A9\u0627\u0631\u0628\u0631\u06CC \u0628\u0627 \u0627\u06CC\u0646 \u0645\u0634\u062E\u0635\u0627\u062A \u067E\u06CC\u062F\u0627 \u0646\u0634\u062F.</i>" : ""
    ].filter(Boolean).join("\n"),
    keyboard
  );
}
async function showUser(ctx, id, backTarget = "admin:users:back") {
  await expireStaleBans();
  const db = getDb();
  const viewerId = fromId(ctx);
  const viewer = await getAdminProfile(viewerId);
  const [[user], [adminRow]] = await Promise.all([
    db.select().from(users).where(eq4(users.telegramId, id)),
    db.select().from(admins).where(eq4(admins.userId, id))
  ]);
  if (!user) {
    await render(
      ctx,
      "\u26A0\uFE0F \u06A9\u0627\u0631\u0628\u0631\u06CC \u0628\u0627 \u0627\u06CC\u0646 \u0634\u0646\u0627\u0633\u0647 \u062F\u0631 \u062F\u06CC\u062A\u0627\u0628\u06CC\u0633 \u0631\u0628\u0627\u062A \u067E\u06CC\u062F\u0627 \u0646\u0634\u062F (\u0627\u062D\u062A\u0645\u0627\u0644\u0627\u064B \u0647\u0646\u0648\u0632 \u0631\u0628\u0627\u062A \u0631\u0627 \u0627\u0633\u062A\u0627\u0631\u062A \u0646\u0632\u062F\u0647 \u0627\u0633\u062A).",
      new InlineKeyboard().text("\u2B05\uFE0F \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u06A9\u0627\u0631\u0628\u0631\u0627\u0646", "admin:users:back").row().text("\u2699\uFE0F \u067E\u0646\u0644", "menu:settings")
    );
    return;
  }
  const quota = await getUserQuotaSummary(id, user.proUntil);
  const activelyBanned = isUserActivelyBanned(user, id);
  const targetIsOwner = isOwner(id);
  const targetIsAdmin = targetIsOwner || !!adminRow;
  const keyboard = new InlineKeyboard();
  if (viewer.permissions.has("users_manage")) {
    keyboard.text("\u{1F48E} +\u06F7 \u0631\u0648\u0632", `admin:user:pro:${id}:7`).text("\u{1F48E} +\u06F3\u06F0 \u0631\u0648\u0632", `admin:user:pro:${id}:30`).text("\u{1F48E} +\u06F9\u06F0 \u0631\u0648\u0632", `admin:user:pro:${id}:90`);
    if (quota.isPro) {
      keyboard.row().text("\u274C \u0644\u063A\u0648 \u0627\u0634\u062A\u0631\u0627\u06A9 Pro", `admin:user:pro:${id}:0`);
    }
    keyboard.row();
    keyboard.text("\u{1F504} \u0631\u06CC\u0633\u062A \u0633\u0647\u0645\u06CC\u0647 \u0627\u0645\u0631\u0648\u0632", `admin:user:qreset:${id}`).text("\u2709\uFE0F \u067E\u06CC\u0627\u0645 \u0628\u0647 \u06A9\u0627\u0631\u0628\u0631", `admin:user:msg:${id}`).row();
    if (!targetIsAdmin && id !== viewerId) {
      if (activelyBanned) {
        keyboard.text("\u2705 \u0631\u0641\u0639 \u0645\u0633\u062F\u0648\u062F\u06CC \u0641\u0648\u0631\u06CC", `admin:user:unban:${id}`).row();
      } else {
        keyboard.text("\u26D4\uFE0F \u06F1 \u0633\u0627\u0639\u062A", `admin:user:ban:${id}:1`).text("\u26D4\uFE0F \u06F2\u06F4 \u0633\u0627\u0639\u062A", `admin:user:ban:${id}:24`).text("\u26D4\uFE0F \u06F7 \u0631\u0648\u0632", `admin:user:ban:${id}:168`).row().text("\u26D4\uFE0F \u0645\u0633\u062F\u0648\u062F\u06CC \u062F\u0627\u0626\u0645\u06CC\u2026", `admin:user:ban_ask:${id}`).row();
      }
    }
  }
  if (viewer.isOwner && !targetIsOwner) {
    if (adminRow) {
      keyboard.text(`\u{1F6E1} \u062A\u0646\u0638\u06CC\u0645\u0627\u062A \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u062F\u0645\u06CC\u0646 (${adminRow.title ?? "\u0627\u062F\u0645\u06CC\u0646"})`, `admin:staff:open:${id}`).row();
    } else {
      keyboard.text("\u2795 \u0627\u0631\u062A\u0642\u0627 \u0628\u0647 \u0627\u062F\u0645\u06CC\u0646", `admin:staff:add:${id}`).row();
    }
  }
  keyboard.text("\u{1F504} \u0628\u0631\u0648\u0632\u0631\u0633\u0627\u0646\u06CC", `admin:user:${id}`).text("\u2B05\uFE0F \u0628\u0627\u0632\u06AF\u0634\u062A", backTarget).row().text("\u2699\uFE0F \u067E\u0646\u0644 \u0645\u062F\u06CC\u0631\u06CC\u062A", "menu:settings");
  const roleText = targetIsOwner ? "\u{1F451} \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC" : adminRow ? `\u{1F6E1} \u0627\u062F\u0645\u06CC\u0646 (${escapeHtml(adminRow.title ?? "\u0627\u062F\u0645\u06CC\u0646")})` : "\u{1F464} \u06A9\u0627\u0631\u0628\u0631 \u0639\u0627\u062F\u06CC";
  const proText = quota.isPro && user.proUntil ? `\u{1F48E} \u0641\u0639\u0627\u0644 \u062A\u0627 ${formatFaDate(user.proUntil)} (${remainingDaysFa(user.proUntil)})` : "\u0646\u062F\u0627\u0631\u062F";
  const banWhen = user.banUntil ? `\u062A\u0627 ${formatFaDateTime(user.banUntil)}` : "\u062F\u0627\u0626\u0645\u06CC";
  const banReasonText = quota.activeBanReason ? ` \xB7 \u062F\u0644\u06CC\u0644: ${escapeHtml(quota.activeBanReason)}` : "";
  const statusText = activelyBanned ? `\u26D4\uFE0F \u0645\u0633\u062F\u0648\u062F (${banWhen}${banReasonText})` : "\u2705 \u0641\u0639\u0627\u0644";
  await render(
    ctx,
    [
      `\u{1F464} <b>\u067E\u0631\u0648\u0641\u0627\u06CC\u0644 \u06A9\u0627\u0631\u0628\u0631</b> ${user.username ? `@${escapeHtml(user.username)}` : ""}`,
      `\u25AB\uFE0F \u0634\u0646\u0627\u0633\u0647: <code>${user.telegramId}</code>`,
      `\u25AB\uFE0F \u0646\u0627\u0645: ${escapeHtml(user.firstName ?? "\u2014")} \xB7 \u0632\u0628\u0627\u0646: ${escapeHtml(user.language ?? "\u2014")}`,
      `\u25AB\uFE0F \u0646\u0642\u0634: ${roleText}`,
      `\u25AB\uFE0F \u0648\u0636\u0639\u06CC\u062A: ${statusText}${quota.totalBans > 0 ? ` (\u0633\u0627\u0628\u0642\u0647 \u0645\u0633\u062F\u0648\u062F\u06CC: ${quota.totalBans})` : ""}`,
      "",
      `\u{1F48E} <b>\u0627\u0634\u062A\u0631\u0627\u06A9 Pro:</b> ${proText}`,
      `\u{1F4CA} <b>\u0645\u0635\u0631\u0641 \u0627\u0645\u0631\u0648\u0632:</b> \u062A\u0648\u06A9\u0646 \u0648\u06CC\u0633 ${quota.tokensUsed}/${quota.tokensLimit} \xB7 \u0627\u0631\u0632 ${quota.coinUsed}/${quota.coinLimit}`,
      `\u{1F399} <b>\u0648\u06CC\u0633 \u06F2\u06F4\u0633 \u0627\u062E\u06CC\u0631:</b> ${quota.voiceJobs24h} \u0645\u0648\u0631\u062F`,
      "",
      `\u{1F4C5} \u0639\u0636\u0648\u06CC\u062A: ${formatFaDate(user.createdAt)}`,
      `\u{1F552} \u0622\u062E\u0631\u06CC\u0646 \u0641\u0639\u0627\u0644\u06CC\u062A: ${relativeTimeFa(user.lastSeenAt)} (${formatFaDateTime(user.lastSeenAt)})`
    ].join("\n"),
    keyboard
  );
}
async function showStaffList(ctx) {
  const list = await listAdmins();
  const names = await getUserNamesMap(list.map((a) => a.userId));
  const keyboard = new InlineKeyboard().text("\u2795 \u0627\u0641\u0632\u0648\u062F\u0646 \u0627\u062F\u0645\u06CC\u0646 \u062C\u062F\u06CC\u062F", "admin:staff:new").row();
  for (const admin of list) {
    const userLabel = names.get(admin.userId) ?? String(admin.userId);
    keyboard.text(
      `\u{1F6E1} ${admin.title ?? "\u0627\u062F\u0645\u06CC\u0646"} \xB7 ${userLabel} (${admin.permissions.length})`.slice(0, 60),
      `admin:staff:open:${admin.userId}`
    ).row();
  }
  keyboard.text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
  await render(
    ctx,
    [
      "\u{1F6E1} <b>\u0645\u062F\u06CC\u0631\u06CC\u062A \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627</b>",
      `\u{1F451} \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC: <code>${ownerId() ?? "\u062A\u0646\u0638\u06CC\u0645 \u0646\u0634\u062F\u0647"}</code>`,
      `\u{1F465} \u062A\u0639\u062F\u0627\u062F \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627\u06CC \u0641\u0631\u0639\u06CC: <b>${list.length}</b>`,
      "",
      list.length ? "\u0628\u0631\u0627\u06CC \u062A\u063A\u06CC\u06CC\u0631 \u0645\u062C\u0648\u0632\u0647\u0627\u060C \u0642\u0627\u0644\u0628 \u0646\u0642\u0634 \u06CC\u0627 \u0644\u0642\u0628 \u0631\u0648\u06CC \u0646\u0627\u0645 \u0647\u0631 \u0627\u062F\u0645\u06CC\u0646 \u0628\u0632\u0646:" : "\u0647\u0646\u0648\u0632 \u0627\u062F\u0645\u06CC\u0646 \u0641\u0631\u0639\u06CC \u0627\u0636\u0627\u0641\u0647 \u0646\u0634\u062F\u0647 \u0627\u0633\u062A. \u0628\u0627 \u062F\u06A9\u0645\u0647\u0654 \xAB\u2795 \u0627\u0641\u0632\u0648\u062F\u0646 \u0627\u062F\u0645\u06CC\u0646 \u062C\u062F\u06CC\u062F\xBB \u0628\u0647 \u0633\u0627\u062F\u06AF\u06CC \u0627\u0636\u0627\u0641\u0647 \u06A9\u0646."
    ].join("\n"),
    keyboard
  );
}
async function showStaff(ctx, userId) {
  const [admin] = await getDb().select().from(admins).where(eq4(admins.userId, userId));
  if (!admin)
    return void await render(ctx, "\u26A0\uFE0F \u0627\u06CC\u0646 \u06A9\u0627\u0631\u0628\u0631 \u062F\u0631 \u0641\u0647\u0631\u0633\u062A \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627 \u0646\u06CC\u0633\u062A.", BACK);
  const names = await getUserNamesMap([userId]);
  const userLabel = names.get(userId) ?? "\u0646\u0627\u0645\u0634\u062E\u0635";
  const keyboard = new InlineKeyboard();
  keyboard.text("\u{1F4EE} \u067E\u0634\u062A\u06CC\u0628\u0627\u0646", `admin:staff:setup:${userId}:support`).text("\u{1F6E1} \u0646\u0627\u0638\u0631", `admin:staff:setup:${userId}:moderator`).text("\u2699\uFE0F \u0645\u062F\u06CC\u0631 \u0641\u0646\u06CC", `admin:staff:setup:${userId}:operator`).row().text("\u{1F31F} \u0647\u0645\u0647 \u0645\u062C\u0648\u0632\u0647\u0627", `admin:staff:setup:${userId}:full`).text("\u25AB\uFE0F \u0628\u062F\u0648\u0646 \u0645\u062C\u0648\u0632", `admin:staff:setup:${userId}:custom`).row();
  for (const permission of ADMIN_PERMISSIONS) {
    const enabled = admin.permissions.includes(permission.key);
    keyboard.text(`${enabled ? "\u2705" : "\u25AB\uFE0F"} ${permission.label}`, `admin:staff:toggle:${userId}:${permission.key}`).row();
  }
  keyboard.text("\u270F\uFE0F \u062A\u063A\u06CC\u06CC\u0631 \u0644\u0642\u0628", `admin:staff:title:${userId}`).text("\u{1F464} \u067E\u0631\u0648\u0641\u0627\u06CC\u0644 \u06A9\u0627\u0631\u0628\u0631", `admin:user:${userId}`).row().text("\u{1F5D1} \u062D\u0630\u0641 \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u062F\u0645\u06CC\u0646\u2026", `admin:staff:rm_ask:${userId}`).row().text("\u2B05\uFE0F \u0641\u0647\u0631\u0633\u062A \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627", "admin:staff:list").text("\u2699\uFE0F \u067E\u0646\u0644", "menu:settings");
  await render(
    ctx,
    [
      "\u{1F6E1} <b>\u062A\u0646\u0638\u06CC\u0645\u0627\u062A \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u062F\u0645\u06CC\u0646</b>",
      `\u25AB\uFE0F \u06A9\u0627\u0631\u0628\u0631: ${escapeHtml(userLabel)} (<code>${userId}</code>)`,
      `\u25AB\uFE0F \u0644\u0642\u0628 \u0641\u0639\u0644\u06CC: <b>${escapeHtml(admin.title ?? "\u0627\u062F\u0645\u06CC\u0646")}</b>`,
      `\u25AB\uFE0F \u0645\u062C\u0648\u0632\u0647\u0627\u06CC \u0641\u0639\u0627\u0644: <b>${admin.permissions.length}</b> \u0627\u0632 ${ADMIN_PERMISSIONS.length}`,
      "",
      "\u0645\u06CC\u200C\u062A\u0648\u0627\u0646\u06CC \u0628\u0627 \u06CC\u06A9 \u062F\u06A9\u0645\u0647 \u0642\u0627\u0644\u0628 \u0622\u0645\u0627\u062F\u0647 \u0627\u0639\u0645\u0627\u0644 \u06A9\u0646\u06CC \u06CC\u0627 \u0645\u062C\u0648\u0632\u0647\u0627 \u0631\u0627 \u062A\u06A9\u200C\u0628\u0647\u200C\u062A\u06A9 \u062A\u063A\u06CC\u06CC\u0631 \u062F\u0647\u06CC:"
    ].join("\n"),
    keyboard
  );
}
function addAdminWizardKeyboard(userId) {
  return new InlineKeyboard().text("\u{1F4EE} \u067E\u0634\u062A\u06CC\u0628\u0627\u0646", `admin:staff:setup:${userId}:support`).text("\u{1F6E1} \u0646\u0627\u0638\u0631", `admin:staff:setup:${userId}:moderator`).row().text("\u2699\uFE0F \u0645\u062F\u06CC\u0631 \u0641\u0646\u06CC", `admin:staff:setup:${userId}:operator`).text("\u{1F31F} \u062F\u0633\u062A\u0631\u0633\u06CC \u06A9\u0627\u0645\u0644", `admin:staff:setup:${userId}:full`).row().text("\u{1F39B} \u0627\u0646\u062A\u062E\u0627\u0628 \u062F\u0633\u062A\u06CC", `admin:staff:setup:${userId}:custom`).row().text("\u274C \u0627\u0646\u0635\u0631\u0627\u0641", "admin:staff:list");
}
async function beginAddAdmin(ctx, userId) {
  if (!Number.isSafeInteger(userId) || userId <= 0 || isOwner(userId)) {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: "\u0634\u0646\u0627\u0633\u0647\u0654 \u06A9\u0627\u0631\u0628\u0631 \u0645\u0639\u062A\u0628\u0631 \u0646\u06CC\u0633\u062A.", show_alert: true }).catch(() => {
      });
    } else {
      await ctx.reply("\u26A0\uFE0F \u0634\u0646\u0627\u0633\u0647\u0654 \u06A9\u0627\u0631\u0628\u0631 \u0645\u0639\u062A\u0628\u0631 \u0646\u06CC\u0633\u062A \u06CC\u0627 \u0645\u062A\u0639\u0644\u0642 \u0628\u0647 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC \u0627\u0633\u062A.");
    }
    return;
  }
  const [existing] = await getDb().select({ userId: admins.userId }).from(admins).where(eq4(admins.userId, userId));
  if (existing) {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: "\u0627\u06CC\u0646 \u06A9\u0627\u0631\u0628\u0631 \u0627\u0632 \u0642\u0628\u0644 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0633\u062A." }).catch(() => {
      });
    }
    await showStaff(ctx, userId);
    return;
  }
  if (ctx.callbackQuery)
    await ctx.answerCallbackQuery().catch(() => {
    });
  const names = await getUserNamesMap([userId]);
  const nameInfo = names.get(userId);
  await render(
    ctx,
    [
      "\u2795 <b>\u0627\u0641\u0632\u0648\u062F\u0646 \u0627\u062F\u0645\u06CC\u0646 \u062C\u062F\u06CC\u062F</b>",
      `\u06A9\u0627\u0631\u0628\u0631: ${nameInfo ? `${escapeHtml(nameInfo)} \xB7 ` : ""}<code>${userId}</code>`,
      "",
      "\u06CC\u06A9 \u0642\u0627\u0644\u0628 \u0646\u0642\u0634 \u0627\u0646\u062A\u062E\u0627\u0628 \u06A9\u0646 (\u0628\u0639\u062F\u0627\u064B \u0647\u0645 \u0645\u06CC\u200C\u062A\u0648\u0627\u0646\u06CC \u0647\u0631 \u0645\u062C\u0648\u0632 \u0648 \u0644\u0642\u0628 \u0631\u0627 \u062C\u062F\u0627\u06AF\u0627\u0646\u0647 \u0648\u06CC\u0631\u0627\u06CC\u0634 \u06A9\u0646\u06CC):"
    ].join("\n"),
    addAdminWizardKeyboard(userId)
  );
}
async function showFeedback(ctx, statusFilter = "pending", page = 0) {
  const db = getDb();
  const [[pendingCount], [resolvedCount]] = await Promise.all([
    db.select({ value: count3() }).from(feedback).where(eq4(feedback.status, "pending")),
    db.select({ value: count3() }).from(feedback).where(eq4(feedback.status, "resolved"))
  ]);
  const total = statusFilter === "pending" ? pendingCount.value : resolvedCount.value;
  const totalPages = Math.max(1, Math.ceil(total / FEEDBACK_PAGE_SIZE));
  const currentPage = Math.min(Math.max(0, page), totalPages - 1);
  const rows = await db.select().from(feedback).where(eq4(feedback.status, statusFilter)).orderBy(statusFilter === "pending" ? feedback.id : desc3(feedback.id)).limit(FEEDBACK_PAGE_SIZE).offset(currentPage * FEEDBACK_PAGE_SIZE);
  const names = await getUserNamesMap(rows.map((r) => r.userId));
  const keyboard = new InlineKeyboard().text(
    `${statusFilter === "pending" ? "\u2022 " : ""}\u23F3 \u062F\u0631 \u0627\u0646\u062A\u0638\u0627\u0631 (${pendingCount.value})`,
    "admin:fb:list:pending:0"
  ).text(
    `${statusFilter === "resolved" ? "\u2022 " : ""}\u2705 \u0628\u0631\u0631\u0633\u06CC\u200C\u0634\u062F\u0647 (${resolvedCount.value})`,
    "admin:fb:list:resolved:0"
  ).row();
  for (const item of rows) {
    const who = names.get(item.userId) ?? String(item.userId);
    const snippet = item.message.replace(/\s+/g, " ").slice(0, 24);
    keyboard.text(`\u{1F4EE} #${item.id} \xB7 ${who}: ${snippet}`.slice(0, 60), `admin:feedback:item:${item.id}`).row();
  }
  if (currentPage > 0) {
    keyboard.text("\u2B05\uFE0F \u0642\u0628\u0644\u06CC", `admin:fb:list:${statusFilter}:${currentPage - 1}`);
  }
  if (currentPage + 1 < totalPages) {
    keyboard.text("\u0628\u0639\u062F\u06CC \u27A1\uFE0F", `admin:fb:list:${statusFilter}:${currentPage + 1}`);
  }
  if (currentPage > 0 || currentPage + 1 < totalPages)
    keyboard.row();
  keyboard.text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
  await render(
    ctx,
    [
      "\u{1F4EE} <b>\u0645\u062F\u06CC\u0631\u06CC\u062A \u0628\u0627\u0632\u062E\u0648\u0631\u062F\u0647\u0627</b>",
      `\u0648\u0636\u0639\u06CC\u062A: <b>${statusFilter === "pending" ? "\u062F\u0631 \u0627\u0646\u062A\u0638\u0627\u0631 \u0628\u0631\u0631\u0633\u06CC" : "\u0628\u0631\u0631\u0633\u06CC\u200C\u0634\u062F\u0647"}</b> \xB7 \u0635\u0641\u062D\u0647 ${currentPage + 1} \u0627\u0632 ${totalPages}`,
      total === 0 ? "\n\u2705 \u0645\u0648\u0631\u062F\u06CC \u062F\u0631 \u0627\u06CC\u0646 \u0628\u062E\u0634 \u0648\u062C\u0648\u062F \u0646\u062F\u0627\u0631\u062F." : "\n\u0628\u0631\u0627\u06CC \u0645\u0634\u0627\u0647\u062F\u0647\u0654 \u0645\u062A\u0646 \u06A9\u0627\u0645\u0644 \u0648 \u067E\u0627\u0633\u062E\u200C\u062F\u0627\u062F\u0646 \u0628\u0647 \u06A9\u0627\u0631\u0628\u0631 \u0631\u0648\u06CC \u0645\u0648\u0631\u062F \u062F\u0644\u062E\u0648\u0627\u0647 \u0628\u0632\u0646:"
    ].join("\n"),
    keyboard
  );
}
async function showFeedbackItem(ctx, id) {
  const [item] = await getDb().select().from(feedback).where(eq4(feedback.id, id));
  if (!item)
    return void await render(ctx, "\u26A0\uFE0F \u0627\u06CC\u0646 \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u067E\u06CC\u062F\u0627 \u0646\u0634\u062F.", BACK);
  const viewer = await getAdminProfile(fromId(ctx));
  const names = await getUserNamesMap([item.userId, ...item.handledBy ? [item.handledBy] : []]);
  const senderLabel = names.get(item.userId) ?? String(item.userId);
  const keyboard = new InlineKeyboard().text("\u{1F4AC} \u067E\u0627\u0633\u062E \u0628\u0647 \u06A9\u0627\u0631\u0628\u0631", `admin:fb:reply:${id}`);
  if (item.status === "pending") {
    keyboard.text("\u2705 \u0628\u0633\u062A\u0646 \u0628\u062F\u0648\u0646 \u067E\u0627\u0633\u062E", `admin:feedback:close:${id}`);
  } else {
    keyboard.text("\u21A9\uFE0F \u0628\u0627\u0632\u06AF\u0634\u0627\u06CC\u06CC", `admin:fb:reopen:${id}`);
  }
  keyboard.row();
  if (viewer.permissions.has("users_view")) {
    keyboard.text("\u{1F464} \u0645\u0634\u0627\u0647\u062F\u0647 \u067E\u0631\u0648\u0641\u0627\u06CC\u0644 \u06A9\u0627\u0631\u0628\u0631", `admin:fb:user:${item.userId}:${id}`).row();
  }
  const returnList = item.status === "pending" ? "admin:fb:list:pending:0" : "admin:fb:list:resolved:0";
  keyboard.text("\u2B05\uFE0F \u0641\u0647\u0631\u0633\u062A \u0628\u0627\u0632\u062E\u0648\u0631\u062F\u0647\u0627", returnList).text("\u2699\uFE0F \u067E\u0646\u0644", "menu:settings");
  const statusLine = item.status === "pending" ? "\u23F3 \u062F\u0631 \u0627\u0646\u062A\u0638\u0627\u0631 \u0628\u0631\u0631\u0633\u06CC" : `\u2705 \u0628\u0631\u0631\u0633\u06CC\u200C\u0634\u062F\u0647${item.handledBy ? ` \u062A\u0648\u0633\u0637 ${escapeHtml(names.get(item.handledBy) ?? String(item.handledBy))}` : ""}`;
  await render(
    ctx,
    [
      `\u{1F4EE} <b>\u0628\u0627\u0632\u062E\u0648\u0631\u062F #${id}</b>`,
      `\u25AB\uFE0F \u0641\u0631\u0633\u062A\u0646\u062F\u0647: ${escapeHtml(senderLabel)} (<code>${item.userId}</code>)`,
      `\u25AB\uFE0F \u0648\u0636\u0639\u06CC\u062A: ${statusLine}`,
      `\u25AB\uFE0F \u0632\u0645\u0627\u0646 \u062B\u0628\u062A: ${formatFaDateTime(item.createdAt)}`,
      "",
      `${escapeHtml(item.message).slice(0, 2800)}`
    ].join("\n"),
    keyboard
  );
}
async function showMaintenance(ctx) {
  const enabled = await getMaintenanceMode();
  await render(
    ctx,
    [
      "\u{1F6E0} <b>\u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A \u0631\u0628\u0627\u062A</b>",
      `\u0648\u0636\u0639\u06CC\u062A \u0641\u0639\u0644\u06CC: ${enabled ? "\u{1F534} <b>\u0641\u0639\u0627\u0644 (\u0631\u0628\u0627\u062A \u0628\u0631\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0639\u0627\u062F\u06CC \u0642\u0641\u0644 \u0627\u0633\u062A)</b>" : "\u{1F7E2} <b>\u063A\u06CC\u0631\u0641\u0639\u0627\u0644 (\u0631\u0628\u0627\u062A \u0628\u0631\u0627\u06CC \u0647\u0645\u0647 \u0628\u0627\u0632 \u0627\u0633\u062A)</b>"}`,
      "",
      "\u062F\u0631 \u0632\u0645\u0627\u0646 \u0641\u0639\u0627\u0644\u200C\u0628\u0648\u062F\u0646 \u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A\u060C \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0639\u0627\u062F\u06CC \u067E\u06CC\u0627\u0645 \xAB\u062F\u0631 \u062D\u0627\u0644 \u062A\u0639\u0645\u06CC\u0631\xBB \u062F\u0631\u06CC\u0627\u0641\u062A \u0645\u06CC\u200C\u06A9\u0646\u0646\u062F \u0627\u0645\u0627 \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627 \u0628\u062F\u0648\u0646 \u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0628\u0647 \u0647\u0645\u0647\u0654 \u0628\u062E\u0634\u200C\u0647\u0627 \u062F\u0633\u062A\u0631\u0633\u06CC \u062F\u0627\u0631\u0646\u062F."
    ].join("\n"),
    new InlineKeyboard().text(
      enabled ? "\u{1F7E2} \u062E\u0627\u0645\u0648\u0634\u200C\u06A9\u0631\u062F\u0646 \u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A" : "\u{1F534} \u0631\u0648\u0634\u0646\u200C\u06A9\u0631\u062F\u0646 \u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A",
      "admin:maintenance:toggle"
    ).row().text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings")
  );
}
async function showFeatures(ctx) {
  const states = await getAllFeatureStates();
  const keyboard = new InlineKeyboard();
  for (const item of states) {
    keyboard.text(
      `${item.enabled ? "\u{1F7E2} \u0641\u0639\u0627\u0644" : "\u23F8 \u0645\u062A\u0648\u0642\u0641"} \xB7 ${item.emoji} ${item.label}`,
      `admin:feature:${item.key}`
    ).row();
  }
  if (states.some((s) => !s.enabled)) {
    keyboard.text("\u2705 \u0641\u0639\u0627\u0644\u200C\u0633\u0627\u0632\u06CC \u0647\u0645\u0647\u0654 \u0642\u0627\u0628\u0644\u06CC\u062A\u200C\u0647\u0627", "admin:features:enable_all").row();
  }
  keyboard.text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
  await render(
    ctx,
    [
      "\u{1F39B} <b>\u0645\u062F\u06CC\u0631\u06CC\u062A \u0642\u0627\u0628\u0644\u06CC\u062A\u200C\u0647\u0627\u06CC \u0631\u0628\u0627\u062A</b>",
      "\u0628\u0627 \u0632\u062F\u0646 \u0631\u0648\u06CC \u0647\u0631 \u0642\u0627\u0628\u0644\u06CC\u062A\u060C \u0648\u0636\u0639\u06CC\u062A \u0622\u0646 \u0628\u0631\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0639\u0627\u062F\u06CC \u0641\u0648\u0631\u0627\u064B \u062A\u063A\u06CC\u06CC\u0631 \u0645\u06CC\u200C\u06A9\u0646\u062F (\u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627 \u0647\u0645\u0686\u0646\u0627\u0646 \u0628\u0631\u0627\u06CC \u062A\u0633\u062A \u062F\u0633\u062A\u0631\u0633\u06CC \u062F\u0627\u0631\u0646\u062F):"
    ].join("\n"),
    keyboard
  );
}
async function showRateLimit(ctx) {
  const settings = await getAdminRateLimit();
  const redisConfigured = Boolean(
    (process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL) && (process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN)
  );
  const kb = new InlineKeyboard();
  RATE_LIMIT_PRESETS.forEach((p, idx) => {
    const active = p.limit === settings.limit && p.windowSeconds === settings.windowSeconds;
    kb.text(`${active ? "\u2705 " : ""}${p.label}`, `admin:rate:preset:${p.limit}:${p.windowSeconds}`);
    if (idx % 2 === 1)
      kb.row();
  });
  kb.text("\u270F\uFE0F \u0639\u062F\u062F \u062F\u0644\u062E\u0648\u0627\u0647", "admin:rate:set").row().text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
  await render(
    ctx,
    [
      "\u23F1 <b>\u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0646\u0631\u062E \u067E\u06CC\u0627\u0645 ( \u0636\u062F \u0627\u0633\u067E\u0645 )</b>",
      `\u25AB\uFE0F \u0645\u0642\u062F\u0627\u0631 \u0641\u0639\u0644\u06CC: <b>${settings.limit} \u067E\u06CC\u0627\u0645 \u062F\u0631 ${settings.windowSeconds} \u062B\u0627\u0646\u06CC\u0647</b>`,
      `\u25AB\uFE0F \u0648\u0636\u0639\u06CC\u062A Redis: ${redisConfigured ? "\u{1F7E2} \u0645\u062A\u0635\u0644 \u0648 \u0641\u0639\u0627\u0644" : "\u26A0\uFE0F \u062A\u0646\u0638\u06CC\u0645 \u0646\u0634\u062F\u0647 (\u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0627\u0639\u0645\u0627\u0644 \u0646\u0645\u06CC\u200C\u0634\u0648\u062F)"}`,
      "",
      "\u06CC\u06A9\u06CC \u0627\u0632 \u06AF\u0632\u06CC\u0646\u0647\u200C\u0647\u0627\u06CC \u0627\u0633\u062A\u0627\u0646\u062F\u0627\u0631\u062F \u0631\u0627 \u0628\u0627 \u06CC\u06A9 \u06A9\u0644\u06CC\u06A9 \u0627\u0646\u062A\u062E\u0627\u0628 \u06A9\u0646 \u06CC\u0627 \u0645\u0642\u062F\u0627\u0631 \u062F\u0644\u062E\u0648\u0627\u0647 \u0628\u0641\u0631\u0633\u062A:"
    ].join("\n"),
    kb
  );
}
async function showIntroManager(ctx) {
  const intros = await getAllButtonIntros();
  const customCount = [...intros.values()].filter(Boolean).length;
  const kb = new InlineKeyboard();
  const lines = [
    "\u{1F524} <b>\u0645\u062A\u0646 \u067E\u06CC\u0627\u0645 \u062F\u06A9\u0645\u0647\u200C\u0647\u0627\u06CC \u0645\u0646\u0648</b>",
    customCount > 0 ? `\u0648\u0636\u0639\u06CC\u062A: <b>${customCount} \u062F\u06A9\u0645\u0647 \u0645\u062A\u0646 \u0627\u062E\u062A\u0635\u0627\u0635\u06CC \u062F\u0627\u0631\u062F</b>` : "\u0648\u0636\u0639\u06CC\u062A: \u0647\u0645\u0647 \u0631\u0648\u06CC \u0645\u062A\u0646 \u062E\u0648\u062F \u0631\u0628\u0627\u062A",
    "",
    "\u0628\u0631\u0627\u06CC \u0647\u0631 \u062F\u06A9\u0645\u0647 \u06CC\u06A9 \u0645\u062A\u0646 \u0628\u0641\u0631\u0633\u062A\u061B \u0647\u0645\u0627\u0646 \u0645\u062A\u0646 (\u0628\u062F\u0648\u0646 \u0647\u06CC\u0686 \u062A\u063A\u06CC\u06CC\u0631\u06CC) \u0628\u0647\u200C\u062C\u0627\u06CC \u067E\u0627\u0633\u062E \u0631\u0628\u0627\u062A \u0641\u0631\u0633\u062A\u0627\u062F\u0647 \u0645\u06CC\u200C\u0634\u0648\u062F.",
    "\u0628\u0627 \xAB\u{1F501} \u0628\u0631\u06AF\u0634\u062A \u0628\u0647 \u0645\u062A\u0646 \u062E\u0648\u062F \u0631\u0628\u0627\u062A\xBB \u0647\u0631 \u062F\u06A9\u0645\u0647 \u062C\u062F\u0627 \u0628\u0631\u0645\u06CC\u200C\u06AF\u0631\u062F\u062F\u061B \u0628\u0642\u06CC\u0647 \u062F\u0633\u062A\u200C\u0646\u062E\u0648\u0631\u062F\u0647 \u0645\u06CC\u200C\u0645\u0627\u0646\u0646\u062F.",
    "",
    ...BUTTON_INTRO_BUTTONS.map((entry) => {
      const text2 = intros.get(entry.key);
      return text2 ? `\u25AB\uFE0F ${BTN[entry.btn]} \u2014 <b>\u0645\u062A\u0646 \u0634\u0645\u0627 \u2705</b> (${[...text2].length} \u0646\u0648\u06CC\u0633\u0647)` : `\u25AB\uFE0F ${BTN[entry.btn]} \u2014 \u0645\u062A\u0646 \u062E\u0648\u062F \u0631\u0628\u0627\u062A`;
    })
  ];
  BUTTON_INTRO_BUTTONS.forEach((entry) => {
    const hasCustom = Boolean(intros.get(entry.key));
    kb.text(`${hasCustom ? "\u2705" : "\u25AB\uFE0F"} ${BTN[entry.btn]}`, `admin:intro:edit:${entry.key}`).row();
    if (hasCustom) {
      kb.text("\u{1F501} \u0628\u0631\u06AF\u0634\u062A \u0628\u0647 \u0645\u062A\u0646 \u062E\u0648\u062F \u0631\u0628\u0627\u062A", `admin:intro:reset:${entry.key}`).row();
    }
  });
  kb.text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
  await render(ctx, lines.join("\n"), kb);
}
async function showStickerManager(ctx) {
  const current = await getThinkingSticker();
  const kb = new InlineKeyboard().text("\u{1F4E4} \u0627\u0631\u0633\u0627\u0644 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u062C\u062F\u06CC\u062F", "admin:sticker:set");
  if (current) {
    kb.text("\u{1F441} \u0646\u0645\u0627\u06CC\u0634 \u0641\u0639\u0644\u06CC", "admin:sticker:preview").row();
    kb.text("\u{1F5D1} \u0628\u0627\u0632\u0646\u0634\u0627\u0646\u06CC \u0628\u0647 \u{1F50E}", "admin:sticker:reset").row();
  } else {
    kb.row();
  }
  kb.text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
  await render(
    ctx,
    [
      "\u{1F39E} <b>\u0627\u0633\u062A\u06CC\u06A9\u0631 \u067E\u0631\u062F\u0627\u0632\u0634 (\u0641\u06A9\u0631\u06A9\u0631\u062F\u0646 \u0631\u0628\u0627\u062A)</b>",
      `\u0648\u0636\u0639\u06CC\u062A \u0641\u0639\u0644\u06CC: ${current ? "<b>\u0627\u0633\u062A\u06CC\u06A9\u0631 \u0627\u062E\u062A\u0635\u0627\u0635\u06CC \u062A\u0646\u0638\u06CC\u0645 \u0634\u062F\u0647 \u0627\u0633\u062A \u2705</b>" : "<b>\u067E\u06CC\u0634\u200C\u0641\u0631\u0636 (\u0627\u06CC\u0645\u0648\u062C\u06CC \u{1F50E})</b>"}`,
      "",
      "\u0627\u06CC\u0646 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u0647\u0646\u06AF\u0627\u0645 \u067E\u0631\u062F\u0627\u0632\u0634 \u0648\u06CC\u0633 \u0646\u0645\u0627\u06CC\u0634 \u062F\u0627\u062F\u0647 \u0645\u06CC\u200C\u0634\u0648\u062F \u0648 \u067E\u0633 \u0627\u0632 \u0622\u0645\u0627\u062F\u0647 \u0634\u062F\u0646 \u067E\u0627\u0633\u062E \u0628\u0647 \u0635\u0648\u0631\u062A \u062E\u0648\u062F\u06A9\u0627\u0631 \u067E\u0627\u06A9 \u0645\u06CC\u200C\u0634\u0648\u062F."
    ].join("\n"),
    kb
  );
}
async function showErrors(ctx, filter = "open", page = 0) {
  const db = getDb();
  const where = filter === "open" ? isNull2(operationalErrors.resolvedAt) : isNotNull2(operationalErrors.resolvedAt);
  const [[openCount], [resolvedCount]] = await Promise.all([
    db.select({ value: count3() }).from(operationalErrors).where(isNull2(operationalErrors.resolvedAt)),
    db.select({ value: count3() }).from(operationalErrors).where(isNotNull2(operationalErrors.resolvedAt))
  ]);
  const total = filter === "open" ? openCount.value : resolvedCount.value;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.min(Math.max(0, page), totalPages - 1);
  const rows = await db.select().from(operationalErrors).where(where).orderBy(desc3(operationalErrors.lastSeenAt)).limit(PAGE_SIZE).offset(currentPage * PAGE_SIZE);
  const keyboard = new InlineKeyboard().text(`${filter === "open" ? "\u2022 " : ""}\u{1F534} \u062D\u0644\u200C\u0646\u0634\u062F\u0647 (${openCount.value})`, "admin:err:list:open:0").text(`${filter === "resolved" ? "\u2022 " : ""}\u2705 \u062D\u0644\u200C\u0634\u062F\u0647 (${resolvedCount.value})`, "admin:err:list:resolved:0").row();
  for (const row of rows) {
    const badge = filter === "open" ? "\u{1F6A8}" : "\u2705";
    keyboard.text(`${badge} ${row.source} \xB7 ${row.occurrences}\xD7`.slice(0, 60), `admin:error:${row.id}`).row();
  }
  if (currentPage > 0)
    keyboard.text("\u2B05\uFE0F \u0642\u0628\u0644\u06CC", `admin:err:list:${filter}:${currentPage - 1}`);
  if (currentPage + 1 < totalPages)
    keyboard.text("\u0628\u0639\u062F\u06CC \u27A1\uFE0F", `admin:err:list:${filter}:${currentPage + 1}`);
  if (currentPage > 0 || currentPage + 1 < totalPages)
    keyboard.row();
  if (filter === "open" && openCount.value > 0) {
    keyboard.text("\u2705 \u0628\u0633\u062A\u0646 \u0647\u0645\u0647\u0654 \u062E\u0637\u0627\u0647\u0627\u06CC \u0628\u0627\u0632", "admin:errors:resolve_all");
  }
  keyboard.text("\u{1F9F9} \u067E\u0627\u06A9\u200C\u0633\u0627\u0632\u06CC +\u06F3\u06F0 \u0631\u0648\u0632", "admin:errors:cleanup").row();
  keyboard.text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
  await render(
    ctx,
    [
      "\u{1F6A8} <b>\u062E\u0637\u0627\u0647\u0627\u06CC \u0639\u0645\u0644\u06CC\u0627\u062A\u06CC \u0633\u0627\u0645\u0627\u0646\u0647</b>",
      `\u0646\u0645\u0627\u06CC\u0634: <b>${filter === "open" ? "\u062D\u0644\u200C\u0646\u0634\u062F\u0647" : "\u062D\u0644\u200C\u0634\u062F\u0647"}</b> \xB7 \u0635\u0641\u062D\u0647 ${currentPage + 1} \u0627\u0632 ${totalPages}`,
      total === 0 ? "\n\u2705 \u0647\u06CC\u0686 \u062E\u0637\u0627\u06CC\u06CC \u062F\u0631 \u0627\u06CC\u0646 \u0641\u0647\u0631\u0633\u062A \u0648\u062C\u0648\u062F \u0646\u062F\u0627\u0631\u062F." : "\n\u0628\u0631\u0627\u06CC \u0645\u0634\u0627\u0647\u062F\u0647\u0654 \u062C\u0632\u0626\u06CC\u0627\u062A \u06A9\u0627\u0645\u0644 \u0631\u0648\u06CC \u062E\u0637\u0627 \u0628\u0632\u0646:"
    ].join("\n"),
    keyboard
  );
}
async function showAuditLogs(ctx, category = "all", page = 0) {
  const db = getDb();
  const where = category === "users" ? ilike(adminAuditLogs.action, "user.%") : category === "staff" ? ilike(adminAuditLogs.action, "admin.%") : category === "settings" ? and2(
    sql4`${adminAuditLogs.action} not ilike 'user.%'`,
    sql4`${adminAuditLogs.action} not ilike 'admin.%'`
  ) : void 0;
  const [totalRow] = await db.select({ value: count3() }).from(adminAuditLogs).where(where);
  const totalPages = Math.max(1, Math.ceil(totalRow.value / PAGE_SIZE));
  const currentPage = Math.min(Math.max(0, page), totalPages - 1);
  const rows = await db.select().from(adminAuditLogs).where(where).orderBy(desc3(adminAuditLogs.id)).limit(PAGE_SIZE).offset(currentPage * PAGE_SIZE);
  const relatedIds = [];
  for (const r of rows) {
    if (r.actorId > 0)
      relatedIds.push(r.actorId);
    if (r.targetId && r.targetId > 0)
      relatedIds.push(r.targetId);
  }
  const names = await getUserNamesMap(relatedIds);
  const cats = [
    { key: "all", label: "\u0647\u0645\u0647" },
    { key: "users", label: "\u{1F465} \u06A9\u0627\u0631\u0628\u0631\u0627\u0646" },
    { key: "settings", label: "\u2699\uFE0F \u062A\u0646\u0638\u06CC\u0645\u0627\u062A" },
    { key: "staff", label: "\u{1F6E1} \u0627\u062F\u0645\u06CC\u0646\u200C\u0647\u0627" }
  ];
  const kb = new InlineKeyboard();
  for (const c of cats) {
    kb.text(c.key === category ? `\u2022 ${c.label} \u2022` : c.label, `admin:audit:${c.key}:0`);
  }
  kb.row();
  if (currentPage > 0)
    kb.text("\u2B05\uFE0F \u0642\u0628\u0644\u06CC", `admin:audit:${category}:${currentPage - 1}`);
  if (currentPage + 1 < totalPages)
    kb.text("\u0628\u0639\u062F\u06CC \u27A1\uFE0F", `admin:audit:${category}:${currentPage + 1}`);
  if (currentPage > 0 || currentPage + 1 < totalPages)
    kb.row();
  kb.text("\u{1F504} \u0628\u0631\u0648\u0632\u0631\u0633\u0627\u0646\u06CC", `admin:audit:${category}:${currentPage}`).text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A", "menu:settings");
  const body = rows.length ? rows.map((row) => {
    const actorLabel = row.actorId === 0 ? "\u067E\u0646\u0644 \u0648\u0628" : `${escapeHtml(names.get(row.actorId) ?? String(row.actorId))}`;
    const targetPart = row.targetId ? ` \u2190 \u0647\u062F\u0641: <code>${row.targetId}</code>${names.has(row.targetId) ? ` (${escapeHtml(names.get(row.targetId))})` : ""}` : "";
    const descText = escapeHtml(formatAuditAction(row.action, row.details));
    return `\u25AB\uFE0F <b>${descText}</b>
   \u062A\u0648\u0633\u0637 ${actorLabel}${targetPart} \xB7 ${formatFaDateTime(row.createdAt)}`;
  }).join("\n\n") : "\u0647\u0646\u0648\u0632 \u0627\u0642\u062F\u0627\u0645\u06CC \u062F\u0631 \u0627\u06CC\u0646 \u062F\u0633\u062A\u0647 \u062B\u0628\u062A \u0646\u0634\u062F\u0647 \u0627\u0633\u062A.";
  await render(
    ctx,
    `\u{1F9FE} <b>\u06AF\u0632\u0627\u0631\u0634 \u0627\u0642\u062F\u0627\u0645\u0627\u062A \u0645\u062F\u06CC\u0631\u06CC\u062A\u06CC</b> (\u0635\u0641\u062D\u0647 ${currentPage + 1} \u0627\u0632 ${totalPages})

${body}`,
    kb
  );
}
async function resolveSingleUserByQuery(rawQuery) {
  const cleaned = cleanUserSearchTerm(rawQuery);
  const asId = parsePositiveInt(cleaned);
  if (asId) {
    const [u] = await getDb().select({ id: users.telegramId }).from(users).where(eq4(users.telegramId, asId));
    return u?.id ?? asId;
  }
  if (/^[a-zA-Z0-9_]{3,32}$/.test(cleaned)) {
    const matches = await getDb().select({ id: users.telegramId }).from(users).where(ilike(users.username, escapeLike(cleaned))).limit(2);
    if (matches.length === 1)
      return matches[0].id;
  }
  return null;
}
function adminAccessDiagnosis(uid) {
  const owner = ownerId();
  if (!owner) {
    return "\u26A0\uFE0F \u067E\u0646\u0644 \u0645\u062F\u06CC\u0631\u06CC\u062A \u0647\u0646\u0648\u0632 \u067E\u06CC\u06A9\u0631\u0628\u0646\u062F\u06CC \u0646\u0634\u062F\u0647 \u0627\u0633\u062A:\n\u0645\u062A\u063A\u06CC\u0631 \u0645\u062D\u06CC\u0637\u06CC OWNER_ID \u062F\u0631 \u062A\u0646\u0638\u06CC\u0645\u0627\u062A \u0631\u0628\u0627\u062A \u062E\u0627\u0644\u06CC \u0627\u0633\u062A.\n\u0622\u0646 \u0631\u0627 \u0628\u0627 \u0622\u06CC\u062F\u06CC \u0639\u062F\u062F\u06CC \u062E\u0648\u062F\u062A\u0627\u0646 \u067E\u0631 \u06A9\u0646\u06CC\u062F \u0648 \u0631\u0628\u0627\u062A \u0631\u0627 \u062F\u0648\u0628\u0627\u0631\u0647 \u062F\u06CC\u067E\u0644\u0648\u06CC \u06A9\u0646\u06CC\u062F.";
  }
  if (owner !== uid) {
    return `\u26D4\uFE0F \u0634\u0645\u0627 \u0627\u062F\u0645\u06CC\u0646 \u0627\u06CC\u0646 \u0631\u0628\u0627\u062A \u0646\u06CC\u0633\u062A\u06CC\u062F.
\u0645\u0627\u0644\u06A9 \u062B\u0628\u062A\u200C\u0634\u062F\u0647 \u0628\u0627 \u0622\u06CC\u062F\u06CC \u062F\u06CC\u06AF\u0631\u06CC \u062A\u0646\u0638\u06CC\u0645 \u0634\u062F\u0647 \u0627\u0633\u062A.
\u0622\u06CC\u062F\u06CC \u0639\u062F\u062F\u06CC \u0634\u0645\u0627: ${uid}`;
  }
  return "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646.";
}
var NOT_ADMIN_SHORT = "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u2014 OWNER_ID \u062A\u0646\u0638\u06CC\u0645 \u0646\u0634\u062F\u0647 \u06CC\u0627 \u0622\u06CC\u062F\u06CC \u0634\u0645\u0627 \u0627\u062F\u0645\u06CC\u0646 \u0646\u06CC\u0633\u062A.";
var NOT_ADMIN_HINT = (uid) => adminAccessDiagnosis(uid);
function registerAdminPanel(bot) {
  bot.hears(BTN.settings, async (ctx) => {
    const uid = fromId(ctx);
    if (!await isAdminUser(uid)) {
      await ctx.reply(NOT_ADMIN_HINT(uid));
      return;
    }
    await clearMode(uid).catch(() => {
    });
    await showSettings(ctx);
  });
  bot.hears(BTN.feedback, async (ctx) => {
    const userId = fromId(ctx);
    await clearMode(userId);
    await takePendingSticker(userId);
    await setAdminInput(userId, { kind: "feedback", back: "menu:home" });
    const markup = cancelMenu("\u0646\u0638\u0631\u062A \u0631\u0648 \u0628\u0646\u0648\u06CC\u0633 \u0648 \u0628\u0641\u0631\u0633\u062A \u270D\uFE0F");
    if (await sendButtonIntro(ctx, "feedback", markup))
      return;
    await ctx.reply(
      "\u{1F4EE} <b>\u0646\u0638\u0631\u062A \u0686\u06CC\u0647\u061F</b>\n\u0627\u0646\u062A\u0642\u0627\u062F \u06CC\u0627 \u067E\u06CC\u0634\u0646\u0647\u0627\u062F\u062A \u0631\u0648 \u0647\u0645\u06CC\u0646\u200C\u062C\u0627 \u0628\u0646\u0648\u06CC\u0633 (\u06F1\u06F0 \u062A\u0627 \u06F2\u06F0\u06F0\u06F0 \u0646\u0648\u06CC\u0633\u0647):",
      { ...HTML, reply_markup: markup }
    );
  });
  bot.on("message", async (ctx, next) => {
    if ("text" in ctx.message && typeof ctx.message.text === "string")
      return next();
    const origin = ctx.message.forward_origin;
    if (!origin)
      return next();
    const pending = await getAdminInput(ctx.from.id);
    if (!pending || pending.kind !== "search" && pending.kind !== "staff_add")
      return next();
    if (origin.type === "hidden_user") {
      await ctx.reply("\u26A0\uFE0F \u062D\u0631\u06CC\u0645 \u062E\u0635\u0648\u0635\u06CC \u0641\u0648\u0631\u0648\u0627\u0631\u062F \u0627\u06CC\u0646 \u06A9\u0627\u0631\u0628\u0631 \u0628\u0633\u062A\u0647 \u0627\u0633\u062A. \u0644\u0637\u0641\u0627\u064B \u0622\u06CC\u062F\u06CC \u0639\u062F\u062F\u06CC \u06CC\u0627 @\u0646\u0627\u0645_\u06A9\u0627\u0631\u0628\u0631\u06CC \u0627\u0648 \u0631\u0627 \u0628\u0641\u0631\u0633\u062A.");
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
  bot.on("message:text", async (ctx, next) => {
    const rawText = ctx.message.text;
    if (rawText.startsWith("/") || ALL_MENU_BUTTONS.has(rawText)) {
      await clearAdminInput(ctx.from.id).catch(() => {
      });
      return next();
    }
    const state = await takeAdminInput(ctx.from.id);
    if (!state)
      return next();
    const text2 = rawText;
    const origin = ctx.message.forward_origin;
    if (state.kind === "feedback") {
      if ([...text2].length < 10 || [...text2].length > 2e3) {
        await promptInput(ctx, "\u26A0\uFE0F \u0645\u062A\u0646 \u0628\u0627\u06CC\u062F \u06F1\u06F0 \u062A\u0627 \u06F2\u06F0\u06F0\u06F0 \u0646\u0648\u06CC\u0633\u0647 \u0628\u0627\u0634\u0647\u061B\n\u062F\u0648\u0628\u0627\u0631\u0647 \u0628\u0641\u0631\u0633\u062A:", state, state.back);
        return;
      }
      const [created] = await getDb().insert(feedback).values({ userId: ctx.from.id, message: text2 }).returning({ id: feedback.id });
      await ctx.reply("\u2705 \u0628\u0627\u0632\u062E\u0648\u0631\u062F\u062A \u062B\u0628\u062A \u0634\u062F. \u0645\u0631\u0633\u06CC \u0627\u0632 \u0648\u0642\u062A\u062A! \u{1F64F}", {
        reply_markup: mainMenu(await isAdminUser(ctx.from.id))
      });
      const recipients = await getAdminsWithPermission("feedback_manage");
      const sender = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name;
      for (const adminId of recipients) {
        if (adminId === ctx.from.id && recipients.length > 1)
          continue;
        await ctx.api.sendMessage(adminId, `\u{1F4EE} \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u062C\u062F\u06CC\u062F #${created.id} \u0627\u0632 ${sender} \u062B\u0628\u062A \u0634\u062F.`, {
          reply_markup: new InlineKeyboard().text(
            `\u{1F4EE} \u0645\u0634\u0627\u0647\u062F\u0647 \u0648 \u067E\u0627\u0633\u062E (#${created.id})`,
            `admin:feedback:item:${created.id}`
          )
        }).catch((e) => console.error("feedback notification error:", e));
      }
      return;
    }
    if (state.kind === "search") {
      if (!await hasAdminPermission(ctx.from.id, "users_view")) {
        return void await ctx.reply("\u26D4\uFE0F \u062F\u0633\u062A\u0631\u0633\u06CC \u062C\u0633\u062A\u062C\u0648\u06CC \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0628\u0631\u0627\u06CC \u0634\u0645\u0627 \u0641\u0639\u0627\u0644 \u0646\u06CC\u0633\u062A.");
      }
      if (origin?.type === "user") {
        await showUser(ctx, origin.sender_user.id);
        return;
      }
      if (origin?.type === "hidden_user") {
        await promptInput(
          ctx,
          "\u26A0\uFE0F \u0641\u0648\u0631\u0648\u0627\u0631\u062F \u0627\u06CC\u0646 \u06A9\u0627\u0631\u0628\u0631 \u0645\u062E\u0641\u06CC \u0627\u0633\u062A\u061B \u0644\u0637\u0641\u0627\u064B \u0622\u06CC\u062F\u06CC \u0639\u062F\u062F\u06CC \u06CC\u0627 @\u0646\u0627\u0645_\u06A9\u0627\u0631\u0628\u0631\u06CC \u0627\u0648 \u0631\u0627 \u0628\u0641\u0631\u0633\u062A:",
          state,
          state.back
        );
        return;
      }
      if (text2.length > 64) {
        await promptInput(ctx, "\u26A0\uFE0F \u0639\u0628\u0627\u0631\u062A \u062C\u0633\u062A\u062C\u0648 \u062D\u062F\u0627\u06A9\u062B\u0631 \u06F6\u06F4 \u0646\u0648\u06CC\u0633\u0647 \u0627\u0633\u062A\u061B \u062F\u0648\u0628\u0627\u0631\u0647 \u0628\u0641\u0631\u0633\u062A:", state, state.back);
        return;
      }
      const cleaned = cleanUserSearchTerm(text2);
      const directId = await resolveSingleUserByQuery(text2);
      if (directId !== null && (parsePositiveInt(cleaned) !== null || text2.startsWith("@") || text2.includes("t.me/"))) {
        await setUsersBrowseState(ctx.from.id, { search: cleaned, filter: "all", page: 0 });
        await showUser(ctx, directId);
        return;
      }
      await showUsers(ctx, { search: cleaned, filter: "all", page: 0 });
      return;
    }
    if (state.kind === "staff_add") {
      if (!isOwner(ctx.from.id))
        return void await ctx.reply("\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.");
      if (origin?.type === "user") {
        await beginAddAdmin(ctx, origin.sender_user.id);
        return;
      }
      if (origin?.type === "hidden_user") {
        await promptInput(
          ctx,
          "\u26A0\uFE0F \u0641\u0648\u0631\u0648\u0627\u0631\u062F \u0627\u06CC\u0646 \u06A9\u0627\u0631\u0628\u0631 \u0645\u062E\u0641\u06CC \u0627\u0633\u062A\u061B \u0622\u06CC\u062F\u06CC \u0639\u062F\u062F\u06CC \u06CC\u0627 @\u0646\u0627\u0645_\u06A9\u0627\u0631\u0628\u0631\u06CC \u0627\u0648 \u0631\u0627 \u0628\u0641\u0631\u0633\u062A:",
          state,
          "admin:staff:list"
        );
        return;
      }
      const resolved = await resolveSingleUserByQuery(text2);
      if (!resolved) {
        await promptInput(
          ctx,
          "\u26A0\uFE0F \u06A9\u0627\u0631\u0628\u0631 \u067E\u06CC\u062F\u0627 \u0646\u0634\u062F. \u0622\u06CC\u062F\u06CC \u0639\u062F\u062F\u06CC \u0645\u0639\u062A\u0628\u0631 (\u06CC\u0627 @\u0646\u0627\u0645_\u06A9\u0627\u0631\u0628\u0631\u06CC \u06A9\u0627\u0631\u0628\u0631\u06CC \u06A9\u0647 \u0631\u0628\u0627\u062A \u0631\u0627 \u0627\u0633\u062A\u0627\u0631\u062A \u0632\u062F\u0647) \u0628\u0641\u0631\u0633\u062A:",
          state,
          "admin:staff:list"
        );
        return;
      }
      await beginAddAdmin(ctx, resolved);
      return;
    }
    if (state.kind === "title" && state.target) {
      if (!isOwner(ctx.from.id))
        return void await ctx.reply("\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.");
      if ([...text2].length < 2 || [...text2].length > 32 || /[\u0000-\u001f]/.test(text2)) {
        await promptInput(ctx, "\u26A0\uFE0F \u0644\u0642\u0628 \u0628\u0627\u06CC\u062F \u0628\u06CC\u0646 \u06F2 \u062A\u0627 \u06F3\u06F2 \u0646\u0648\u06CC\u0633\u0647 \u0628\u0627\u0634\u062F\u061B \u062F\u0648\u0628\u0627\u0631\u0647 \u0628\u0641\u0631\u0633\u062A:", state, state.back);
        return;
      }
      await updateAdmin(state.target, { title: text2 });
      await recordAdminAction(ctx.from.id, "admin.title.update", state.target, { title: text2 });
      await ctx.reply(`\u2705 \u0644\u0642\u0628 \u0627\u062F\u0645\u06CC\u0646 \u0628\u0647 \xAB${text2}\xBB \u062A\u063A\u06CC\u06CC\u0631 \u06A9\u0631\u062F.`);
      await showStaff(ctx, state.target);
      return;
    }
    if (state.kind === "rate") {
      if (!await hasAdminPermission(ctx.from.id, "rate_limit_manage")) {
        return void await ctx.reply("\u26D4\uFE0F \u062F\u0633\u062A\u0631\u0633\u06CC \u062A\u063A\u06CC\u06CC\u0631 \u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0646\u0631\u062E \u0631\u0627 \u0646\u062F\u0627\u0631\u06CC\u062F.");
      }
      const normalized = normalizeDigits(text2);
      const match = /^(\d{1,3})[\s,،/:]+(\d{1,2})$/.exec(normalized);
      if (!match) {
        await promptInput(
          ctx,
          "\u26A0\uFE0F \u062F\u0648 \u0639\u062F\u062F \u0628\u0641\u0631\u0633\u062A: \u062A\u0639\u062F\u0627\u062F \u067E\u06CC\u0627\u0645 (\u06F1 \u062A\u0627 \u06F1\u06F0\u06F0) \u0648 \u0628\u0627\u0632\u0647 \u0628\u0647 \u062B\u0627\u0646\u06CC\u0647 (\u06F1 \u062A\u0627 \u06F6\u06F0)\u060C \u0645\u062B\u0644\u0627\u064B <code>10 5</code>:",
          state,
          "admin:rate"
        );
        return;
      }
      const settings = { limit: Number(match[1]), windowSeconds: Number(match[2]) };
      if (settings.limit < 1 || settings.limit > 100 || settings.windowSeconds < 1 || settings.windowSeconds > 60) {
        await promptInput(ctx, "\u26A0\uFE0F \u0645\u0642\u0627\u062F\u06CC\u0631 \u062E\u0627\u0631\u062C \u0627\u0632 \u0645\u062D\u062F\u0648\u062F\u0647\u200C\u0627\u0646\u062F (\u06F1..\u06F1\u06F0\u06F0 \u0648 \u06F1..\u06F6\u06F0). \u0646\u0645\u0648\u0646\u0647: <code>10 5</code>", state, "admin:rate");
        return;
      }
      await setAdminRateLimit(settings);
      await recordAdminAction(ctx.from.id, "rate_limit.update", null, settings);
      await ctx.reply(`\u2705 \u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0646\u0631\u062E \u0628\u0647 ${settings.limit} \u067E\u06CC\u0627\u0645 \u062F\u0631 ${settings.windowSeconds} \u062B\u0627\u0646\u06CC\u0647 \u062A\u063A\u06CC\u06CC\u0631 \u06A9\u0631\u062F.`);
      await showRateLimit(ctx);
      return;
    }
    if (state.kind === "intro") {
      if (!await hasAdminPermission(ctx.from.id, "help_manage")) {
        return void await ctx.reply("\u26D4\uFE0F \u062F\u0633\u062A\u0631\u0633\u06CC \u0648\u06CC\u0631\u0627\u06CC\u0634 \u0645\u062A\u0646 \u062F\u06A9\u0645\u0647\u200C\u0647\u0627 \u0628\u0631\u0627\u06CC \u0634\u0645\u0627 \u0641\u0639\u0627\u0644 \u0646\u06CC\u0633\u062A.");
      }
      const key = state.buttonIntroKey;
      const entry = BUTTON_INTRO_BUTTONS.find((item) => item.key === key);
      if (!key || !entry) {
        await clearAdminInput(ctx.from.id).catch(() => {
        });
        return void await ctx.reply("\u26A0\uFE0F \u062F\u06A9\u0645\u0647 \u0646\u0627\u0645\u0634\u062E\u0635 \u0627\u0633\u062A\u061B \u0627\u0632 \u067E\u0646\u0644 \u062F\u0648\u0628\u0627\u0631\u0647 \u0634\u0631\u0648\u0639 \u06A9\u0646.");
      }
      const length = [...text2].length;
      if (length < 1 || length > 3500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text2)) {
        await promptInput(
          ctx,
          "\u26A0\uFE0F \u0645\u062A\u0646 \u0628\u0627\u06CC\u062F \u0628\u06CC\u0646 \u06F1 \u062A\u0627 \u06F3\u06F5\u06F0\u06F0 \u0646\u0648\u06CC\u0633\u0647 \u0628\u0627\u0634\u062F\u061B \u062F\u0648\u0628\u0627\u0631\u0647 \u0628\u0641\u0631\u0633\u062A:",
          state,
          `admin:intro:edit:${key}`
        );
        return;
      }
      await setButtonIntro(key, text2, ctx.message?.entities);
      await recordAdminAction(ctx.from.id, "button_intro.update", null, { button: key, length });
      await ctx.reply(`\u2705 \u0645\u062A\u0646 \u062F\u06A9\u0645\u0647\u0654 \xAB${BTN[entry.btn]}\xBB \u0628\u0627 \u062D\u0641\u0638 \u06A9\u0627\u0645\u0644 \u0642\u0627\u0644\u0628\u200C\u0628\u0646\u062F\u06CC \u0630\u062E\u06CC\u0631\u0647 \u0634\u062F \u0648 \u0627\u0632 \u0627\u06CC\u0646 \u067E\u0633 \u0647\u0645\u0627\u0646 \u0645\u062A\u0646 \u0628\u0631\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0645\u06CC\u200C\u0631\u0648\u062F.`);
      await showIntroManager(ctx);
      return;
    }
    if (state.kind === "feedback_reply" && state.target) {
      if (!await hasAdminPermission(ctx.from.id, "feedback_manage")) {
        return void await ctx.reply("\u26D4\uFE0F \u062F\u0633\u062A\u0631\u0633\u06CC \u0645\u062F\u06CC\u0631\u06CC\u062A \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u0628\u0631\u0627\u06CC \u0634\u0645\u0627 \u0641\u0639\u0627\u0644 \u0646\u06CC\u0633\u062A.");
      }
      if ([...text2].length < 2 || [...text2].length > 2e3) {
        await promptInput(ctx, "\u26A0\uFE0F \u0645\u062A\u0646 \u067E\u0627\u0633\u062E \u0628\u0627\u06CC\u062F \u0628\u06CC\u0646 \u06F2 \u062A\u0627 \u06F2\u06F0\u06F0\u06F0 \u0646\u0648\u06CC\u0633\u0647 \u0628\u0627\u0634\u062F\u061B \u062F\u0648\u0628\u0627\u0631\u0647 \u0628\u0641\u0631\u0633\u062A:", state, state.back);
        return;
      }
      const [item] = await getDb().select().from(feedback).where(eq4(feedback.id, state.target));
      if (!item) {
        await ctx.reply("\u26A0\uFE0F \u0627\u06CC\u0646 \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u067E\u06CC\u062F\u0627 \u0646\u0634\u062F.");
        return;
      }
      let delivered = true;
      await ctx.api.sendMessage(
        item.userId,
        `\u{1F4E9} <b>\u067E\u0627\u0633\u062E \u067E\u0634\u062A\u06CC\u0628\u0627\u0646\u06CC \u0628\u0647 \u067E\u06CC\u0627\u0645 \u0634\u0645\u0627 (#${item.id}):</b>

${escapeHtml(text2)}`,
        HTML
      ).catch(() => {
        delivered = false;
      });
      await getDb().update(feedback).set({ status: "resolved", handledBy: ctx.from.id, handledAt: /* @__PURE__ */ new Date() }).where(eq4(feedback.id, item.id));
      await recordAdminAction(ctx.from.id, "feedback.reply", item.userId, {
        feedbackId: item.id,
        delivered
      });
      await ctx.reply(
        delivered ? `\u2705 \u067E\u0627\u0633\u062E \u0634\u0645\u0627 \u0628\u0631\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631 \u0627\u0631\u0633\u0627\u0644 \u0634\u062F \u0648 \u0628\u0627\u0632\u062E\u0648\u0631\u062F #${item.id} \u0628\u0633\u062A\u0647 \u0634\u062F.` : `\u26A0\uFE0F \u0627\u0631\u0633\u0627\u0644 \u067E\u06CC\u0627\u0645 \u0628\u0647 \u06A9\u0627\u0631\u0628\u0631 \u0646\u0627\u0645\u0648\u0641\u0642 \u0628\u0648\u062F (\u0627\u062D\u062A\u0645\u0627\u0644\u0627\u064B \u0631\u0628\u0627\u062A \u0631\u0627 \u0628\u0644\u0627\u06A9 \u06A9\u0631\u062F\u0647)\u060C \u0627\u0645\u0627 \u0628\u0627\u0632\u062E\u0648\u0631\u062F #${item.id} \u0628\u0633\u062A\u0647 \u0634\u062F.`
      );
      await showFeedbackItem(ctx, item.id);
      return;
    }
    if (state.kind === "user_message" && state.target) {
      if (!await hasAdminPermission(ctx.from.id, "users_manage")) {
        return void await ctx.reply("\u26D4\uFE0F \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u0631\u0633\u0627\u0644 \u067E\u06CC\u0627\u0645 \u0628\u0647 \u06A9\u0627\u0631\u0628\u0631 \u0628\u0631\u0627\u06CC \u0634\u0645\u0627 \u0641\u0639\u0627\u0644 \u0646\u06CC\u0633\u062A.");
      }
      if ([...text2].length < 2 || [...text2].length > 2e3) {
        await promptInput(ctx, "\u26A0\uFE0F \u0645\u062A\u0646 \u067E\u06CC\u0627\u0645 \u0628\u0627\u06CC\u062F \u0628\u06CC\u0646 \u06F2 \u062A\u0627 \u06F2\u06F0\u06F0\u06F0 \u0646\u0648\u06CC\u0633\u0647 \u0628\u0627\u0634\u062F\u061B \u062F\u0648\u0628\u0627\u0631\u0647 \u0628\u0641\u0631\u0633\u062A:", state, state.back);
        return;
      }
      let delivered = true;
      await ctx.api.sendMessage(
        state.target,
        `\u{1F4E9} <b>\u067E\u06CC\u0627\u0645 \u0627\u0632 \u0637\u0631\u0641 \u0645\u062F\u06CC\u0631\u06CC\u062A \u0631\u0628\u0627\u062A:</b>

${escapeHtml(text2)}`,
        HTML
      ).catch(() => {
        delivered = false;
      });
      await recordAdminAction(ctx.from.id, "user.message.send", state.target, { delivered });
      await ctx.reply(
        delivered ? "\u2705 \u067E\u06CC\u0627\u0645 \u0628\u0627 \u0645\u0648\u0641\u0642\u06CC\u062A \u0628\u0631\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631 \u0627\u0631\u0633\u0627\u0644 \u0634\u062F." : "\u26A0\uFE0F \u0627\u0631\u0633\u0627\u0644 \u067E\u06CC\u0627\u0645 \u0645\u0645\u06A9\u0646 \u0646\u0634\u062F (\u06A9\u0627\u0631\u0628\u0631 \u0631\u0628\u0627\u062A \u0631\u0627 \u0645\u0633\u062F\u0648\u062F \u06CC\u0627 \u0645\u062A\u0648\u0642\u0641 \u06A9\u0631\u062F\u0647 \u0627\u0633\u062A)."
      );
      await showUser(ctx, state.target);
      return;
    }
    return next();
  });
  bot.callbackQuery(/^admin:input:cancel(?::(.+))?$/, async (ctx) => {
    await clearTransientAdminStates(ctx.from.id);
    await ctx.answerCallbackQuery({ text: "\u0639\u0645\u0644\u06CC\u0627\u062A \u0644\u063A\u0648 \u0634\u062F" });
    const back = ctx.match[1];
    if (back && back !== "menu:home" && await isAdminUser(ctx.from.id)) {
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
    await render(ctx, "\u2705 \u0639\u0645\u0644\u06CC\u0627\u062A \u0644\u063A\u0648 \u0634\u062F.", new InlineKeyboard().text("\u{1F3E0} \u0645\u0646\u0648\u06CC \u0627\u0635\u0644\u06CC", "menu:home"));
  });
  bot.callbackQuery(/^admin:(?!input:cancel|sticker:preview)/, async (ctx, next) => {
    await clearTransientAdminStates(ctx.from.id);
    return next();
  });
  bot.callbackQuery("menu:settings", async (ctx) => {
    if (!await isAdminUser(ctx.from.id)) {
      await ctx.answerCallbackQuery({
        text: NOT_ADMIN_SHORT,
        show_alert: true
      });
      return;
    }
    await ctx.answerCallbackQuery();
    await showSettings(ctx);
  });
  bot.callbackQuery("admin:dashboard", async (ctx) => {
    if (!await permitted(ctx, "dashboard"))
      return;
    await ctx.answerCallbackQuery();
    await showDashboard(ctx);
  });
  bot.callbackQuery("admin:intro", async (ctx) => {
    if (!await permitted(ctx, "help_manage"))
      return;
    await ctx.answerCallbackQuery();
    await showIntroManager(ctx);
  });
  bot.callbackQuery(/^admin:intro:edit:(.+)$/, async (ctx) => {
    if (!await permitted(ctx, "help_manage"))
      return;
    const key = ctx.match[1];
    const entry = BUTTON_INTRO_BUTTONS.find((item) => item.key === key);
    if (!entry) {
      await ctx.answerCallbackQuery({ text: "\u26A0\uFE0F \u062F\u06A9\u0645\u0647 \u0646\u0627\u0645\u0634\u062E\u0635 \u0627\u0633\u062A.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    const current = await getButtonIntro(key);
    await promptInput(
      ctx,
      [
        `\u270F\uFE0F \u0645\u062A\u0646 \xAB${BTN[entry.btn]}\xBB \u0631\u0627 \u062F\u0631 \u06CC\u06A9 \u067E\u06CC\u0627\u0645 \u0628\u0641\u0631\u0633\u062A (\u06F1 \u062A\u0627 \u06F3\u06F5\u06F0\u06F0 \u0646\u0648\u06CC\u0633\u0647).`,
        "\u0645\u062A\u0646 \u062F\u0642\u06CC\u0642\u0627\u064B \u0647\u0645\u0627\u0646\u200C\u0637\u0648\u0631 \u06A9\u0647 \u0645\u06CC\u200C\u0641\u0631\u0633\u062A\u06CC \u0630\u062E\u06CC\u0631\u0647 \u0648 \u0628\u0631\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0641\u0631\u0633\u062A\u0627\u062F\u0647 \u0645\u06CC\u200C\u0634\u0648\u062F\u061B \u0628\u062F\u0648\u0646 \u0647\u06CC\u0686 \u062A\u063A\u06CC\u06CC\u0631\u06CC.",
        current ? "\u25AB\uFE0F \u0627\u0644\u0627\u0646 \u0645\u062A\u0646 \u0633\u0641\u0627\u0631\u0634\u06CC \u0641\u0639\u0627\u0644 \u0627\u0633\u062A\u061B \u0645\u062A\u0646 \u062C\u062F\u06CC\u062F \u062C\u0627\u06CC \u0622\u0646 \u0631\u0627 \u0645\u06CC\u200C\u06AF\u06CC\u0631\u062F." : "\u25AB\uFE0F \u062A\u0627 \u0645\u062A\u0646 \u062C\u062F\u06CC\u062F \u0646\u0641\u0631\u0633\u062A\u06CC\u060C \u0647\u0645\u0627\u0646 \u067E\u0627\u0633\u062E \u062E\u0648\u062F \u0631\u0628\u0627\u062A \u0645\u06CC\u200C\u0631\u0648\u062F."
      ].join("\n"),
      { kind: "intro", buttonIntroKey: entry.key },
      "admin:intro"
    );
  });
  bot.callbackQuery(/^admin:intro:reset:(.+)$/, async (ctx) => {
    if (!await permitted(ctx, "help_manage"))
      return;
    const key = ctx.match[1];
    if (!BUTTON_INTRO_BUTTONS.some((entry) => entry.key === key)) {
      await ctx.answerCallbackQuery({ text: "\u26A0\uFE0F \u062F\u06A9\u0645\u0647 \u0646\u0627\u0645\u0634\u062E\u0635 \u0627\u0633\u062A.", show_alert: true });
      return;
    }
    await setButtonIntro(key, null);
    await recordAdminAction(ctx.from.id, "button_intro.reset", null, { button: key });
    await ctx.answerCallbackQuery({ text: "\u2705 \u0645\u062A\u0646 \u067E\u06CC\u0634\u200C\u0641\u0631\u0636 \u0631\u0628\u0627\u062A \u0641\u0639\u0627\u0644 \u0634\u062F." });
    await showIntroManager(ctx);
  });
  bot.callbackQuery("admin:users", async (ctx) => {
    if (!await permitted(ctx, "users_view"))
      return;
    await ctx.answerCallbackQuery();
    await showUsers(ctx, { page: 0 });
  });
  bot.callbackQuery("admin:users:back", async (ctx) => {
    if (!await permitted(ctx, "users_view"))
      return;
    await ctx.answerCallbackQuery();
    await showUsers(ctx);
  });
  bot.callbackQuery(/^admin:users:f:(all|active|pro|banned|new|admins)$/, async (ctx) => {
    if (!await permitted(ctx, "users_view"))
      return;
    await ctx.answerCallbackQuery();
    await showUsers(ctx, { filter: ctx.match[1], page: 0 });
  });
  bot.callbackQuery("admin:users:search", async (ctx) => {
    if (!await permitted(ctx, "users_view"))
      return;
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      "\u{1F50E} <b>\u062C\u0633\u062A\u062C\u0648\u06CC \u06A9\u0627\u0631\u0628\u0631</b>\n\u0622\u06CC\u062F\u06CC \u0639\u062F\u062F\u06CC\u060C @\u0646\u0627\u0645_\u06A9\u0627\u0631\u0628\u0631\u06CC \u06CC\u0627 \u0646\u0627\u0645 \u06A9\u0627\u0631\u0628\u0631 \u0631\u0627 \u0628\u0641\u0631\u0633\u062A (\u06CC\u0627 \u067E\u06CC\u0627\u0645\u06CC \u0627\u0632 \u0627\u0648 \u0641\u0648\u0631\u0648\u0627\u0631\u062F \u06A9\u0646):",
      { kind: "search" },
      "admin:users:back"
    );
  });
  bot.callbackQuery("admin:users:clear", async (ctx) => {
    if (!await permitted(ctx, "users_view"))
      return;
    await ctx.answerCallbackQuery({ text: "\u0641\u06CC\u0644\u062A\u0631 \u0648 \u062C\u0633\u062A\u062C\u0648 \u067E\u0627\u06A9 \u0634\u062F." });
    await showUsers(ctx, { search: "", filter: "all", page: 0 });
  });
  bot.callbackQuery(/^admin:users:page:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "users_view"))
      return;
    await ctx.answerCallbackQuery();
    await showUsers(ctx, { page: Number(ctx.match[1]) });
  });
  bot.callbackQuery(/^admin:user:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "users_view"))
      return;
    await ctx.answerCallbackQuery();
    await showUser(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^admin:user:pro:(\d+):(0|7|30|90)$/, async (ctx) => {
    if (!await permitted(ctx, "users_manage"))
      return;
    const id = Number(ctx.match[1]);
    const days = Number(ctx.match[2]);
    await updateUserPro({ actorId: ctx.from.id, userId: id, days, via: "telegram" });
    await ctx.answerCallbackQuery({
      text: days === 0 ? "\u0627\u0634\u062A\u0631\u0627\u06A9 Pro \u0644\u063A\u0648 \u0634\u062F." : `\u{1F48E} ${days} \u0631\u0648\u0632 \u0628\u0647 \u0627\u0634\u062A\u0631\u0627\u06A9 Pro \u0627\u0636\u0627\u0641\u0647 \u0634\u062F.`
    });
    await showUser(ctx, id);
  });
  bot.callbackQuery(/^admin:user:qreset:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "users_manage"))
      return;
    const id = Number(ctx.match[1]);
    await resetUserDailyQuota({ actorId: ctx.from.id, userId: id, via: "telegram" });
    await ctx.answerCallbackQuery({ text: "\u2705 \u0633\u0647\u0645\u06CC\u0647\u0654 \u0627\u0645\u0631\u0648\u0632 \u06A9\u0627\u0631\u0628\u0631 \u0635\u0641\u0631 \u0634\u062F." });
    await showUser(ctx, id);
  });
  bot.callbackQuery(/^admin:user:msg:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "users_manage"))
      return;
    const id = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      `\u2709\uFE0F \u0645\u062A\u0646 \u067E\u06CC\u0627\u0645\u06CC \u06A9\u0647 \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u06CC \u0628\u0631\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631 <code>${id}</code> \u0627\u0631\u0633\u0627\u0644 \u0634\u0648\u062F \u0631\u0627 \u0628\u0646\u0648\u06CC\u0633:`,
      { kind: "user_message", target: id },
      `admin:user:${id}`
    );
  });
  bot.callbackQuery(/^admin:user:ban_ask:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "users_manage"))
      return;
    const id = Number(ctx.match[1]);
    if (id === ctx.from.id || isOwner(id) || await isAdminUser(id)) {
      await ctx.answerCallbackQuery({ text: "\u0627\u06CC\u0646 \u062D\u0633\u0627\u0628 \u0631\u0627 \u0646\u0645\u06CC\u200C\u062A\u0648\u0627\u0646 \u0645\u0633\u062F\u0648\u062F \u06A9\u0631\u062F.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      `\u26A0\uFE0F <b>\u062A\u0623\u06CC\u06CC\u062F \u0645\u0633\u062F\u0648\u062F\u06CC \u062F\u0627\u0626\u0645\u06CC</b>
\u0622\u06CC\u0627 \u0627\u0632 \u0645\u0633\u062F\u0648\u062F\u06A9\u0631\u062F\u0646 \u062F\u0627\u0626\u0645\u06CC \u06A9\u0627\u0631\u0628\u0631 <code>${id}</code> \u0645\u0637\u0645\u0626\u0646\u06CC\u061F`,
      new InlineKeyboard().text("\u26D4\uFE0F \u0628\u0644\u0647\u060C \u0645\u0633\u062F\u0648\u062F \u062F\u0627\u0626\u0645\u06CC \u0634\u0648\u062F", `admin:user:ban:${id}:0`).row().text("\u21A9\uFE0F \u0627\u0646\u0635\u0631\u0627\u0641 \u0648 \u0628\u0627\u0632\u06AF\u0634\u062A", `admin:user:${id}`)
    );
  });
  bot.callbackQuery(/^admin:user:ban:(\d+):(0|1|24|168)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    if (!await permitted(ctx, "users_manage"))
      return;
    const hours = Number(ctx.match[2]) || null;
    const result = await banUserAccount({
      actorId: ctx.from.id,
      userId: id,
      hours,
      via: "telegram"
    });
    if (!result.ok) {
      const msg = result.reason === "admin" ? "\u06A9\u0627\u0631\u0628\u0631 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0633\u062A\u061B \u0627\u0628\u062A\u062F\u0627 \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u062F\u0645\u06CC\u0646 \u0627\u0648 \u0631\u0627 \u0628\u0631\u062F\u0627\u0631\u06CC\u062F." : result.reason === "not_found" ? "\u06A9\u0627\u0631\u0628\u0631 \u067E\u06CC\u062F\u0627 \u0646\u0634\u062F." : "\u0627\u06CC\u0646 \u06A9\u0627\u0631\u0628\u0631 \u0631\u0627 \u0646\u0645\u06CC\u200C\u062A\u0648\u0627\u0646 \u0645\u0633\u062F\u0648\u062F \u06A9\u0631\u062F.";
      await ctx.answerCallbackQuery({ text: msg, show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u06A9\u0627\u0631\u0628\u0631 \u0645\u0633\u062F\u0648\u062F \u0634\u062F." });
    await showUser(ctx, id);
  });
  bot.callbackQuery(/^admin:user:unban:(\d+)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    if (!await permitted(ctx, "users_manage"))
      return;
    await unbanUserAccount({ actorId: ctx.from.id, userId: id, via: "telegram" });
    await ctx.answerCallbackQuery({ text: "\u2705 \u0645\u0633\u062F\u0648\u062F\u06CC \u0628\u0631\u062F\u0627\u0634\u062A\u0647 \u0634\u062F." });
    await showUser(ctx, id);
  });
  bot.callbackQuery("admin:staff:list", async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await showStaffList(ctx);
  });
  bot.callbackQuery("admin:staff:new", async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      "\u2795 <b>\u0627\u0641\u0632\u0648\u062F\u0646 \u0627\u062F\u0645\u06CC\u0646 \u062C\u062F\u06CC\u062F</b>\n\u0622\u06CC\u062F\u06CC \u0639\u062F\u062F\u06CC\u060C @\u0646\u0627\u0645_\u06A9\u0627\u0631\u0628\u0631\u06CC \u06A9\u0627\u0631\u0628\u0631 \u0631\u0627 \u0628\u0641\u0631\u0633\u062A \u06CC\u0627 \u06CC\u06A9 \u067E\u06CC\u0627\u0645 \u0627\u0632 \u0627\u0648 \u0628\u0647 \u0627\u06CC\u0646\u062C\u0627 \u0641\u0648\u0631\u0648\u0627\u0631\u062F \u06A9\u0646:",
      { kind: "staff_add" },
      "admin:staff:list"
    );
  });
  bot.callbackQuery(/^admin:staff:open:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
    }
    await ctx.answerCallbackQuery();
    await showStaff(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^admin:staff:toggle:(\d+):([a-z_]+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
    }
    const targetId = Number(ctx.match[1]);
    const key = ctx.match[2];
    if (!ADMIN_PERMISSIONS.some((item) => item.key === key))
      return void await ctx.answerCallbackQuery();
    const [admin] = await getDb().select().from(admins).where(eq4(admins.userId, targetId));
    if (!admin)
      return void await ctx.answerCallbackQuery({ text: "\u0627\u062F\u0645\u06CC\u0646 \u067E\u06CC\u062F\u0627 \u0646\u0634\u062F." });
    const permissions = admin.permissions.filter(
      (permission) => ADMIN_PERMISSIONS.some((item) => item.key === permission)
    );
    const updatedPermissions = permissions.includes(key) ? permissions.filter((permission) => permission !== key) : [...permissions, key];
    await updateAdmin(targetId, { permissions: updatedPermissions });
    await recordAdminAction(ctx.from.id, "admin.permission.update", targetId, {
      permission: key,
      enabled: updatedPermissions.includes(key)
    });
    await ctx.answerCallbackQuery({ text: "\u062F\u0633\u062A\u0631\u0633\u06CC \u0630\u062E\u06CC\u0631\u0647 \u0634\u062F." });
    await showStaff(ctx, targetId);
  });
  bot.callbackQuery(/^admin:staff:title:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
    }
    const targetId = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      "\u270F\uFE0F \u0644\u0642\u0628 \u062C\u062F\u06CC\u062F \u0627\u06CC\u0646 \u0627\u062F\u0645\u06CC\u0646 \u0631\u0627 \u0628\u0641\u0631\u0633\u062A (\u06F2 \u062A\u0627 \u06F3\u06F2 \u0646\u0648\u06CC\u0633\u0647):",
      { kind: "title", target: targetId },
      `admin:staff:open:${targetId}`
    );
  });
  bot.callbackQuery(/^admin:staff:rm_ask:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
    }
    const id = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      `\u26A0\uFE0F <b>\u062D\u0630\u0641 \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u062F\u0645\u06CC\u0646</b>
\u0622\u06CC\u0627 \u0645\u0637\u0645\u0626\u0646\u06CC \u06A9\u0647 \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u06CC \u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u062F\u0645\u06CC\u0646 \u06A9\u0627\u0631\u0628\u0631 <code>${id}</code> \u0631\u0627 \u062D\u0630\u0641 \u06A9\u0646\u06CC\u061F`,
      new InlineKeyboard().text("\u{1F5D1} \u0628\u0644\u0647\u060C \u062D\u0630\u0641 \u0634\u0648\u062F", `admin:staff:remove:${id}`).row().text("\u21A9\uFE0F \u0627\u0646\u0635\u0631\u0627\u0641", `admin:staff:open:${id}`)
    );
  });
  bot.callbackQuery(/^admin:staff:remove:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      return void await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
    }
    const id = Number(ctx.match[1]);
    await removeAdmin(id);
    await recordAdminAction(ctx.from.id, "admin.remove", id);
    await ctx.answerCallbackQuery({ text: "\u062F\u0633\u062A\u0631\u0633\u06CC \u0627\u062F\u0645\u06CC\u0646 \u062D\u0630\u0641 \u0634\u062F." });
    await showStaffList(ctx);
    await ctx.api.sendMessage(id, "\u2139\uFE0F \u062F\u0633\u062A\u0631\u0633\u06CC \u0645\u062F\u06CC\u0631\u06CC\u062A\u06CC \u0634\u0645\u0627 \u062F\u0631 \u0631\u0628\u0627\u062A \u0628\u0631\u062F\u0627\u0634\u062A\u0647 \u0634\u062F.").catch((e) => {
      console.error("admin removal notification error:", e);
    });
  });
  bot.callbackQuery(/^admin:staff:add:(\d+)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
      return;
    }
    await beginAddAdmin(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^admin:staff:setup:(\d+):(support|moderator|operator|full|custom)$/, async (ctx) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answerCallbackQuery({ text: "\u26D4\uFE0F \u0641\u0642\u0637 \u0627\u062F\u0645\u06CC\u0646 \u0627\u0635\u0644\u06CC.", show_alert: true });
      return;
    }
    const userId = Number(ctx.match[1]);
    const presetKey = ctx.match[2];
    const preset = ADMIN_PRESETS[presetKey];
    const added = await addAdmin(userId, ctx.from.id);
    await updateAdmin(
      userId,
      added ? { title: preset.title, permissions: preset.permissions } : presetKey === "custom" ? { permissions: [] } : presetKey === "full" ? { permissions: [...ALL_PERMISSION_KEYS] } : { title: preset.title, permissions: preset.permissions }
    );
    await recordAdminAction(ctx.from.id, added ? "admin.add" : "admin.preset.update", userId, {
      preset: presetKey,
      permissions: preset.permissions
    });
    await ctx.answerCallbackQuery({ text: `\u2705 \u0642\u0627\u0644\u0628 \xAB${preset.title}\xBB \u0627\u0639\u0645\u0627\u0644 \u0634\u062F.` });
    await showStaff(ctx, userId);
    if (added) {
      await ctx.api.sendMessage(
        userId,
        `\u{1F6E0} \u0634\u0645\u0627 \u0628\u0647\u200C\u0639\u0646\u0648\u0627\u0646 \xAB${preset.title}\xBB \u0628\u0647 \u062A\u06CC\u0645 \u0645\u062F\u06CC\u0631\u06CC\u062A \u0631\u0628\u0627\u062A \u0627\u0636\u0627\u0641\u0647 \u0634\u062F\u06CC\u062F. \u0628\u0631\u0627\u06CC \u0648\u0631\u0648\u062F \u0628\u0647 \u067E\u0646\u0644\u060C \u062F\u06A9\u0645\u0647\u0654 \xAB\u2699\uFE0F \u062A\u0646\u0638\u06CC\u0645\u0627\u062A\xBB \u0631\u0627 \u0628\u0632\u0646\u06CC\u062F.`
      ).catch((error) => {
        console.error("admin addition notification error:", error);
      });
    }
  });
  bot.callbackQuery("admin:audit", async (ctx) => {
    if (!await permitted(ctx, "audit_view"))
      return;
    await ctx.answerCallbackQuery();
    await showAuditLogs(ctx, "all", 0);
  });
  bot.callbackQuery(/^admin:audit:(all|users|settings|staff):(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "audit_view"))
      return;
    await ctx.answerCallbackQuery();
    await showAuditLogs(ctx, ctx.match[1], Number(ctx.match[2]));
  });
  bot.callbackQuery("admin:health", async (ctx) => {
    if (!await permitted(ctx, "health_view"))
      return;
    await ctx.answerCallbackQuery({ text: "\u062F\u0631 \u062D\u0627\u0644 \u0628\u0631\u0631\u0633\u06CC \u0633\u0631\u0648\u06CC\u0633\u200C\u0647\u0627\u2026" });
    const report = await collectHealthChecks();
    const lines = report.checks.map(({ name, result }) => {
      const icon = result.status === "ok" ? "\u2705" : result.status === "warning" ? "\u26A0\uFE0F" : "\u274C";
      const latency = result.latencyMs === void 0 ? "" : ` \xB7 ${result.latencyMs}ms`;
      return `${icon} <b>${name}:</b> ${escapeHtml(result.detail)}${latency}`;
    });
    lines.push(
      "",
      `\u23F1 \u0632\u0645\u0627\u0646 \u0641\u0639\u0627\u0644\u06CC\u062A \u0646\u0645\u0648\u0646\u0647: ${Math.floor(report.runtime.uptimeSeconds / 3600)} \u0633\u0627\u0639\u062A \u0648 ${Math.floor(report.runtime.uptimeSeconds % 3600 / 60)} \u062F\u0642\u06CC\u0642\u0647`,
      `\u{1F552} \u0622\u062E\u0631\u06CC\u0646 \u0628\u0631\u0631\u0633\u06CC: ${report.runtime.checkedAt}`,
      `\u{1F4E6} \u0646\u0633\u062E\u0647: <code>${escapeHtml(report.runtime.version)}</code>`
    );
    await render(
      ctx,
      `\u{1FA7A} <b>\u0633\u0644\u0627\u0645\u062A \u0633\u0631\u0648\u06CC\u0633\u200C\u0647\u0627</b>

${lines.join("\n")}`,
      new InlineKeyboard().text("\u{1F504} \u0628\u0631\u0631\u0633\u06CC \u062F\u0648\u0628\u0627\u0631\u0647", "admin:health").row().text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings")
    );
  });
  bot.callbackQuery("admin:errors", async (ctx) => {
    if (!await permitted(ctx, "errors_view"))
      return;
    await ctx.answerCallbackQuery();
    await showErrors(ctx, "open", 0);
  });
  bot.callbackQuery(/^admin:err:list:(open|resolved):(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "errors_view"))
      return;
    await ctx.answerCallbackQuery();
    await showErrors(ctx, ctx.match[1], Number(ctx.match[2]));
  });
  bot.callbackQuery(/^admin:error:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "errors_view"))
      return;
    const [row] = await getDb().select().from(operationalErrors).where(eq4(operationalErrors.id, Number(ctx.match[1])));
    if (!row)
      return void await ctx.answerCallbackQuery({ text: "\u062E\u0637\u0627 \u067E\u06CC\u062F\u0627 \u0646\u0634\u062F.", show_alert: true });
    const keyboard = new InlineKeyboard();
    if (!row.resolvedAt) {
      keyboard.text("\u2705 \u0639\u0644\u0627\u0645\u062A\u200C\u06AF\u0630\u0627\u0631\u06CC \u0628\u0647\u200C\u0639\u0646\u0648\u0627\u0646 \u062D\u0644\u200C\u0634\u062F\u0647", `admin:error:resolve:${row.id}`).row();
    }
    keyboard.text("\u2B05\uFE0F \u0641\u0647\u0631\u0633\u062A \u062E\u0637\u0627\u0647\u0627", row.resolvedAt ? "admin:err:list:resolved:0" : "admin:err:list:open:0").text("\u2699\uFE0F \u067E\u0646\u0644", "menu:settings");
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      [
        `\u{1F6A8} <b>\u062C\u0632\u0626\u06CC\u0627\u062A \u062E\u0637\u0627 #${row.id}</b>`,
        `\u25AB\uFE0F \u0645\u0646\u0628\u0639: <code>${escapeHtml(row.source)}</code> \xB7 \u0633\u0637\u062D: <b>${escapeHtml(row.severity)}</b>`,
        `\u25AB\uFE0F \u0648\u0636\u0639\u06CC\u062A: ${row.resolvedAt ? `\u2705 \u062D\u0644\u200C\u0634\u062F\u0647 (${formatFaDateTime(row.resolvedAt)})` : "\u{1F534} \u0628\u0627\u0632"}`,
        `\u25AB\uFE0F \u062A\u0639\u062F\u0627\u062F \u062A\u06A9\u0631\u0627\u0631: <b>${row.occurrences}</b> \u0628\u0627\u0631`,
        `\u25AB\uFE0F \u0627\u0648\u0644\u06CC\u0646 \u0631\u062E\u062F\u0627\u062F: ${formatFaDateTime(row.firstSeenAt)}`,
        `\u25AB\uFE0F \u0622\u062E\u0631\u06CC\u0646 \u0631\u062E\u062F\u0627\u062F: ${formatFaDateTime(row.lastSeenAt)}`,
        "",
        `${escapeHtml(row.message)}`
      ].join("\n"),
      keyboard
    );
  });
  bot.callbackQuery(/^admin:error:resolve:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "errors_view"))
      return;
    const id = Number(ctx.match[1]);
    const rows = await getDb().update(operationalErrors).set({ resolvedAt: /* @__PURE__ */ new Date() }).where(and2(eq4(operationalErrors.id, id), isNull2(operationalErrors.resolvedAt))).returning({ id: operationalErrors.id });
    if (rows.length)
      await recordAdminAction(ctx.from.id, "operational_error.resolve", id);
    await ctx.answerCallbackQuery({ text: rows.length ? "\u2705 \u062D\u0644\u200C\u0634\u062F\u0647 \u062B\u0628\u062A \u0634\u062F." : "\u0642\u0628\u0644\u0627\u064B \u0628\u0633\u062A\u0647 \u0634\u062F\u0647 \u0627\u0633\u062A." });
    await showErrors(ctx, "open", 0);
  });
  bot.callbackQuery("admin:errors:resolve_all", async (ctx) => {
    if (!await permitted(ctx, "errors_view"))
      return;
    const rows = await getDb().update(operationalErrors).set({ resolvedAt: /* @__PURE__ */ new Date() }).where(isNull2(operationalErrors.resolvedAt)).returning({ id: operationalErrors.id });
    if (rows.length > 0) {
      await recordAdminAction(ctx.from.id, "operational_errors.resolve_all", null, {
        resolved: rows.length
      });
    }
    await ctx.answerCallbackQuery({ text: `\u2705 ${rows.length} \u062E\u0637\u0627 \u0628\u0633\u062A\u0647 \u0634\u062F.` });
    await showErrors(ctx, "open", 0);
  });
  bot.callbackQuery("admin:errors:cleanup", async (ctx) => {
    if (!await permitted(ctx, "errors_view"))
      return;
    const deleted = await getDb().delete(operationalErrors).where(lt(operationalErrors.lastSeenAt, sql4`now() - interval '30 days'`)).returning({ id: operationalErrors.id });
    await recordAdminAction(ctx.from.id, "operational_errors.cleanup", null, {
      deleted: deleted.length
    });
    await ctx.answerCallbackQuery({ text: `\u{1F9F9} ${deleted.length} \u062E\u0637\u0627\u06CC \u0642\u062F\u06CC\u0645\u06CC \u067E\u0627\u06A9 \u0634\u062F.` });
    await showErrors(ctx, "open", 0);
  });
  bot.callbackQuery("admin:export", async (ctx) => {
    if (!await permitted(ctx, "export_data"))
      return;
    const keyboard = new InlineKeyboard().text("\u{1F4C4} \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 CSV", "admin:export:users-csv").text("\u{1F9FE} \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 JSON", "admin:export:users-json").row().text("\u{1F4CA} \u0622\u0645\u0627\u0631 \u062A\u062C\u0645\u06CC\u0639\u06CC \u06F3\u06F0 \u0631\u0648\u0632\u0647 JSON", "admin:export:analytics").row().text("\u{1F6E1} \u0631\u0627\u0647\u0646\u0645\u0627\u06CC \u067E\u0634\u062A\u06CC\u0628\u0627\u0646\u200C\u06AF\u06CC\u0631\u06CC", "admin:backup:guide").row().text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      "\u{1F4E4} <b>\u062E\u0631\u0648\u062C\u06CC \u062F\u0627\u062F\u0647\u200C\u0647\u0627 \u0648 \u067E\u0634\u062A\u06CC\u0628\u0627\u0646\u200C\u06AF\u06CC\u0631\u06CC</b>\n\n\u0641\u0627\u06CC\u0644 \u06A9\u0627\u0631\u0628\u0631\u0627\u0646 \u0634\u0646\u0627\u0633\u0647 \u0648 \u0627\u0637\u0644\u0627\u0639\u0627\u062A \u0647\u0648\u06CC\u062A\u06CC \u0645\u0633\u062A\u0642\u06CC\u0645 \u0646\u062F\u0627\u0631\u062F \u0648 \u0634\u0646\u0627\u0633\u0647\u0654 \u0647\u0631 \u06A9\u0627\u0631\u0628\u0631 \u0628\u0627 HMAC \u0646\u0627\u0634\u0646\u0627\u0633\u200C\u0633\u0627\u0632\u06CC \u0645\u06CC\u200C\u0634\u0648\u062F. \u0641\u0627\u06CC\u0644\u200C\u0647\u0627 \u062F\u0631 \u0647\u0645\u06CC\u0646 \u06AF\u0641\u062A\u200C\u0648\u06AF\u0648 \u0628\u0631\u0627\u06CC\u062A \u0627\u0631\u0633\u0627\u0644 \u0645\u06CC\u200C\u0634\u0648\u0646\u062F.",
      keyboard
    );
  });
  bot.callbackQuery(/^admin:export:(users-csv|users-json|analytics)$/, async (ctx) => {
    if (!await permitted(ctx, "export_data"))
      return;
    await ctx.answerCallbackQuery({ text: "\u062F\u0631 \u062D\u0627\u0644 \u0622\u0645\u0627\u062F\u0647\u200C\u0633\u0627\u0632\u06CC \u0641\u0627\u06CC\u0644\u2026" });
    const kind = ctx.match[1];
    const output = await buildAdminExport(kind);
    if (Buffer.byteLength(output.content, "utf8") > 10 * 1024 * 1024) {
      await ctx.reply("\u{1F4E6} \u0641\u0627\u06CC\u0644 \u0627\u0632 \u0633\u0642\u0641 \u06F1\u06F0 \u0645\u06AF\u0627\u0628\u0627\u06CC\u062A \u0628\u06CC\u0634\u062A\u0631 \u0634\u062F\u061B \u062E\u0631\u0648\u062C\u06CC \u0631\u0627 \u0645\u0633\u062A\u0642\u06CC\u0645 \u0627\u0632 Supabase \u062F\u0631\u06CC\u0627\u0641\u062A \u06A9\u0646\u06CC\u062F.");
      return;
    }
    await ctx.api.sendDocument(
      ctx.from.id,
      new InputFile(Buffer.from(output.content, "utf8"), output.filename),
      { caption: `${output.description}${kind.startsWith("users-") ? "\n\u0633\u0642\u0641 \u062E\u0631\u0648\u062C\u06CC: \u06F1\u06F0\u066C\u06F0\u06F0\u06F0 \u06A9\u0627\u0631\u0628\u0631 \u0627\u0648\u0644." : ""}` }
    );
    await recordAdminAction(ctx.from.id, "data.export", null, { kind });
  });
  bot.callbackQuery("admin:backup:guide", async (ctx) => {
    if (!await permitted(ctx, "export_data"))
      return;
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      [
        "\u{1F6E1} <b>\u0631\u0627\u0647\u0646\u0645\u0627\u06CC \u067E\u0634\u062A\u06CC\u0628\u0627\u0646\u200C\u06AF\u06CC\u0631\u06CC \u0648 \u0628\u0627\u0632\u06CC\u0627\u0628\u06CC \u0627\u0645\u0646</b>",
        "",
        "\u06F1) \u062F\u0631 \u062F\u0627\u0634\u0628\u0648\u0631\u062F Supabase \u0627\u0632 \u0628\u062E\u0634 Database \u2192 Backups \u0632\u0645\u0627\u0646\u200C\u0628\u0646\u062F\u06CC \u067E\u0634\u062A\u06CC\u0628\u0627\u0646\u200C\u06AF\u06CC\u0631\u06CC \u062E\u0648\u062F\u06A9\u0627\u0631 \u0631\u0627 \u0628\u0631\u0631\u0633\u06CC \u06A9\u0646\u06CC\u062F.",
        "\u06F2) \u0628\u0631\u0627\u06CC \u062E\u0631\u0648\u062C\u06CC \u06A9\u0627\u0645\u0644 \u062F\u0633\u062A\u06CC\u060C \u0627\u0632 \u0627\u0628\u0632\u0627\u0631 \u0631\u0633\u0645\u06CC <code>pg_dump</code> \u0628\u0627 \u0631\u0634\u062A\u0647 \u0627\u062A\u0635\u0627\u0644 \u0627\u0645\u0646 \u0627\u0633\u062A\u0641\u0627\u062F\u0647 \u06A9\u0646\u06CC\u062F.",
        "\u06F3) \u0641\u0627\u06CC\u0644 \u067E\u0634\u062A\u06CC\u0628\u0627\u0646 \u0631\u0627 \u062F\u0631 \u0641\u0636\u0627\u06CC \u0631\u0645\u0632\u06AF\u0630\u0627\u0631\u06CC\u200C\u0634\u062F\u0647 \u0648 \u062E\u0635\u0648\u0635\u06CC \u0646\u06AF\u0647\u062F\u0627\u0631\u06CC \u06A9\u0646\u06CC\u062F.",
        "\u06F4) \u067E\u06CC\u0634 \u0627\u0632 \u0628\u0627\u0632\u06CC\u0627\u0628\u06CC \u0631\u0648\u06CC \u062F\u06CC\u062A\u0627\u0628\u06CC\u0633 \u0627\u0635\u0644\u06CC\u060C \u0622\u0646 \u0631\u0627 \u0631\u0648\u06CC \u06CC\u06A9 \u0645\u062D\u06CC\u0637 \u0622\u0632\u0645\u0627\u06CC\u0634\u06CC \u062A\u0633\u062A \u06A9\u0646\u06CC\u062F."
      ].join("\n"),
      new InlineKeyboard().text("\u2B05\uFE0F \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u062E\u0631\u0648\u062C\u06CC\u200C\u0647\u0627", "admin:export").text("\u2699\uFE0F \u067E\u0646\u0644", "menu:settings")
    );
  });
  bot.callbackQuery("admin:sticker", async (ctx) => {
    if (!await permitted(ctx, "sticker_manage"))
      return;
    await ctx.answerCallbackQuery();
    await showStickerManager(ctx);
  });
  bot.callbackQuery("admin:sticker:preview", async (ctx) => {
    if (!await permitted(ctx, "sticker_manage"))
      return;
    const current = await getThinkingSticker();
    if (!current) {
      await ctx.answerCallbackQuery({ text: "\u0627\u0633\u062A\u06CC\u06A9\u0631\u06CC \u062A\u0646\u0638\u06CC\u0645 \u0646\u0634\u062F\u0647 \u0627\u0633\u062A." });
      return;
    }
    await ctx.answerCallbackQuery();
    const sent = await ctx.replyWithSticker(current).catch(() => null);
    if (!sent) {
      await ctx.reply("\u26A0\uFE0F \u0641\u0627\u06CC\u0644 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u0642\u0628\u0644\u06CC \u062F\u06CC\u06AF\u0631 \u0645\u0639\u062A\u0628\u0631 \u0646\u06CC\u0633\u062A\u061B \u0644\u0637\u0641\u0627\u064B \u0627\u0633\u062A\u06CC\u06A9\u0631 \u062C\u062F\u06CC\u062F\u06CC \u062A\u0646\u0638\u06CC\u0645 \u06A9\u0646 \u06CC\u0627 \u0622\u0646 \u0631\u0627 \u0628\u0627\u0632\u0646\u0634\u0627\u0646\u06CC \u06A9\u0646.");
    }
  });
  bot.callbackQuery("admin:sticker:set", async (ctx) => {
    if (!await permitted(ctx, "sticker_manage"))
      return;
    const uid = ctx.from.id;
    await clearMode(uid);
    await setPendingSticker(uid);
    await ctx.answerCallbackQuery();
    await render(
      ctx,
      "\u{1F39E} <b>\u062A\u063A\u06CC\u06CC\u0631 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u067E\u0631\u062F\u0627\u0632\u0634</b>\n\u0627\u0644\u0627\u0646 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u0645\u0648\u0631\u062F\u0646\u0638\u0631\u062A \u0631\u0627 \u062F\u0631 \u0647\u0645\u06CC\u0646 \u0686\u062A \u0627\u0631\u0633\u0627\u0644 \u06A9\u0646:",
      new InlineKeyboard().text("\u274C \u0627\u0646\u0635\u0631\u0627\u0641", "admin:sticker:cancel")
    );
  });
  bot.callbackQuery("admin:sticker:cancel", async (ctx) => {
    if (!await permitted(ctx, "sticker_manage"))
      return;
    await takePendingSticker(ctx.from.id);
    await ctx.answerCallbackQuery({ text: "\u0644\u063A\u0648 \u0634\u062F" });
    await showStickerManager(ctx);
  });
  bot.callbackQuery("admin:sticker:reset", async (ctx) => {
    if (!await permitted(ctx, "sticker_manage"))
      return;
    await takePendingSticker(ctx.from.id);
    await clearThinkingSticker();
    await recordAdminAction(ctx.from.id, "sticker.reset");
    await ctx.answerCallbackQuery({ text: "\u2705 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u0628\u0647 \u{1F50E} \u0628\u0627\u0632\u0646\u0634\u0627\u0646\u06CC \u0634\u062F." });
    await showStickerManager(ctx);
  });
  bot.on("message:sticker", async (ctx, next) => {
    const mode = await getMode(ctx.from.id);
    if (mode === "media_stickers" || mode === "media_video_note") {
      await takePendingSticker(ctx.from.id).catch(() => {
      });
      return next();
    }
    if (!await takePendingSticker(ctx.from.id))
      return next();
    if (!await hasAdminPermission(ctx.from.id, "sticker_manage"))
      return;
    await setThinkingSticker(ctx.message.sticker.file_id);
    await recordAdminAction(ctx.from.id, "sticker.update");
    await ctx.reply("\u2705 \u0627\u0633\u062A\u06CC\u06A9\u0631 \u067E\u0631\u062F\u0627\u0632\u0634 \u062C\u062F\u06CC\u062F \u0628\u0627 \u0645\u0648\u0641\u0642\u06CC\u062A \u0630\u062E\u06CC\u0631\u0647 \u0634\u062F.");
    await showStickerManager(ctx);
  });
  bot.callbackQuery("admin:maintenance", async (ctx) => {
    if (!await permitted(ctx, "maintenance_manage"))
      return;
    await ctx.answerCallbackQuery();
    await showMaintenance(ctx);
  });
  bot.callbackQuery("admin:maintenance:toggle", async (ctx) => {
    if (!await permitted(ctx, "maintenance_manage"))
      return;
    const nextState = !await getMaintenanceMode();
    await setMaintenanceMode(nextState);
    await recordAdminAction(ctx.from.id, "maintenance.toggle", null, { enabled: nextState });
    await ctx.answerCallbackQuery({
      text: nextState ? "\u{1F534} \u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A \u0641\u0639\u0627\u0644 \u0634\u062F." : "\u{1F7E2} \u062D\u0627\u0644\u062A \u062A\u0639\u0645\u06CC\u0631\u0627\u062A \u063A\u06CC\u0631\u0641\u0639\u0627\u0644 \u0634\u062F."
    });
    await showMaintenance(ctx);
  });
  bot.callbackQuery("admin:features", async (ctx) => {
    if (!await permitted(ctx, "features_manage"))
      return;
    await ctx.answerCallbackQuery();
    await showFeatures(ctx);
  });
  bot.callbackQuery("admin:features:enable_all", async (ctx) => {
    if (!await permitted(ctx, "features_manage"))
      return;
    await enableAllFeatures();
    await recordAdminAction(ctx.from.id, "feature.enable_all");
    await ctx.answerCallbackQuery({ text: "\u2705 \u0647\u0645\u0647\u0654 \u0642\u0627\u0628\u0644\u06CC\u062A\u200C\u0647\u0627 \u0641\u0639\u0627\u0644 \u0634\u062F\u0646\u062F." });
    await showFeatures(ctx);
  });
  bot.callbackQuery(/^admin:feature:([a-z]+)$/, async (ctx) => {
    if (!await permitted(ctx, "features_manage"))
      return;
    const feature = MANAGED_FEATURES.find((item) => item.key === ctx.match[1]);
    if (!feature)
      return void await ctx.answerCallbackQuery();
    const enabled = !await isFeatureEnabled(feature.key);
    await setFeatureEnabled(feature.key, enabled);
    await recordAdminAction(ctx.from.id, "feature.toggle", null, {
      feature: feature.key,
      enabled
    });
    await ctx.answerCallbackQuery({
      text: enabled ? `\u2705 \xAB${feature.label}\xBB \u0641\u0639\u0627\u0644 \u0634\u062F.` : `\u23F8 \xAB${feature.label}\xBB \u0645\u062A\u0648\u0642\u0641 \u0634\u062F.`
    });
    await showFeatures(ctx);
  });
  bot.callbackQuery("admin:rate", async (ctx) => {
    if (!await permitted(ctx, "rate_limit_manage"))
      return;
    await ctx.answerCallbackQuery();
    await showRateLimit(ctx);
  });
  bot.callbackQuery(/^admin:rate:preset:(\d+):(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "rate_limit_manage"))
      return;
    const settings = { limit: Number(ctx.match[1]), windowSeconds: Number(ctx.match[2]) };
    await setAdminRateLimit(settings);
    await recordAdminAction(ctx.from.id, "rate_limit.update", null, settings);
    await ctx.answerCallbackQuery({
      text: `\u2705 \u0645\u062D\u062F\u0648\u062F\u06CC\u062A \u0628\u0647 ${settings.limit} \u062F\u0631 ${settings.windowSeconds} \u062B\u0627\u0646\u06CC\u0647 \u062A\u063A\u06CC\u06CC\u0631 \u06A9\u0631\u062F.`
    });
    await showRateLimit(ctx);
  });
  bot.callbackQuery("admin:rate:set", async (ctx) => {
    if (!await permitted(ctx, "rate_limit_manage"))
      return;
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      "\u23F1 \u062A\u0639\u062F\u0627\u062F \u0645\u062C\u0627\u0632 \u067E\u06CC\u0627\u0645 \u0648 \u0637\u0648\u0644 \u0628\u0627\u0632\u0647 (\u0628\u0647 \u062B\u0627\u0646\u06CC\u0647) \u0631\u0627 \u0628\u0641\u0631\u0633\u062A\u061B \u0646\u0645\u0648\u0646\u0647: <code>10 5</code>",
      { kind: "rate" },
      "admin:rate"
    );
  });
  bot.callbackQuery("admin:feedback", async (ctx) => {
    if (!await permitted(ctx, "feedback_manage"))
      return;
    await ctx.answerCallbackQuery();
    await showFeedback(ctx, "pending", 0);
  });
  bot.callbackQuery(/^admin:fb:list:(pending|resolved):(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "feedback_manage"))
      return;
    await ctx.answerCallbackQuery();
    await showFeedback(ctx, ctx.match[1], Number(ctx.match[2]));
  });
  bot.callbackQuery(/^admin:feedback:item:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "feedback_manage"))
      return;
    await ctx.answerCallbackQuery();
    await showFeedbackItem(ctx, Number(ctx.match[1]));
  });
  bot.callbackQuery(/^admin:fb:user:(\d+):(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "users_view"))
      return;
    await ctx.answerCallbackQuery();
    await showUser(ctx, Number(ctx.match[1]), `admin:feedback:item:${ctx.match[2]}`);
  });
  bot.callbackQuery(/^admin:fb:reply:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "feedback_manage"))
      return;
    const id = Number(ctx.match[1]);
    await ctx.answerCallbackQuery();
    await promptInput(
      ctx,
      `\u{1F4AC} \u067E\u0627\u0633\u062E \u062E\u0648\u062F \u0628\u0647 \u0628\u0627\u0632\u062E\u0648\u0631\u062F <code>#${id}</code> \u0631\u0627 \u0628\u0646\u0648\u06CC\u0633 (\u0645\u0633\u062A\u0642\u06CC\u0645\u0627\u064B \u0628\u0631\u0627\u06CC \u06A9\u0627\u0631\u0628\u0631 \u0627\u0631\u0633\u0627\u0644 \u0645\u06CC\u200C\u0634\u0648\u062F \u0648 \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u0628\u0633\u062A\u0647 \u062E\u0648\u0627\u0647\u062F \u0634\u062F):`,
      { kind: "feedback_reply", target: id },
      `admin:feedback:item:${id}`
    );
  });
  bot.callbackQuery(/^admin:feedback:close:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "feedback_manage"))
      return;
    const id = Number(ctx.match[1]);
    const rows = await getDb().update(feedback).set({ status: "resolved", handledBy: ctx.from.id, handledAt: /* @__PURE__ */ new Date() }).where(and2(eq4(feedback.id, id), eq4(feedback.status, "pending"))).returning({ id: feedback.id });
    if (rows.length)
      await recordAdminAction(ctx.from.id, "feedback.resolve", id);
    await ctx.answerCallbackQuery({ text: rows.length ? "\u2705 \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u0628\u0633\u062A\u0647 \u0634\u062F." : "\u0642\u0628\u0644\u0627\u064B \u0628\u0633\u062A\u0647 \u0634\u062F\u0647 \u0627\u0633\u062A." });
    await showFeedback(ctx, "pending", 0);
  });
  bot.callbackQuery(/^admin:fb:reopen:(\d+)$/, async (ctx) => {
    if (!await permitted(ctx, "feedback_manage"))
      return;
    const id = Number(ctx.match[1]);
    const rows = await getDb().update(feedback).set({ status: "pending", handledBy: null, handledAt: null }).where(and2(eq4(feedback.id, id), eq4(feedback.status, "resolved"))).returning({ id: feedback.id });
    if (rows.length)
      await recordAdminAction(ctx.from.id, "feedback.reopen", id);
    await ctx.answerCallbackQuery({ text: "\u21A9\uFE0F \u0628\u0627\u0632\u062E\u0648\u0631\u062F \u0645\u062C\u062F\u062F\u0627\u064B \u0628\u0627\u0632 \u0634\u062F." });
    await showFeedbackItem(ctx, id);
  });
}
export {
  BTN,
  clearAdminRuntimeCache,
  mainMenu,
  registerAdminPanel,
  setDbForTests,
  setRedisForTests
};
