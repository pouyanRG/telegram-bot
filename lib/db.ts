import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema";

type DbInstance = ReturnType<typeof createDb>;
let _db: DbInstance | null = null;

// با max=1 همه‌ی کوئری‌ها پشت هم صف می‌شدند؛ پیش‌فرض ۳ (با DB_POOL_MAX عوض می‌شود)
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
    connect_timeout: 10, // اگر اتصال گیر کرد، بعد از ۱۰ ثانیه خطا بده
    idle_timeout: 20,
    // چرا این‌ها لازم‌اند: بدون سقف زمانی، اگر سرور پاسخ ندهد (قفل، صف
    // pooler، فریز شدنِ تابع سرورلس) آن promise هرگز settle نمی‌شود،
    // Promise.all هرگز تمام نمی‌شود و کاربر سکوت مطلق می‌بیند — بدون
    // هیچ خطایی در هیچ لاگی. این‌ها از طریق پارامترهای اتصال به سشن
    // پستگرس فرستاده می‌شوند (پشتیبانی‌شده توسط postgres.js) و تضمین
    // می‌کنند هر کوئری دیر یا زود با خطا برگردد.
    connection: {
      statement_timeout: 8000,
      lock_timeout: 4000,
      idle_in_transaction_session_timeout: 10000,
      application_name: "telegram-bot",
    },
  });
  return drizzle(client, { schema });
}

export function getDb(): DbInstance {
  return (_db ??= createDb());
}

/** فقط برای تست‌های خودکار */
export function setDbForTests(db: DbInstance | null) {
  _db = db;
}