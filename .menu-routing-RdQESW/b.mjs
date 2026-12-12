var __defProp = Object.defineProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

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

// lib/updateTrace.ts
import { eq } from "drizzle-orm";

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

// lib/updateTrace.ts
var ENABLED = () => process.env.TRACE_UPDATES === "1";
var EVENT_KEY = "trace:last_events";
var MAX_EVENTS = 80;
async function traceEvent(name, detail) {
  if (!ENABLED())
    return;
  try {
    const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, EVENT_KEY));
    const previous = row?.data?.value;
    const list = Array.isArray(previous) ? previous : [];
    const next = [{ at: (/* @__PURE__ */ new Date()).toISOString(), name, detail }, ...list].slice(0, MAX_EVENTS);
    await getDb().insert(cache).values({ key: EVENT_KEY, data: { value: next } }).onConflictDoUpdate({
      target: cache.key,
      set: { data: { value: next }, updatedAt: /* @__PURE__ */ new Date() }
    });
  } catch {
  }
}

// lib/adminPanel.ts
import { and as and2, count as count3, desc as desc3, eq as eq5, gt as gt2, ilike, inArray, isNotNull as isNotNull2, isNull as isNull2, lt, or, sql as sql4 } from "drizzle-orm";
import { GrammyError, InlineKeyboard, InputFile } from "grammy";

// lib/admins.ts
import { and, count, desc, eq as eq2, gt, isNotNull, isNull, lte, sql as sql2 } from "drizzle-orm";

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
  const [row] = await getDb().select({ title: admins.title, permissions: admins.permissions }).from(admins).where(eq2(admins.userId, id));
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
var PERM_LABEL_MAP = new Map(ADMIN_PERMISSIONS.map((p) => [p.key, p.label]));
var pendingKey = (id) => `pending_sticker:${id}`;
async function takePendingSticker(userId) {
  const rows = await getDb().delete(cache).where(eq2(cache.key, pendingKey(userId))).returning({ key: cache.key });
  return rows.length > 0;
}
var adminInputKey = (id) => `admin_input:${id}`;
async function clearAdminInput(userId) {
  await getDb().delete(cache).where(eq2(cache.key, adminInputKey(userId)));
}

// lib/adminControls.ts
import { eq as eq3 } from "drizzle-orm";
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
function clearAdminRuntimeCache() {
  runtimeCache.clear();
}
async function getSetting(key, fallback, ttlMs = SETTINGS_CACHE_MS) {
  const cached = runtimeCache.get(key);
  if (cached && cached.expiresAt > Date.now())
    return cached.value;
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq3(cache.key, key));
  const value = row?.data?.value ?? fallback;
  runtimeCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}
async function getMaintenanceMode() {
  return getSetting("admin:maintenance", false);
}
async function isFeatureEnabled(feature) {
  return getSetting(`admin:feature:${feature}`, true);
}
async function getAllFeatureStates() {
  return Promise.all(
    MANAGED_FEATURES.map(async (feature) => ({
      ...feature,
      enabled: await isFeatureEnabled(feature.key)
    }))
  );
}

// lib/mode.ts
import { eq as eq4 } from "drizzle-orm";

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

