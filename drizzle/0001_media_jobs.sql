-- جدول قفل و تاریخچهٔ تبدیل رسانه (ضد تکرار وبهوک + پایش کارهای رهاشده)
-- اعمال: در Supabase SQL Editor اجرا شود (یا drizzle-kit push)
CREATE TABLE IF NOT EXISTS "media_jobs" (
  "id" serial PRIMARY KEY,
  "user_id" bigint NOT NULL,
  "chat_id" bigint NOT NULL,
  "message_id" integer NOT NULL,
  "kind" text NOT NULL,
  "status" text DEFAULT 'processing' NOT NULL,
  "duration_ms" integer,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL
);

-- هر پیام تلگرام فقط یک بار پردازش می‌شود (ضد تکرار وبهوک)
CREATE UNIQUE INDEX IF NOT EXISTS "media_jobs_chat_msg_uq"
  ON "media_jobs" ("chat_id", "message_id");

-- housekeeping: پیدا کردن قفل‌های رهاشده
CREATE INDEX IF NOT EXISTS "media_jobs_status_idx"
  ON "media_jobs" ("status", "expires_at");
