/**
 * ثبت موقت آپدیت‌های ورودی برای عیب‌یابی «دکمه هیچ جوابی نمی‌دهد».
 *
 * چرا لازم است: در حالت ack-first هیچ لاگی از آپدیت نمی‌ماند و نمی‌شود
 * فهمید تلگرام واقعاً چه متنی می‌فرستد (چه رسیدی، با چه کاراکترهایی).
 *
 * این ماژول فقط وقتی TRACE_UPDATES=1 باشد می‌نویسد و حداکثر ۵۰ رکورد
 * آخر را نگه می‌دارد؛ در محیط عادی هیچ هزینه‌ای ندارد.
 */
import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { cache } from "./schema";

const ENABLED = () => process.env.TRACE_UPDATES === "1";
export const MAX_RECORDS = 50;

export type TracedUpdate = {
  at: string;
  updateId: number;
  kind: "callback" | "text" | "command" | "other";
  /** متن دقیق */
  text?: string;
  /** کدهای کاراکتری؛ برای دیدن نویسه‌های نامرئی مثل U+FE0F */
  textCodes?: number[];
  callbackData?: string;
  chatType?: string;
  fromId?: number;
  /** پیام‌های خطای مسیر پردازش، به ترتیب */
  notes?: string[];
};

/** کدهای کاراکتری رشته (برای دیدن نویسه‌های نامرئی مثل U+FE0F) */
export function charCodes(value: string): number[] {
  return [...value].map((ch) => ch.codePointAt(0) ?? 0);
}

const KEY = "trace:last_updates";
const EVENT_KEY = "trace:last_events";
export const MAX_EVENTS = 80;

/**
 * ثبت یک رویداد مسیر (نه آپدیت) — برای دیدن اینکه دقیقاً کدام مرحله از
 * پنل اجرا شد و کدام شکست خورد. فقط با TRACE_UPDATES=1.
 */
export async function traceEvent(name: string, detail?: string): Promise<void> {
  if (!ENABLED()) return;
  try {
    const [row] = await getDb()
      .select({ data: cache.data })
      .from(cache)
      .where(eq(cache.key, EVENT_KEY));
    const previous = (row?.data as { value?: unknown[] } | undefined)?.value;
    const list = Array.isArray(previous) ? previous : [];
    const next = [{ at: new Date().toISOString(), name, detail }, ...list].slice(0, MAX_EVENTS);
    await getDb()
      .insert(cache)
      .values({ key: EVENT_KEY, data: { value: next } })
      .onConflictDoUpdate({
        target: cache.key,
        set: { data: { value: next }, updatedAt: new Date() },
      });
  } catch {
    // عیب‌یابی هرگز نباید مسیر اصلی را بشکند
  }
}

export async function readEvents(): Promise<unknown[]> {
  try {
    const [row] = await getDb()
      .select({ data: cache.data })
      .from(cache)
      .where(eq(cache.key, EVENT_KEY));
    const value = (row?.data as { value?: unknown[] } | undefined)?.value;
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export async function readTraces(): Promise<TracedUpdate[]> {
  try {
    const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, KEY));
    const value = (row?.data as { value?: TracedUpdate[] } | undefined)?.value;
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export async function traceUpdate(entry: TracedUpdate): Promise<void> {
  if (!ENABLED()) return;
  try {
    const previous = await readTraces();
    const next = [entry, ...previous].slice(0, MAX_RECORDS);
    await getDb()
      .insert(cache)
      .values({ key: KEY, data: { value: next } })
      .onConflictDoUpdate({
        target: cache.key,
        set: { data: { value: next }, updatedAt: new Date() },
      });
  } catch {
    // عیب‌یابی هرگز نباید مسیر اصلی را بشکند
  }
}
