import { createHash } from "node:crypto";
import { getRedis } from "./rateLimit";

const cooldown = new Map<string, number>();
const COOLDOWN_MS = 10 * 60 * 1000; // کلیدی که 429 داد، ۱۰ دقیقه کنار می‌ماند
const COOLDOWN_SEC = Math.floor(COOLDOWN_MS / 1000);

const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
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
    console.warn("geminiKeys redis read failed");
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
    console.warn("geminiKeys redis write failed");
  }
}

export type GeminiMetrics = {
  gemini_model: string;
  gemini_http_status?: number;
  gemini_attempt_count: number;
  gemini_response_ms: number;
  gemini_fallback_used: boolean;
};

/** Bounded retries, no unverified model fallback, and no key material in logs. */
export async function geminiFetch(
  model: string | undefined,
  body: unknown,
  timeoutMs: number,
  metrics?: GeminiMetrics
): Promise<Response> {
  const keys = geminiKeys();
  if (!keys.length || !model) throw new Error("Gemini configuration missing");
  const live = await filterLiveKeys(keys);
  // Local cooldown is not an HTTP response; leave the status metric unset.
  if (!live.length) return new Response(null, { status: 429 });
  const payload = JSON.stringify(body);
  const start = Date.now();
  const deadline = start + timeoutMs;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let lastResponse: Response | undefined;
  let lastError: unknown;
  const cooled = new Set<string>();
  let nextKeyIndex = 0;
  // At most three requests regardless of the number of configured keys.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (cooled.size === live.length || Date.now() >= deadline) break;
    while (cooled.has(live[nextKeyIndex])) nextKeyIndex = (nextKeyIndex + 1) % live.length;
    const key = live[nextKeyIndex];
    nextKeyIndex = (nextKeyIndex + 1) % live.length;
    if (metrics) {
      metrics.gemini_attempt_count++;
      metrics.gemini_http_status = undefined;
    }
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: payload,
        signal: AbortSignal.timeout(Math.min(18_000, Math.max(1, deadline - Date.now()))),
      });
      if (metrics) metrics.gemini_http_status = res.status;
      lastResponse = res;
      lastError = undefined;
      if (res.status === 429 || TRANSIENT_STATUSES.has(res.status)) {
        console.warn(JSON.stringify({ event: "gemini_attempt_failed", model, attempt: attempt + 1, status: res.status }));
      }
      if (res.status === 429) {
        cooled.add(key);
        await markCooldown(key);
      } else if (!TRANSIENT_STATUSES.has(res.status)) {
        return res;
      }
    } catch (err) {
      console.warn(JSON.stringify({ event: "gemini_attempt_failed", model, attempt: attempt + 1, error: err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError") ? "timeout" : "network" }));
      lastError = err;
      lastResponse = undefined;
      // A timed-out attempt should fail promptly rather than consume the webhook budget.
      if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) break;
    } finally {
      if (metrics) metrics.gemini_response_ms = Date.now() - start;
    }
  }
  if (lastResponse) return lastResponse;
  throw lastError instanceof Error ? lastError : new Error("gemini request failed");
}
