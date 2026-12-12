/**
 * آیا این آپدیت سنگین است (نیازمند پردازش بیرون از پاسخ)؟
 *
 * چرا مهم است:webhook در حالت «ack-first» آپدیت را با after() بعد از
 * پاسخ پردازش می‌کند. اگر after() اجرا نشود (بار روی تابع، خطای پلتفرم)
 * آپدیت بی‌صدا گم می‌شود: تلگرام 200 گرفته، پس دوباره نمی‌فرستد، و هیچ
 * خطایی هم ثبت نمی‌شود — کاربر فقط «دکمه کار نمی‌کند» می‌بیند.
 *
 * پس فقط کارهای واقعاً سنگین را به after() می‌سپاریم؛ فشردن دکمه و متن
 * ساده را در همان درخواست (inline) پردازش می‌کنیم.
 */
import type { Update } from "grammy/types";

/** رسانه‌هایی که تبدیل/دانلودشان می‌تواند ده‌ها ثانیه طول بکشد */
const HEAVY_MESSAGE_KEYS = [
  "voice",
  "audio",
  "video",
  "video_note",
  "photo",
  "document",
  "animation",
  "sticker",
] as const;

export function isHeavyUpdate(update: Update): boolean {
  // دکمه‌های شیشه‌ای همیشه سبک‌اند (فقط یک کوئری دیتابیس)
  if (update.callback_query) return false;

  const msg = update.message;
  if (!msg) return false;

  for (const key of HEAVY_MESSAGE_KEYS) {
    if (key in msg && msg[key]) {
      // استیکر سبک است: تبدیل فوری canvas نیست، فقط آپلود
      return key !== "sticker";
    }
  }

  // متن/دستور سبک است — حتی اگر بخش دانلودر باشد، چون خودش
  // پاسخ «دارم می‌گیرم» را می‌فرستد و دانلود در ادامه انجام می‌شود.
  return false;
}

/** چند پردازش همزمان سنگین قابل قبول است (safety valve) */
export const MAX_INLINE_UPDATES = 1;

export function shouldProcessInline(update: Update): boolean {
  return !isHeavyUpdate(update);
}
