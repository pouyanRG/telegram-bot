import { isSafeHttpUrl, type SourcedMp3 } from "./types";

const COBALT_TIMEOUT_MS = 10_000;
const COBALT_UNAUTH_DEFAULT_TIMEOUT_MS = 2_500;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let _fetchOverride: FetchLike | null = null;

/** فقط برای تست‌های خودکار */
export function setCobaltFetchForTests(fn: FetchLike | null) {
  _fetchOverride = fn;
}

function getConfiguredCobaltEndpoints(): string[] {
  const candidates: string[] = [];
  const primary = process.env.COBALT_API_URL?.trim();
  if (primary && isSafeHttpUrl(primary)) candidates.push(primary);

  const extras = process.env.COBALT_API_URLS?.split(",")
    .map((s) => s.trim())
    .filter((s) => isSafeHttpUrl(s));
  if (extras?.length) candidates.push(...extras);

  return [...new Set(candidates)];
}

/**
 * آیا نمونهٔ اختصاصی Cobalt یا کلید API تنظیم شده (یا در محیط تست mock شده)؟
 * چون api.cobalt.tools رسمی بدون کلید/Turnstile درخواست‌های سرور را رد می‌کند،
 * پایپ‌لاین در حالت بدون تنظیم مستقیماً سراغ استخراج‌کننده‌های بدون کلید می‌رود.
 */
export function isCobaltConfiguredOrMocked(): boolean {
  if (_fetchOverride !== null) return true;
  if (process.env.COBALT_API_KEY?.trim()) return true;
  return getConfiguredCobaltEndpoints().length > 0;
}

function getCobaltEndpoints(): string[] {
  const candidates = getConfiguredCobaltEndpoints();
  if (!candidates.includes("https://api.cobalt.tools/")) {
    candidates.push("https://api.cobalt.tools/");
  }
  return candidates;
}

type CobaltApiResponse = {
  status?: string;
  url?: string;
  audio?: string;
  picker?: { type?: string; url?: string }[];
  error?: { code?: string } | string;
};

function extractCobaltAudioUrl(payload: CobaltApiResponse, endpoint: string): string | null {
  let rawAudioUrl: string | undefined;
  if (
    (payload.status === "tunnel" ||
      payload.status === "redirect" ||
      payload.status === "stream") &&
    typeof payload.url === "string"
  ) {
    rawAudioUrl = payload.url;
  } else if (payload.status === "picker") {
    rawAudioUrl =
      payload.audio ||
      payload.picker?.find((p) => p.type === "audio" || !p.type)?.url ||
      payload.picker?.[0]?.url;
  } else if (typeof payload.url === "string" && payload.status !== "error") {
    rawAudioUrl = payload.url;
  }

  if (!rawAudioUrl) return null;

  try {
    const resolved = new URL(rawAudioUrl, endpoint).toString();
    return isSafeHttpUrl(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

export async function fetchCobaltMp3(youtubeUrl: string, signal?: AbortSignal): Promise<SourcedMp3 | null> {
  if (!isSafeHttpUrl(youtubeUrl)) return null;

  const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
  const apiKey = process.env.COBALT_API_KEY?.trim();
  const hasCustomEndpoints = getConfiguredCobaltEndpoints().length > 0;

  for (const endpoint of getCobaltEndpoints()) {
    if (signal?.aborted) return null;
    const isUnauthDefault =
      !_fetchOverride &&
      !apiKey &&
      !hasCustomEndpoints &&
      endpoint === "https://api.cobalt.tools/";

    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "TelegramMusicBot/1.0 (+https://cobalt.tools)",
      };
      if (apiKey) {
        headers.Authorization = `Api-Key ${apiKey}`;
      }

      const timeoutMs = isUnauthDefault ? COBALT_UNAUTH_DEFAULT_TIMEOUT_MS : COBALT_TIMEOUT_MS;
      const isLegacyApiJson = /\/api\/json\/?$/i.test(new URL(endpoint).pathname);

      const bodyPayload = isLegacyApiJson
        ? { url: youtubeUrl, isAudioOnly: true, aFormat: "mp3" }
        : {
            url: youtubeUrl,
            downloadMode: "audio",
            audioFormat: "mp3",
            audioBitrate: "320",
          };

      const res = await doFetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        console.warn(`cobalt HTTP ${res.status} from ${new URL(endpoint).hostname}`);
        continue;
      }

      const payload = (await res.json()) as CobaltApiResponse;
      if (!payload || typeof payload !== "object") continue;

      if (payload.status === "error") {
        const code =
          typeof payload.error === "object" && payload.error !== null
            ? payload.error.code
            : payload.error;
        console.warn("cobalt API error:", code ?? "unknown");
        continue;
      }

      const resolved = extractCobaltAudioUrl(payload, endpoint);
      if (!resolved) continue;

      return {
        mp3Url: resolved,
        source: "cobalt",
        qualityLabel: "320kbps",
        fileExtension: "mp3",
      };
    } catch (err) {
      console.warn("cobalt request error:", err instanceof Error ? err.message : "unknown");
    }
  }

  return null;
}