// lib/adminPanel.ts
var HTML = { parse_mode: "HTML" };
var BACK = new InlineKeyboard().text("\u{1F519} \u0628\u0627\u0632\u06AF\u0634\u062A \u0628\u0647 \u067E\u0646\u0644", "menu:settings");
var ALL_MENU_BUTTONS = new Set(Object.values(BTN));
var escapeHtml = (value) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function fromId(ctx) {
  if (!ctx.from)
    throw new Error("Telegram user is required for admin interaction");
  return ctx.from.id;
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
async function clearTransientAdminStates(userId) {
  await Promise.all([clearAdminInput(userId), takePendingSticker(userId)]).catch(() => {
  });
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
async function safePanelQuery(label2, fallback, work) {
  try {
    return await work();
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    await traceEvent("settings:query-failed", `${label2} :: ${detail}`);
    console.error(`adminPanel ${label2} failed:`, detail);
    return fallback;
  }
}
async function showSettings(ctx) {
  const id = fromId(ctx);
  await clearTransientAdminStates(id);
  const profile = await safePanelQuery(
    "profile",
    null,
    () => getAdminProfile(id)
  );
  await traceEvent(
    "settings:profile",
    `id=${id} isAdmin=${profile?.isAdmin} perms=${profile?.permissions.size ?? 0}`
  );
  if (!profile || !profile.isAdmin) {
    await ctx.reply(NOT_ADMIN_HINT(id));
    return;
  }
  const db = getDb();
  const canStats = profile.permissions.has("dashboard") || profile.permissions.has("users_view");
  const canFb = profile.permissions.has("feedback_manage") || profile.permissions.has("dashboard");
  const canErr = profile.permissions.has("errors_view") || profile.permissions.has("dashboard");
  const [maintenance, features, totalUsers, activeUsers, pendingFb, openErrs] = await Promise.all([
    safePanelQuery("maintenance", false, () => getMaintenanceMode()),
    safePanelQuery(
      "features",
      [],
      () => getAllFeatureStates()
    ),
    canStats ? safePanelQuery(
      "totalUsers",
      null,
      () => db.select({ value: count3() }).from(users).then((r) => r[0]?.value ?? 0)
    ) : Promise.resolve(null),
    canStats ? safePanelQuery(
      "activeUsers",
      null,
      () => db.select({ value: count3() }).from(users).where(gt2(users.lastSeenAt, sql4`now() - interval '24 hours'`)).then((r) => r[0]?.value ?? 0)
    ) : Promise.resolve(null),
    canFb ? safePanelQuery(
      "pendingFeedback",
      0,
      () => db.select({ value: count3() }).from(feedback).where(eq5(feedback.status, "pending")).then((r) => r[0]?.value ?? 0)
    ) : Promise.resolve(0),
    canErr ? safePanelQuery(
      "openErrors",
      0,
      () => db.select({ value: count3() }).from(operationalErrors).where(isNull2(operationalErrors.resolvedAt)).then((r) => r[0]?.value ?? 0)
    ) : Promise.resolve(0)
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
  const keyboard = await safePanelQuery(
    "keyboard",
    null,
    async () => settingsKeyboard(profile.permissions, profile.isOwner, {
      maintenance,
      disabledFeatures: pausedFeatures.length,
      pendingFeedback: pendingFb,
      openErrors: openErrs
    })
  );
  const text2 = lines.join("\n");
  await traceEvent("settings:render", `id=${id} kb=${keyboard ? "yes" : "no"} len=${text2.length}`);
  try {
    await render(ctx, text2, keyboard ?? new InlineKeyboard().text("\u{1F3E0} \u0645\u0646\u0648\u06CC \u0627\u0635\u0644\u06CC", "menu:home"));
    await traceEvent("settings:rendered", `id=${id}`);
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    await traceEvent("settings:render-FAILED", `id=${id} :: ${detail}`);
    await ctx.reply("\u2699\uFE0F \u067E\u0646\u0644 \u0645\u062F\u06CC\u0631\u06CC\u062A \u0631\u0628\u0627\u062A\n(\u0646\u0645\u0627\u06CC\u0634 \u06A9\u0627\u0645\u0644 \u067E\u0646\u0644 \u0645\u0645\u06A9\u0646 \u0646\u0634\u062F\u061B \u062E\u0637\u0627 \u062B\u0628\u062A \u0634\u062F.)", {
      reply_markup: new InlineKeyboard().text("\u{1F504} \u062A\u0644\u0627\u0634 \u062F\u0648\u0628\u0627\u0631\u0647", "menu:settings")
    }).catch(() => {
    });
    throw err;
  }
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
var NOT_ADMIN_HINT = (uid) => adminAccessDiagnosis(uid);
async function openAdminPanel(ctx) {
  const uid = fromId(ctx);
  await traceEvent("open:start", `uid=${uid}`);
  try {
    await clearTransientAdminStates(uid);
    await traceEvent("open:cleared", `uid=${uid}`);
    await showSettings(ctx);
    await traceEvent("open:done", `uid=${uid}`);
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    await traceEvent("open:FAILED", `uid=${uid} :: ${detail}`);
    throw err;
  }
}
export {
  BTN,
  clearAdminRuntimeCache,
  openAdminPanel,
  setDbForTests,
  setRedisForTests
};
