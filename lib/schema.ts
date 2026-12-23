import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// همه‌ی ستون‌های زمانی با timezone ذخیره می‌شوند (timestamptz)
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const users = pgTable("users", {
  telegramId: bigint("telegram_id", { mode: "number" }).primaryKey(),
  username: text("username"),
  firstName: text("first_name"),
  language: text("language"),
  proUntil: ts("pro_until"),
  isBanned: boolean("is_banned").default(false).notNull(),
  banUntil: ts("ban_until"),
  createdAt: ts("created_at").defaultNow().notNull(),
  lastSeenAt: ts("last_seen_at").defaultNow().notNull(),
});


export const bans = pgTable("bans", {
  id: serial("id").primaryKey(),
  userId: bigint("user_id", { mode: "number" })
    .notNull()
    .references(() => users.telegramId, { onDelete: "cascade" }),
  reason: text("reason"),
  bannedBy: text("banned_by").default("admin").notNull(),
  bannedAt: ts("banned_at").defaultNow().notNull(),
  banUntil: ts("ban_until"),
  unbannedAt: ts("unbanned_at"),
});

export const quotas = pgTable(
  "quotas",
  {
    userId: bigint("user_id", { mode: "number" })
      .notNull()
      .references(() => users.telegramId, { onDelete: "cascade" }),
    feature: text("feature").notNull(),
    day: text("day").notNull(),
    used: integer("used").default(0).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.feature, t.day] }),
  })
);

export const cache = pgTable("cache", {
  key: text("key").primaryKey(),
  data: jsonb("data").notNull(),
  updatedAt: ts("updated_at").defaultNow().notNull(),
});

export const voiceJobs = pgTable(
  "voice_jobs",
  {
    id: serial("id").primaryKey(),
    userId: bigint("user_id", { mode: "number" })
      .notNull()
      .references(() => users.telegramId, { onDelete: "cascade" }),
    chatId: bigint("chat_id", { mode: "number" }).notNull(),
    messageId: integer("message_id").notNull(),
    fileUniqueId: text("file_unique_id").notNull(),
    declaredSec: integer("declared_sec").notNull(),
    billedSec: integer("billed_sec"),
    status: text("status").default("processing").notNull(),
    chargedCost: integer("charged_cost").default(0).notNull(),
    chargedDay: text("charged_day"),
    createdAt: ts("created_at").defaultNow().notNull(),
    finishedAt: ts("finished_at"),
  },
  (t) => ({
    // ضد تکرار وبهوک تلگرام
    uniqMsg: uniqueIndex("voice_jobs_chat_msg_uq").on(t.chatId, t.messageId),
    // هر کاربر حداکثر یک job در حال پردازش
    oneActive: uniqueIndex("voice_jobs_one_active_uq")
      .on(t.userId)
      .where(sql`status = 'processing'`),
    byUser: index("voice_jobs_user_idx").on(t.userId, t.createdAt),
  })
);

export const admins = pgTable("admins", {
  userId: bigint("user_id", { mode: "number" }).primaryKey(),
  addedBy: bigint("added_by", { mode: "number" }).notNull(),
  title: text("title"),
  permissions: jsonb("permissions").$type<string[]>().default([]).notNull(),
  createdAt: ts("created_at").defaultNow().notNull(),
});

export const adminAuditLogs = pgTable(
  "admin_audit_logs",
  {
    id: serial("id").primaryKey(),
    actorId: bigint("actor_id", { mode: "number" }).notNull(),
    action: text("action").notNull(),
    targetId: bigint("target_id", { mode: "number" }),
    details: jsonb("details").$type<Record<string, unknown>>().default(sql`'{}'::jsonb`).notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => ({
    byActor: index("admin_audit_actor_idx").on(t.actorId, t.createdAt),
    byCreated: index("admin_audit_created_idx").on(t.createdAt),
  })
);

export const feedback = pgTable(
  "feedback",
  {
    id: serial("id").primaryKey(),
    userId: bigint("user_id", { mode: "number" })
      .notNull()
      .references(() => users.telegramId, { onDelete: "cascade" }),
    message: text("message").notNull(),
    status: text("status").default("pending").notNull(),
    handledBy: bigint("handled_by", { mode: "number" }),
    handledAt: ts("handled_at"),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => ({ byStatus: index("feedback_status_idx").on(t.status, t.id) })
);

export const operationalErrors = pgTable(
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
    resolvedAt: ts("resolved_at"),
  },
  (t) => ({
    byLastSeen: index("operational_errors_last_seen_idx").on(t.lastSeenAt),
    bySource: index("operational_errors_source_idx").on(t.source, t.lastSeenAt),
  })
);


// آپدیت‌های پردازش‌شده‌ی تلگرام؛ برای جلوگیری از پردازش تکراری
export const processedUpdates = pgTable(
  "processed_updates",
  {
    updateId: bigint("update_id", { mode: "number" }).primaryKey(),
    createdAt: ts("created_at").defaultNow().notNull(),
  },
  (t) => ({
    byCreated: index("processed_updates_created_idx").on(t.createdAt),
  })
);

// لاک و تاریخچهٔ کارهای تبدیل رسانه (ضد تکرار وبهوک + پایش)
export const mediaJobs = pgTable(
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
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => ({
    // هر پیام فقط یک بار پردازش می‌شود
    uniqMsg: uniqueIndex("media_jobs_chat_msg_uq").on(t.chatId, t.messageId),
    byStatus: index("media_jobs_status_idx").on(t.status, t.expiresAt),
  })
);

// کش فایل‌های صوتی تلگرام (file_id) برای ارسال زیر نیم‌ثانیه در درخواست‌های بعدی
export const musicCache = pgTable(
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
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    byYoutubeId: index("music_cache_yt_idx").on(t.youtubeId),
    byTrack: index("music_cache_track_idx").on(t.title, t.artist),
  })
);

