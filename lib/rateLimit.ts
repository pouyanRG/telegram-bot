import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { getAdminRateLimit } from "./adminControls";

let _redis: Redis | null | undefined;

// Upstash fetch has no default deadline. Without a per-request signal a stalled
// socket can keep an ACK-first webhook alive until Vercel kills the invocation.
export const REDIS_REQUEST_TIMEOUT_MS = 2_000;

export function getRedis() {
  if (_redis !== undefined) return _redis;
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  _redis = url && token
    ? new Redis({
        url,
        token,
        // A fresh signal per attempt lets Upstash stop immediately on timeout
        // instead of sleeping forever or spending its retry budget on aborts.
        signal: () => AbortSignal.timeout(REDIS_REQUEST_TIMEOUT_MS),
      })
    : null;
  return _redis;
}

/** فقط برای تست‌های خودکار */
export function setRedisForTests(client: Redis | null | undefined) {
  _redis = client;
}

type Kind = "general";
let _limiter: { key: string; value: Ratelimit } | null = null;

async function limiter(kind: Kind) {
  const r = getRedis();
  if (!r) return null;
  const settings = await getAdminRateLimit();
  const key = `${kind}:${settings.limit}:${settings.windowSeconds}`;
  if (_limiter?.key === key) return _limiter.value;
  const value = new Ratelimit({
    redis: r,
    limiter: Ratelimit.slidingWindow(settings.limit, `${settings.windowSeconds} s`),
    prefix: "rl:g",
    timeout: 1000,
  });
  _limiter = { key, value };
  return value;
}

/** true یعنی اجازه دارد */
export async function checkRate(kind: Kind, userId: number) {
  try {
    const l = await limiter(kind);
    if (!l) return true; // Redis تنظیم نشده
    return (await l.limit(String(userId))).success;
  } catch (e) {
    console.error("rateLimit error:", e instanceof Error ? e.message : "unknown");
    return true; // قطع Redis نباید ربات را از کار بیندازد
  }
}

/** فقط یک بار در ۳۰ ثانیه true می‌دهد تا خودمان اسپم هشدار نفرستیم */
export async function shouldWarn(userId: number) {
  try {
    const r = getRedis();
    if (!r) return false;
    return (await r.set(`rl:warn:${userId}`, 1, { nx: true, ex: 30 })) === "OK";
  } catch {
    return false;
  }
}
