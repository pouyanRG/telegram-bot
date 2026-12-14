import { eq, inArray } from "drizzle-orm";
import type { MessageEntity, ReplyKeyboardMarkup } from "grammy/types";
import { getDb } from "./db";
import { cache } from "./schema";

export const MANAGED_FEATURES = [
  { key: "voice", label: "ویس به متن", emoji: "🎙" },
  { key: "music", label: "موزیک و شزم", emoji: "🎵" },
  { key: "downloader", label: "دانلودر اینستا و تیک‌تاک", emoji: "📥" },
  { key: "coin", label: "رمزارزها و قیمت", emoji: "💰" },
  { key: "news", label: "اخبار روز", emoji: "📰" },
  { key: "media", label: "تبدیل رسانه", emoji: "🎨" },
] as const;

export type ManagedFeature = (typeof MANAGED_FEATURES)[number]["key"];

type RuntimeSetting = { value: unknown; expiresAt: number };
const runtimeCache = new Map<string, RuntimeSetting>();
const SETTINGS_CACHE_MS = 20_000;
const INTRO_CACHE_MS = 5_000;

export function clearAdminRuntimeCache() {
  runtimeCache.clear();
}

async function getSetting<T>(key: string, fallback: T, ttlMs = SETTINGS_CACHE_MS): Promise<T> {
  const cached = runtimeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value as T;

  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, key));
  const value = (row?.data as { value?: T } | undefined)?.value ?? fallback;
  runtimeCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

