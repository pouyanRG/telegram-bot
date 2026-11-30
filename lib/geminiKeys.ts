import { createHash } from "node:crypto";
import { getRedis } from "./rateLimit";

const cooldown = new Map<string, number>();
const COOLDOWN_MS = 10 * 60 * 1000; // کلیدی که 429 داد، ۱۰ دقیقه کنار می‌ماند
const COOLDOWN_SEC = Math.floor(COOLDOWN_MS / 1000);

function redisCooldownKey(key: string) {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `gemini:cooldown:${hash}`;
}

export function geminiKeys(): string[] {
  const configured = [process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY];
  return [
    ...new Set(
      configured.flatMap((raw) => (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean))
    ),
  ];
}

async function filterLiveKeys(keys: string[]): Promise<string[]> {
  const now = Date.now();
  const localLive = keys.filter((k) => (cooldown.get(k) ?? 0) <= now);
  if (localLive.length === 0) return [];

  const redis = getRedis();
  if (!redis) return localLive;

  try {
    const redisKeys = localLive.map(redisCooldownKey);
    const results = await redis.mget<unknown[]>(...redisKeys);
    const live: string[] = [];
    for (let i = 0; i < localLive.length; i++) {
      const k = localLive[i];
      if (results?.[i] != null) {
        // کش محلی کوتاه تا در همین instance دوباره Redis چک نشود
        cooldown.set(k, now + 60_000);
      } else {
        live.push(k);
      }
    }
    return live;
  } catch (e) {
    console.warn("geminiKeys redis read failed:", e instanceof Error ? e.message : "unknown");
    return localLive;
  }
}

async function markCooldown(key: string) {
  cooldown.set(key, Date.now() + COOLDOWN_MS);
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(redisCooldownKey(key), 1, { ex: COOLDOWN_SEC });
  } catch (e) {
    console.warn("geminiKeys redis write failed:", e instanceof Error ? e.message : "unknown");
  }
}

/** درخواست به Gemini؛ روی 429 سراغ کلید بعدی می‌رود */
export async function geminiFetch(
  model: string | undefined,
  body: unknown,
  timeoutMs: number
): Promise<Response> {
  const keys = geminiKeys();
  if (keys.length === 0 || !model) {
    throw new Error("GEMINI_API_KEYS and GEMINI_MODEL must be set");
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const payload = JSON.stringify(body);
  const signal = AbortSignal.timeout(timeoutMs); // یک ددلاین برای کل تلاش‌ها

  const live = await filterLiveKeys(keys);
  const order = live.length ? live : keys; // اگر همه در cooldown بودند، همه را امتحان کن

  let last: Response | null = null;
  for (const key of order) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: payload,
      signal,
    });
    if (res.status !== 429) return res;
    await markCooldown(key);
    console.warn(`gemini 429 on key …${key.slice(-4)}, trying next`);
    last = res;
  }
  return last!;
}
