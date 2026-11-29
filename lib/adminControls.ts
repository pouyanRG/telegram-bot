import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { cache } from "./schema";

export const MANAGED_FEATURES = [
  { key: "voice", label: "ویس به متن", emoji: "🎙" },
  { key: "music", label: "موزیک و شزم", emoji: "🎵" },
  { key: "coin", label: "رمزارزها و قیمت", emoji: "💰" },
  { key: "news", label: "اخبار روز", emoji: "📰" },
  { key: "media", label: "تبدیل رسانه", emoji: "🎨" },
] as const;

export type ManagedFeature = (typeof MANAGED_FEATURES)[number]["key"];

type RuntimeSetting = { value: unknown; expiresAt: number };
const runtimeCache = new Map<string, RuntimeSetting>();
const CACHE_MS = 5000;

export function clearAdminRuntimeCache() {
  runtimeCache.clear();
}

async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const cached = runtimeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value as T;

  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, key));
  const value = (row?.data as { value?: T } | undefined)?.value ?? fallback;
  runtimeCache.set(key, { value, expiresAt: Date.now() + CACHE_MS });
  return value;
}

async function setSetting(key: string, value: unknown) {
  const data = { value };
  await getDb()
    .insert(cache)
    .values({ key, data })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
  runtimeCache.set(key, { value, expiresAt: Date.now() + CACHE_MS });
}

export async function getCustomHelpText() {
  return getSetting<string | null>("admin:help_text", null);
}

export async function setCustomHelpText(text: string) {
  await setSetting("admin:help_text", text);
}

export async function resetCustomHelpText() {
  await getDb().delete(cache).where(eq(cache.key, "admin:help_text"));
  runtimeCache.set("admin:help_text", { value: null, expiresAt: Date.now() + CACHE_MS });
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
  return Promise.all(
    MANAGED_FEATURES.map(async (feature) => ({
      ...feature,
      enabled: await isFeatureEnabled(feature.key),
    }))
  );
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
