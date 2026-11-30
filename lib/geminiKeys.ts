import { createHash } from "node:crypto";
import { getRedis } from "./rateLimit";

const cooldown = new Map<string, number>();
const COOLDOWN_MS = 10 * 60 * 1000; // کلیدی که 429 داد، ۱۰ دقیقه کنار می‌ماند
const COOLDOWN_SEC = Math.floor(COOLDOWN_MS / 1000);

const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const FALLBACK_TRIGGER_STATUSES = new Set([404, 429, 500, 502, 503, 504]);
const FALLBACK_MODELS = ["gemini-2.0-flash", "gemini-1.5-flash"];
const RETRY_BACKOFF_MS = [1200, 2500];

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

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbortError(err: unknown) {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  );
}

/**
 * درخواست به Gemini با:
 * 1) چرخش کلید روی 429 (با Cooldown مشترک در Redis)
 * 2) Retry با Backoff کوتاه (1200ms, 2500ms) روی خطاهای موقت سرور (500/502/503/504 و خطای شبکه)
 * 3) Model Fallback خودکار به gemini-2.0-flash و gemini-1.5-flash روی 503/429/404/5xx
 */
export async function geminiFetch(
  model: string | undefined,
  body: unknown,
  timeoutMs: number
): Promise<Response> {
  const keys = geminiKeys();
  if (keys.length === 0 || !model) {
    throw new Error("GEMINI_API_KEYS and GEMINI_MODEL must be set");
  }

  const payload = JSON.stringify(body);
  const signal = AbortSignal.timeout(timeoutMs); // یک ددلاین برای کل تلاش‌ها

  const models = [...new Set([model, ...FALLBACK_MODELS])];
  let lastRes: Response | null = null;
  let lastErr: unknown = null;

  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const currentModel = models[mIdx];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(currentModel)}:generateContent`;

    const live = await filterLiveKeys(keys);
    const order = live.length ? live : keys;

    for (let attempt = 0; attempt <= RETRY_BACKOFF_MS.length; attempt++) {
      let sawTransient = false;

      for (let kIdx = 0; kIdx < order.length; kIdx++) {
        // در هر retry کلید شروع را شیفت بده تا کلید بعدی امتحان شود
        const key = order[(kIdx + attempt) % order.length];
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: payload,
            signal,
          });

          if (res.status === 429) {
            await markCooldown(key);
            console.warn(`gemini 429 on ${currentModel} key …${key.slice(-4)}, trying next`);
            lastRes = res;
            continue;
          }

          if (TRANSIENT_STATUSES.has(res.status)) {
            console.warn(`gemini ${res.status} on ${currentModel} key …${key.slice(-4)}`);
            lastRes = res;
            sawTransient = true;
            // اگر کلید دیگری هست همین دور امتحان کن، وگرنه برو سراغ backoff
            if (order.length > 1 && kIdx < order.length - 1) continue;
            break;
          }

          if (res.status === 404) {
            console.warn(`gemini 404 on ${currentModel}, will try fallback model`);
            lastRes = res;
            sawTransient = false;
            break;
          }

          return res;
        } catch (err) {
          if (isAbortError(err) || signal.aborted) throw err;
          console.warn(
            `gemini fetch error on ${currentModel}:`,
            err instanceof Error ? err.message : "unknown"
          );
          lastErr = err;
          sawTransient = true;
          if (order.length > 1 && kIdx < order.length - 1) continue;
          break;
        }
      }

      // اگر خطای موقت بود و هنوز retry مانده، backoff بزن
      if (sawTransient && attempt < RETRY_BACKOFF_MS.length && !signal.aborted) {
        await sleep(RETRY_BACKOFF_MS[attempt], signal);
        continue;
      }
      break;
    }

    // اگر این مدل نتیجه نداد و مدل پشتیبان هست، برو سراغ مدل بعدی
    const shouldFallback =
      mIdx < models.length - 1 &&
      !signal.aborted &&
      (lastRes === null || FALLBACK_TRIGGER_STATUSES.has(lastRes.status));
    if (shouldFallback) {
      console.warn(`gemini falling back from ${currentModel} to ${models[mIdx + 1]}`);
      continue;
    }
    break;
  }

  if (lastRes) return lastRes;
  throw lastErr instanceof Error ? lastErr : new Error("gemini request failed");
}