// کش ویدیوهای اینستاگرام/تیک‌تاک (file_id تلگرام) — پست‌ها می‌توانند چندرسانه‌ای باشند
export const downloaderCache = pgTable(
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
    items: jsonb("items").$type<DownloadedCacheItemRow[]>().notNull(),
    hitCount: integer("hit_count").default(1).notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
    updatedAt: ts("updated_at").defaultNow().notNull(),
  },
  (t) => ({
    byMediaId: index("downloader_cache_media_idx").on(t.platform, t.mediaId),
  })
);

export type DownloadedCacheItemRow = {
  type: "video" | "photo";
  fileId: string;
  width?: number;
  height?: number;
};

// Durable, per-recipient queue for individual news alerts.
export const newsDeliveryQueue = pgTable("news_delivery_queue", {
  userId: bigint("user_id", { mode: "number" }).notNull(),
  storyId: text("story_id").notNull(),
  story: jsonb("story").notNull(),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  availableAt: ts("available_at").notNull().defaultNow(),
  leaseUntil: ts("lease_until"),
  leaseToken: text("lease_token"),
  createdAt: ts("created_at").notNull().defaultNow(),
  finishedAt: ts("finished_at"),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.storyId] }),
  pending: index("news_delivery_pending_idx").on(t.status, t.availableAt, t.createdAt),
  lease: index("news_delivery_lease_idx").on(t.leaseUntil).where(sql`${t.status} = 'sending'`),
}));

/** هویت یک ضبط مشخص؛ مسترها و فایل‌های تحویلی به آن وصل‌اند. */
export const musicTracks = pgTable("music_tracks", {
  id: serial("id").primaryKey(),
  isrc: text("isrc"),
  spotifyId: text("spotify_id"),
  acoustid: text("acoustid"),
  title: text("title").notNull(),
  artist: text("artist").notNull(),
  /** عنوان نرمال‌شده؛ فقط برای پیدا کردن نامزدها — تصمیم نهایی با matchesRecording است */
  titleKey: text("title_key").notNull(),
  durationSec: integer("duration_sec").notNull(),
  createdAt: ts("created_at").defaultNow().notNull(),
}, (t) => ({
  byIsrc: uniqueIndex("music_tracks_isrc_idx").on(t.isrc).where(sql`${t.isrc} IS NOT NULL`),
  bySpotify: uniqueIndex("music_tracks_spotify_idx").on(t.spotifyId).where(sql`${t.spotifyId} IS NOT NULL`),
  byTitleKey: index("music_tracks_title_key_idx").on(t.titleKey),
}));

/** فایل lossless که هر سه لایهٔ تأیید را گذرانده؛ ردیف بدون تأیید وجود ندارد. */
export const musicMasters = pgTable("music_masters", {
  id: serial("id").primaryKey(),
  trackId: integer("track_id").notNull().references(() => musicTracks.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  sourceRef: text("source_ref"),
  codec: text("codec").notNull(),
  sampleRate: integer("sample_rate").notNull(),
  bitDepth: integer("bit_depth").notNull(),
  measuredKbps: integer("measured_kbps").notNull(),
  spectralVerdict: text("spectral_verdict").notNull(),
  spectralCutoffHz: integer("spectral_cutoff_hz"),
  spectralDropDb: real("spectral_drop_db").notNull(),
  identityCheck: text("identity_check").notNull(),
  objectKey: text("object_key").notNull(),
  licenseUrl: text("license_url"),
  attribution: text("attribution"),
  verifiedAt: ts("verified_at").defaultNow().notNull(),
}, (t) => ({
  byObjectKey: uniqueIndex("music_masters_object_key_idx").on(t.objectKey),
  byTrack: index("music_masters_track_idx").on(t.trackId),
}));

export const musicDeliveries = pgTable("music_deliveries", {
  id: serial("id").primaryKey(),
  trackId: integer("track_id").notNull().references(() => musicTracks.id, { onDelete: "cascade" }),
  masterId: integer("master_id").notNull().references(() => musicMasters.id, { onDelete: "cascade" }),
  format: text("format").notNull(),
  measuredKbps: integer("measured_kbps").notNull(),
  objectKey: text("object_key").notNull(),
  /** بعد از اولین ارسال پر می‌شود */
  telegramFileId: text("telegram_file_id"),
  createdAt: ts("created_at").defaultNow().notNull(),
}, (t) => ({
  byMaster: uniqueIndex("music_deliveries_master_format_idx").on(t.masterId, t.format),
  byTrack: index("music_deliveries_track_idx").on(t.trackId),
}));

/** آهنگ‌هایی که کاربران خواسته‌اند ولی هنوز مستر ندارند. */
export const musicUpgradeQueue = pgTable("music_upgrade_queue", {
  identityKey: text("identity_key").primaryKey(),
  title: text("title").notNull(),
  artist: text("artist").notNull(),
  isrc: text("isrc"),
  spotifyId: text("spotify_id"),
  durationSec: integer("duration_sec"),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  requestCount: integer("request_count").notNull().default(1),
  nextAttemptAt: ts("next_attempt_at").defaultNow().notNull(),
  leaseUntil: ts("lease_until"),
  lastError: text("last_error"),
  createdAt: ts("created_at").defaultNow().notNull(),
  updatedAt: ts("updated_at").defaultNow().notNull(),
}, (t) => ({
  pending: index("music_upgrade_queue_pending_idx").on(t.status, t.nextAttemptAt),
}));
