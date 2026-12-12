-- کش ویدیوهای اینستاگرام و تیک‌تاک (file_id تلگرام)
-- اعمال: در Supabase SQL Editor اجرا شود (یا drizzle-kit push)
CREATE TABLE IF NOT EXISTS "downloader_cache" (
  "cache_key" text PRIMARY KEY,
  "platform" text NOT NULL,
  "media_id" text NOT NULL,
  "author" text,
  "caption" text,
  "duration_sec" integer,
  "cover_url" text,
  "provider" text,
  "items" jsonb NOT NULL,
  "hit_count" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "downloader_cache_media_idx"
  ON "downloader_cache" ("platform", "media_id");