async function setSetting(key: string, value: unknown, ttlMs = SETTINGS_CACHE_MS) {
  const data = { value };
  await getDb()
    .insert(cache)
    .values({ key, data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
  runtimeCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

// ---------- متن ورودی دکمه‌های منو (قابل‌تنظیم از پنل) ----------

/**
 * دکمه‌های منوی اصلی و کلیدهای جداگانه برای پاسخ دستورهای /help و /comment؛ کلیدها فقط برای
 * نام‌گذاری ردیف تنظیمات استفاده می‌شوند و برچسب هر دکمه از همان منبع یکتای BTN خوانده می‌شود.
 */
export const BUTTON_INTRO_BUTTONS = [
  { key: "voice", btn: "voice" },
  { key: "music", btn: "music" },
  { key: "downloader", btn: "downloader" },
  { key: "news", btn: "news" },
  { key: "prices", btn: "prices" },
  { key: "media_video_note", btn: "mediaVideoNote" },
  { key: "media_stickers", btn: "mediaStickers" },
  { key: "feedback", btn: "feedback" },
  { key: "help", btn: "help" },
] as const;

export type ButtonIntroKey = (typeof BUTTON_INTRO_BUTTONS)[number]["key"];
export type ButtonIntroEntry = { text: string; entities?: MessageEntity[] };
type StoredButtonIntro = string | ButtonIntroEntry | null;

const buttonIntroKey = (key: ButtonIntroKey) => `admin:button_intro:${key}`;

/** فقط کلیدهای شناخته‌شده مجازند؛ ورودی هر جای دیگر (callback ادمین) با همین اعتبارسنجی می‌شود. */
export function isButtonIntroKey(value: string): value is ButtonIntroKey {
  return BUTTON_INTRO_BUTTONS.some((entry) => entry.key === value);
}

export async function getButtonIntroEntry(key: string): Promise<ButtonIntroEntry | null> {
  if (!isButtonIntroKey(key)) return null;
  const raw = await getSetting<StoredButtonIntro>(buttonIntroKey(key), null, INTRO_CACHE_MS);
  if (!raw) return null;
  if (typeof raw === "string") return { text: raw };
  if (typeof raw.text === "string" && raw.text.length > 0) {
    return {
      text: raw.text,
      entities: Array.isArray(raw.entities) && raw.entities.length > 0 ? raw.entities : undefined,
    };
  }
  return null;
}

export async function getButtonIntro(key: string): Promise<string | null> {
  return (await getButtonIntroEntry(key))?.text ?? null;
}

export async function getAllButtonIntros() {
  const entries = await Promise.all(
    BUTTON_INTRO_BUTTONS.map(async (entry) => [entry.key, await getButtonIntro(entry.key)] as const)
  );
  return new Map<string, string | null>(entries);
}

/** متن و entities (بولد، نقل‌قول و ...) عیناً ذخیره می‌شوند؛ مقدار null یعنی بازگشت به پاسخ پیش‌فرض. */
export async function setButtonIntro(
  key: string,
  text: string | null,
  entities?: MessageEntity[]
) {
  if (!isButtonIntroKey(key)) return;
  if (text === null) {
    await getDb().delete(cache).where(eq(cache.key, buttonIntroKey(key)));
    runtimeCache.set(buttonIntroKey(key), { value: null, expiresAt: Date.now() + INTRO_CACHE_MS });
    return;
  }
  const value: StoredButtonIntro =
    entities && entities.length > 0 ? { text, entities } : text;
  await setSetting(buttonIntroKey(key), value, INTRO_CACHE_MS);
}

/** اگر ادمین متنی برای این دکمه تنظیم کرده باشد، عیناً با همان قالب‌بندی (entities) فرستاده می‌شود و true برمی‌گردد. */
export async function sendButtonIntro(
  ctx: {
    reply: (
      text: string,
      other?: { entities?: MessageEntity[]; reply_markup?: ReplyKeyboardMarkup }
    ) => Promise<unknown>;
  },
  key: string,
  replyMarkup?: ReplyKeyboardMarkup
) {
  if (!isButtonIntroKey(key)) return false;
  const entry = await getButtonIntroEntry(key);
  if (!entry) return false;
  const other: { entities?: MessageEntity[]; reply_markup?: ReplyKeyboardMarkup } = {};
  if (entry.entities?.length) other.entities = entry.entities;
  if (replyMarkup !== undefined) other.reply_markup = replyMarkup;
  if (Object.keys(other).length > 0) {
    await ctx.reply(entry.text, other);
  } else {
    await ctx.reply(entry.text);
  }
  return true;
}

export async function getMaintenanceMode() {
  return getSetting("admin:maintenance", false);
}

export async function setMaintenanceMode(enabled: boolean) {
  await setSetting("admin:maintenance", enabled);
}

export async function isFeatureEnabled(feature: ManagedFeature) {
  return getSetting(`admin:feature:${feature}`, true);
}

export async function setFeatureEnabled(feature: ManagedFeature, enabled: boolean) {
  await setSetting(`admin:feature:${feature}`, enabled);
}

export async function getAllFeatureStates() {
  // همهٔ کلیدها در یک کوئری خوانده می‌شوند (به‌جای ۶ کوئری جداگانه که هر
  // کدام می‌توانست روی استخر ۳ اتصالی صف بکشد و پنل را معطل کند).
  const keys = MANAGED_FEATURES.map((f) => `admin:feature:${f.key}`);
  try {
    const now = Date.now();
    const missing = keys.filter((k) => {
      const hit = runtimeCache.get(k);
      return !hit || hit.expiresAt <= now;
    });
    if (missing.length > 0) {
      const fetched = await getDb()
        .select({ key: cache.key, data: cache.data })
        .from(cache)
        .where(inArray(cache.key, missing));
      const byKey = new Map(fetched.map((r) => [r.key, r.data as { value?: boolean } | undefined]));
      for (const key of missing) {
        runtimeCache.set(key, {
          value: byKey.get(key)?.value ?? true,
          expiresAt: now + SETTINGS_CACHE_MS,
        });
      }
    }
  } catch {
    // در خطا از همان runtimeCache (یا مقدار پیش‌فرض «فعال») استفاده می‌شود
  }
  return MANAGED_FEATURES.map((feature) => {
    const cached = runtimeCache.get(`admin:feature:${feature.key}`);
    return { ...feature, enabled: (cached?.value as boolean | undefined) ?? true };
  });
}

export async function enableAllFeatures() {
  await Promise.all(MANAGED_FEATURES.map((feature) => setFeatureEnabled(feature.key, true)));
}

export type RateLimitSettings = { limit: number; windowSeconds: number };

export const RATE_LIMIT_PRESETS: { label: string; limit: number; windowSeconds: number }[] = [
  { label: "سخت‌گیرانه (۵ در ۵ ثانیه)", limit: 5, windowSeconds: 5 },
  { label: "پیش‌فرض (۱۰ در ۵ ثانیه)", limit: 10, windowSeconds: 5 },
  { label: "روان (۲۰ در ۵ ثانیه)", limit: 20, windowSeconds: 5 },
  { label: "آزاد (۳۰ در ۱۰ ثانیه)", limit: 30, windowSeconds: 10 },
];

export async function getAdminRateLimit(): Promise<RateLimitSettings> {
  const value = await getSetting<RateLimitSettings>("admin:rate_limit", {
    limit: 10,
    windowSeconds: 5,
  });
  if (
    !value ||
    !Number.isInteger(value.limit) ||
    value.limit < 1 ||
    value.limit > 100 ||
    !Number.isInteger(value.windowSeconds) ||
    value.windowSeconds < 1 ||
    value.windowSeconds > 60
  ) {
    return { limit: 10, windowSeconds: 5 };
  }
  return value;
}

export async function setAdminRateLimit(settings: RateLimitSettings) {
  if (
    !Number.isInteger(settings.limit) ||
    settings.limit < 1 ||
    settings.limit > 100 ||
    !Number.isInteger(settings.windowSeconds) ||
    settings.windowSeconds < 1 ||
    settings.windowSeconds > 60
  ) {
    throw new Error("Invalid rate limit settings");
  }
  await setSetting("admin:rate_limit", settings);
}
