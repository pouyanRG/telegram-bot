import { isSafeHttpUrl, type SourcedMp3 } from "./types";

const COBALT_TIMEOUT_MS = 12_000;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let _fetchOverride: FetchLike | null = null;

/** فقط برای تست‌های خودکار */
export function setCobaltFetchForTests(fn: FetchLike | null) {
  _fetchOverride = fn;
}

function getCobaltEndpoints(): string[] {
  const candidates: string[] = [];
  const primary = process.env.COBALT_API_URL?.trim();
  if (primary && isSafeHttpUrl(primary)) candidates.push(primary);

  const extras = process.env.COBALT_API_URLS?.split(",")
    .map((s) => s.trim())
    .filter((s) => isSafeHttpUrl(s));
  if (extras?.length) candidates.push(...extras);

  if (!candidates.includes("https://api.cobalt.tools/")) {
    candidates.push("https://api.cobalt.tools/");
  }

  return [...new Set(candidates)];
}

type CobaltApiResponse = {
  status?: string;
  url?: string;
  audio?: string;
  picker?: { type?: string; url?: string }[];
  error?: { code?: string };
};

export async function fetchCobaltMp3(youtubeUrl: string): Promise<SourcedMp3 | null> {
  if (!isSafeHttpUrl(youtubeUrl)) return null;

  const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
  const apiKey = process.env.COBALT_API_KEY?.trim();

  for (const endpoint of getCobaltEndpoints()) {
    try {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "TelegramMusicBot/1.0 (+https://cobalt.tools)",
      };
      if (apiKey) {
        headers.Authorization = `Api-Key ${apiKey}`;
      }

      const res = await doFetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          url: youtubeUrl,
          downloadMode: "audio",
          audioFormat: "mp3",
          audioBitrate: "320",
        }),
        signal: AbortSignal.timeout(COBALT_TIMEOUT_MS),
      });

      if (!res.ok) {
        console.warn(`cobalt HTTP ${res.status} from ${new URL(endpoint).hostname}`);
        continue;
      }

      const payload = (await res.json()) as CobaltApiResponse;
      if (!payload || typeof payload !== "object") continue;

      if (payload.status === "error") {
        console.warn("cobalt API error:", payload.error?.code ?? "unknown");
        continue;
      }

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
      }

      if (!rawAudioUrl) continue;

      let resolved: string;
      try {
        resolved = new URL(rawAudioUrl, endpoint).toString();
      } catch {
        continue;
      }

      if (!isSafeHttpUrl(resolved)) continue;

      return {
        mp3Url: resolved,
        source: "cobalt",
        qualityLabel: "320kbps",
      };
    } catch (err) {
      console.warn("cobalt request error:", err instanceof Error ? err.message : "unknown");
    }
  }

  return null;
}
