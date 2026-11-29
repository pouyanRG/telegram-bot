import { createDecipheriv } from "node:crypto";
import {
  buildTrackCacheKey,
  cleanMediaTitle,
  isLikelyLyrics,
  isPersianText,
  isSafeHttpUrl,
  normalizeMusicText,
  parseArtistAndTitle,
  resolvePersianArtistAlias,
  type IdentifiedTrack,
  type SourcedMp3,
} from "./types";

const PROVIDER_TIMEOUT_MS = 7_500;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const MOBILE_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let _providerFetchOverride: FetchLike | null = null;

/** فقط برای تست‌های خودکار */
export function setProviderFetchForTests(fn: FetchLike | null) {
  _providerFetchOverride = fn;
  if (!fn) {
    _scClientId = null;
    _scClientIdExpiresAt = 0;
  }
}

function getFetch(): FetchLike {
  return _providerFetchOverride ?? ((u, init) => fetch(u, init));
}

export function extractYoutubeVideoId(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "youtu.be") {
      const id = parsed.pathname.split("/").filter(Boolean)[0];
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === "youtube.com" || host.endsWith(".youtube.com")) {
      const v = parsed.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const parts = parsed.pathname.split("/").filter(Boolean);
      const markerIdx = parts.findIndex((p) => ["shorts", "embed", "live", "v"].includes(p));
      if (markerIdx >= 0 && parts[markerIdx + 1] && /^[A-Za-z0-9_-]{11}$/.test(parts[markerIdx + 1])) {
        return parts[markerIdx + 1];
      }
    }
  } catch {
    // ignore invalid URL
  }
  const regexMatch = rawUrl.match(/(?:youtu\.be\/|[?&]v=|shorts\/|embed\/)([A-Za-z0-9_-]{11})/);
  return regexMatch?.[1] ?? null;
}

function extractTokens(text: string): string[] {
  const stop = new Set([
    "official",
    "audio",
    "video",
    "music",
    "lyrics",
    "lyric",
    "hd",
    "hq",
    "4k",
    "topic",
    "the",
    "and",
    "feat",
    "ft",
    "آهنگ",
    "دانلود",
    "موزیک",
    "جدید",
  ]);
  const all = normalizeMusicText(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  const filtered = all.filter((t) => !stop.has(t));
  return filtered.length > 0 ? filtered : all;
}

// ============================================================================
// ۱) SaveTube Direct YouTube -> MP3 Extractor (AES-128-CBC)
// ============================================================================

const SAVETUBE_DEFAULT_SECRET_HEX = "C5D58EF67A7584E4A29F6C35BBC4EB12";
const SAVETUBE_FALLBACK_CDNS = ["cdn51.savetube.su", "cdn54.savetube.su", "cdn59.savetube.su"];

type SaveTubeDecryptedInfo = {
  key?: string;
  title?: string;
  duration?: number;
};

export function decryptSaveTubePayload(encodedBase64: string, secretHex?: string): SaveTubeDecryptedInfo | null {
  try {
    const cleanHex = (secretHex || process.env.SAVETUBE_SECRET_HEX || SAVETUBE_DEFAULT_SECRET_HEX)
      .replace(/[^a-f0-9]/gi, "");
    if (cleanHex.length !== 32) return null;
    const raw = Buffer.from(encodedBase64.trim(), "base64");
    if (raw.length <= 16) return null;

    const iv = raw.subarray(0, 16);
    const content = raw.subarray(16);
    const key = Buffer.from(cleanHex, "hex");

    const decipher = createDecipheriv("aes-128-cbc", key, iv);
    const decrypted = Buffer.concat([decipher.update(content), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(decrypted) as SaveTubeDecryptedInfo;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isSafeCdnHostname(cdnHost: unknown): cdnHost is string {
  if (typeof cdnHost !== "string") return false;
  const trimmed = cdnHost.trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(trimmed)) return false;
  return isSafeHttpUrl(`https://${trimmed}/`);
}

export async function fetchSaveTubeMp3(youtubeUrl: string): Promise<SourcedMp3 | null> {
  const videoId = extractYoutubeVideoId(youtubeUrl);
  if (!videoId) return null;

  const doFetch = getFetch();
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const cdnCandidates: string[] = [];
  try {
    const cdnRes = await doFetch("https://media.savetube.vip/api/random-cdn", {
      headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(4_500),
    });
    if (cdnRes.ok) {
      const cdnData = (await cdnRes.json()) as { cdn?: string };
      if (isSafeCdnHostname(cdnData?.cdn)) {
        cdnCandidates.push(cdnData.cdn.trim().toLowerCase());
      }
    }
  } catch {
    // Use fallback CDNs if lookup endpoint fails
  }

  for (const fallback of SAVETUBE_FALLBACK_CDNS) {
    if (!cdnCandidates.includes(fallback)) cdnCandidates.push(fallback);
  }

  const headers = {
    Accept: "application/json, */*",
    "Content-Type": "application/json",
    Origin: "https://yt.savetube.me",
    Referer: "https://yt.savetube.me/",
    "User-Agent": BROWSER_UA,
  };

  for (const cdn of cdnCandidates.slice(0, 2)) {
    try {
      const infoRes = await doFetch(`https://${cdn}/v2/info`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url: canonicalUrl }),
        signal: AbortSignal.timeout(6_500),
      });
      if (!infoRes.ok) continue;

      const infoJson = (await infoRes.json()) as { data?: string };
      if (typeof infoJson?.data !== "string" || !infoJson.data) continue;

      const meta = decryptSaveTubePayload(infoJson.data);
      if (!meta?.key) continue;

      for (const quality of ["320", "128"] as const) {
        const dlRes = await doFetch(`https://${cdn}/download`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            downloadType: "audio",
            quality,
            key: meta.key,
          }),
          signal: AbortSignal.timeout(6_500),
        });
        if (!dlRes.ok) continue;

        const dlJson = (await dlRes.json()) as {
          data?: { downloadUrl?: string; url?: string };
          downloadUrl?: string;
          url?: string;
        };
        const directUrl =
          dlJson?.data?.downloadUrl ||
          dlJson?.data?.url ||
          dlJson?.downloadUrl ||
          dlJson?.url;

        if (isSafeHttpUrl(directUrl)) {
          return {
            mp3Url: directUrl,
            source: "savetube",
            qualityLabel: quality === "320" ? "320kbps" : "128kbps",
            fileExtension: "mp3",
            durationSec: typeof meta.duration === "number" && meta.duration > 0 ? meta.duration : undefined,
            requestHeaders: {
              Referer: "https://yt.savetube.me/",
              Origin: "https://yt.savetube.me",
            },
          };
        }
      }
    } catch (err) {
      console.warn("savetube error:", err instanceof Error ? err.message : "unknown");
    }
  }

  return null;
}

// ============================================================================
// ۲) SoundCloud API v2 Progressive / HLS MP3 Resolver
// ============================================================================

let _scClientId: string | null = null;
let _scClientIdExpiresAt = 0;
const SC_CLIENT_ID_TTL_MS = 30 * 60 * 1000;

async function resolveSoundCloudClientId(forceRefresh = false): Promise<string | null> {
  const envId = process.env.SOUNDCLOUD_CLIENT_ID?.trim();
  if (envId && /^[A-Za-z0-9]{16,64}$/.test(envId)) return envId;

  if (!forceRefresh && _scClientId && Date.now() < _scClientIdExpiresAt) {
    return _scClientId;
  }

  const doFetch = getFetch();

  // Fast path: mobile SoundCloud HTML embeds "clientId":"..." directly
  try {
    const mobRes = await doFetch("https://m.soundcloud.com", {
      headers: { "User-Agent": MOBILE_SAFARI_UA, Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(4_500),
    });
    if (mobRes.ok) {
      const html = await mobRes.text();
      const match =
        html.match(/"clientId"\s*:\s*"([A-Za-z0-9]{20,48})"/) ||
        html.match(/client_id\s*[:=]\s*"([A-Za-z0-9]{20,48})"/);
      if (match?.[1]) {
        _scClientId = match[1];
        _scClientIdExpiresAt = Date.now() + SC_CLIENT_ID_TTL_MS;
        return _scClientId;
      }
    }
  } catch {
    // Fallback to desktop JS bundle scrape
  }

  try {
    const webRes = await doFetch("https://soundcloud.com", {
      headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(4_500),
    });
    if (webRes.ok) {
      const html = await webRes.text();
      const scriptUrls = [
        ...html.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g),
      ].map((m) => m[1]);
      for (const scriptUrl of scriptUrls.slice(-3).reverse()) {
        if (!isSafeHttpUrl(scriptUrl)) continue;
        const jsRes = await doFetch(scriptUrl, {
          headers: { "User-Agent": BROWSER_UA },
          signal: AbortSignal.timeout(4_500),
        });
        if (!jsRes.ok) continue;
        const jsText = await jsRes.text();
        const m =
          jsText.match(/client_id\s*:\s*"([A-Za-z0-9]{20,48})"/) ||
          jsText.match(/client_id=([A-Za-z0-9]{20,48})/);
        if (m?.[1]) {
          _scClientId = m[1];
          _scClientIdExpiresAt = Date.now() + SC_CLIENT_ID_TTL_MS;
          return _scClientId;
        }
      }
    }
  } catch {
    // ignore
  }

  return null;
}

type SoundCloudTranscoding = {
  url?: string;
  preset?: string;
  quality?: string;
  snipped?: boolean;
  format?: { protocol?: string; mime_type?: string };
};

type SoundCloudTrackItem = {
  id?: number;
  title?: string;
  duration?: number;
  full_duration?: number;
  policy?: string;
  streamable?: boolean;
  artwork_url?: string | null;
  track_authorization?: string;
  user?: { username?: string | null };
  publisher_metadata?: { artist?: string | null; release_title?: string | null };
  media?: { transcodings?: SoundCloudTranscoding[] };
};

function scoreSoundCloudCandidate(
  item: SoundCloudTrackItem,
  targetArtist: string,
  targetTitle: string,
  rawQuery?: string,
  expectedDurationSec?: number
): number {
  if (!item.title || item.policy === "BLOCK" || item.policy === "SNIP" || item.streamable === false) {
    return -10_000;
  }
  const durMs = Number(item.duration ?? 0);
  const fullDurMs = Number(item.full_duration ?? durMs);
  if (durMs < 35_000 || durMs > 15 * 60 * 1000) return -10_000;
  // Reject 30-second Go+ snipped previews
  if (fullDurMs > durMs + 5_000) return -10_000;

  const transcodings = (item.media?.transcodings ?? []).filter((t) => !t.snipped && t.url);
  if (transcodings.length === 0) return -10_000;

  const candidateText = normalizeMusicText(
    `${item.publisher_metadata?.artist ?? ""} ${item.user?.username ?? ""} ${item.title}`
  ).toLowerCase();
  const queryContext = normalizeMusicText(`${targetArtist} ${targetTitle} ${rawQuery ?? ""}`).toLowerCase();

  const titleTokens = extractTokens(targetTitle);
  const artistTokens = targetArtist && targetArtist !== "Unknown Artist" ? extractTokens(targetArtist) : [];

  let matchedTitle = 0;
  for (const tok of titleTokens) {
    if (candidateText.includes(tok)) matchedTitle++;
  }
  let matchedArtist = 0;
  for (const tok of artistTokens) {
    if (candidateText.includes(tok)) matchedArtist++;
  }

  // Also check rawQuery tokens when title/artist was in a different script
  let matchedRaw = 0;
  const rawTokens = rawQuery && !isLikelyLyrics(rawQuery) ? extractTokens(rawQuery) : [];
  for (const tok of rawTokens) {
    if (candidateText.includes(tok)) matchedRaw++;
  }

  if (matchedTitle === 0 && matchedRaw === 0) return -5_000;

  let score = matchedTitle * 30 + matchedArtist * 25 + matchedRaw * 15;
  if (titleTokens.length > 0 && matchedTitle === titleTokens.length) score += 35;
  if (artistTokens.length > 0 && matchedArtist === artistTokens.length) score += 25;

  // Prefer tracks with progressive MP3 transcodings
  const hasProgressiveMp3 = transcodings.some(
    (t) => t.format?.protocol === "progressive" && (t.format?.mime_type ?? "").includes("audio/mpeg")
  );
  if (hasProgressiveMp3) score += 25;

  // Duration closeness bonus
  if (expectedDurationSec && expectedDurationSec > 20) {
    const diffSec = Math.abs(durMs / 1000 - expectedDurationSec);
    if (diffSec <= 12) score += 35;
    else if (diffSec <= 30) score += 15;
    else if (diffSec > 90) score -= 35;
  }

  const penalties = ["slowed", "nightcore", "8d", "karaoke", "cover", "remix", "live"];
  for (const p of penalties) {
    if (candidateText.includes(p) && !queryContext.includes(p)) {
      score -= 22;
    }
  }

  return score;
}

async function resolveSoundCloudStreamFromItem(
  item: SoundCloudTrackItem,
  clientId: string
): Promise<SourcedMp3 | null> {
  const doFetch = getFetch();
  const transcodings = (item.media?.transcodings ?? []).filter(
    (t) => !t.snipped && typeof t.url === "string" && isSafeHttpUrl(t.url)
  );
  if (transcodings.length === 0) return null;

  const ranked = [...transcodings].sort((a, b) => {
    const rank = (t: SoundCloudTranscoding) => {
      const proto = t.format?.protocol ?? "";
      const mime = t.format?.mime_type ?? "";
      let s = 0;
      if (proto === "progressive" && mime.includes("audio/mpeg")) s += 100;
      else if (proto === "progressive") s += 70;
      else if (proto === "hls" && mime.includes("audio/mpeg")) s += 50;
      else return -100;
      if (t.quality === "hq") s += 15;
      return s;
    };
    return rank(b) - rank(a);
  });

  for (const t of ranked) {
    const proto = t.format?.protocol ?? "";
    const mime = t.format?.mime_type ?? "";
    if (proto !== "progressive" && !(proto === "hls" && mime.includes("audio/mpeg"))) {
      continue;
    }

    try {
      const endpoint = new URL(t.url!);
      endpoint.searchParams.set("client_id", clientId);
      if (item.track_authorization) {
        endpoint.searchParams.set("track_authorization", item.track_authorization);
      }
      if (!isSafeHttpUrl(endpoint.toString())) continue;

      const streamRes = await doFetch(endpoint.toString(), {
        headers: {
          Origin: "https://soundcloud.com",
          Referer: "https://soundcloud.com/",
          "User-Agent": BROWSER_UA,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(5_500),
      });
      if (!streamRes.ok) continue;

      const streamJson = (await streamRes.json()) as { url?: string };
      if (!isSafeHttpUrl(streamJson?.url)) continue;

      const isHls = proto === "hls" || /\.m3u8(?:$|\?)/i.test(streamJson.url);
      const parsedMeta = parseArtistAndTitle(
        item.title ?? "",
        item.publisher_metadata?.artist || item.user?.username
      );
      const rawArtwork = item.artwork_url?.replace(/-large\b/, "-t500x500");

      return {
        mp3Url: streamJson.url,
        source: "soundcloud",
        qualityLabel: t.quality === "hq" ? "256kbps" : "MP3",
        fileExtension: "mp3",
        preferStreamUpload: isHls,
        title: parsedMeta.title,
        artist: parsedMeta.artist !== "Unknown Artist" ? parsedMeta.artist : undefined,
        durationSec: item.duration ? Math.round(item.duration / 1000) : undefined,
        coverUrl: isSafeHttpUrl(rawArtwork) ? rawArtwork : undefined,
      };
    } catch {
      continue;
    }
  }

  return null;
}

export async function searchSoundCloudMp3(
  track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec">,
  rawQuery?: string
): Promise<SourcedMp3 | null> {
  let clientId = await resolveSoundCloudClientId(false);
  if (!clientId) return null;

  const doFetch = getFetch();
  const queries: string[] = [];
  const primary = `${track.artist !== "Unknown Artist" ? track.artist : ""} ${track.title}`.trim();
  if (primary) queries.push(primary);

  const persianAlias = resolvePersianArtistAlias(track.artist);
  if (persianAlias && track.title) {
    const pq = `${persianAlias} ${track.title}`.trim();
    if (!queries.includes(pq)) queries.push(pq);
  }
  if (rawQuery && !isLikelyLyrics(rawQuery)) {
    const rq = normalizeMusicText(rawQuery);
    if (rq && !queries.includes(rq)) queries.push(rq);
  }

  for (const q of queries.slice(0, 2)) {
    try {
      const buildSearchUrl = (cid: string) =>
        `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&limit=10&client_id=${encodeURIComponent(cid)}`;

      let res = await doFetch(buildSearchUrl(clientId), {
        headers: {
          Origin: "https://soundcloud.com",
          Referer: "https://soundcloud.com/",
          "User-Agent": BROWSER_UA,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });

      if ((res.status === 401 || res.status === 403) && !process.env.SOUNDCLOUD_CLIENT_ID) {
        const refreshed = await resolveSoundCloudClientId(true);
        if (refreshed && refreshed !== clientId) {
          clientId = refreshed;
          res = await doFetch(buildSearchUrl(clientId), {
            headers: {
              Origin: "https://soundcloud.com",
              Referer: "https://soundcloud.com/",
              "User-Agent": BROWSER_UA,
              Accept: "application/json",
            },
            signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
          });
        }
      }

      if (!res.ok) continue;
      const json = (await res.json()) as { collection?: SoundCloudTrackItem[] };
      const items = Array.isArray(json?.collection) ? json.collection : [];
      if (items.length === 0) continue;

      const scored = items
        .map((item) => ({
          item,
          score: scoreSoundCloudCandidate(
            item,
            track.artist,
            track.title,
            rawQuery,
            track.durationSec
          ),
        }))
        .filter((x) => x.score >= 25)
        .sort((a, b) => b.score - a.score);

      for (const candidate of scored.slice(0, 2)) {
        const resolved = await resolveSoundCloudStreamFromItem(candidate.item, clientId);
        if (resolved) return resolved;
      }
    } catch (err) {
      console.warn("soundcloud search error:", err instanceof Error ? err.message : "unknown");
    }
  }

  return null;
}

// ============================================================================
// ۳) JioSaavn 320kbps AAC/M4A Resolver (Pure-TS DES-ECB — Node 20/22 OpenSSL 3 Safe)
// ============================================================================

const DES_PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2,
  59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39,
  31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37,
  29, 21, 13, 5, 28, 20, 12, 4,
];
const DES_PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4,
  26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40,
  51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const DES_IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4,
  62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3,
  61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const DES_FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31,
  38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27,
  34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25,
];
const DES_E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9,
  8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25,
  24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const DES_P = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10,
  2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25,
];
const DES_S_BOXES = [
  [
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7,
    0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0,
    15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
  ],
  [
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10,
    3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15,
    13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
  ],
  [
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8,
    13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7,
    1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
  ],
  [
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15,
    13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4,
    3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
  ],
  [
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9,
    14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14,
    11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
  ],
  [
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11,
    10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6,
    4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
  ],
  [
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1,
    13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2,
    6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
  ],
  [
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7,
    1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8,
    2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
  ],
];

function desToBits(bytes: Uint8Array | number[]): number[] {
  const bits: number[] = [];
  for (const byte of bytes) {
    for (let i = 7; i >= 0; i--) bits.push((byte >> i) & 1);
  }
  return bits;
}

function desPermute(bits: number[], table: number[]): number[] {
  return table.map((pos) => bits[pos - 1]);
}

const JIOSAAVN_DES_SUBKEYS = (() => {
  const keyBytes = Array.from("38346591", (c) => c.charCodeAt(0));
  const cd = desPermute(desToBits(keyBytes), DES_PC1);
  let c = cd.slice(0, 28);
  let d = cd.slice(28);
  return DES_SHIFTS.map((shift) => {
    c = c.slice(shift).concat(c.slice(0, shift));
    d = d.slice(shift).concat(d.slice(0, shift));
    return desPermute(c.concat(d), DES_PC2);
  });
})();

function desFeistel(right: number[], subkey: number[]): number[] {
  const x = desPermute(right, DES_E).map((bit, i) => bit ^ subkey[i]);
  const out: number[] = [];
  for (let box = 0; box < 8; box++) {
    const [b0, b1, b2, b3, b4, b5] = x.slice(box * 6, box * 6 + 6);
    const val = DES_S_BOXES[box][((b0 << 1) | b5) * 16 + ((b1 << 3) | (b2 << 2) | (b3 << 1) | b4)];
    out.push((val >> 3) & 1, (val >> 2) & 1, (val >> 1) & 1, val & 1);
  }
  return desPermute(out, DES_P);
}

export function decryptJioSaavnMediaUrl(encryptedBase64: string): string | null {
  try {
    const raw = Buffer.from(encryptedBase64.trim(), "base64");
    if (raw.length < 8 || raw.length % 8 !== 0) return null;

    const outBytes: number[] = [];
    for (let offset = 0; offset < raw.length; offset += 8) {
      const block = raw.subarray(offset, offset + 8);
      const permuted = desPermute(desToBits(block), DES_IP);
      let left = permuted.slice(0, 32);
      let right = permuted.slice(32);
      for (let round = 15; round >= 0; round--) {
        const f = desFeistel(right, JIOSAAVN_DES_SUBKEYS[round]);
        const nextRight = left.map((bit, i) => bit ^ f[i]);
        left = right;
        right = nextRight;
      }
      const combined = desPermute(right.concat(left), DES_FP);
      for (let b = 0; b < 8; b++) {
        outBytes.push(combined.slice(b * 8, b * 8 + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
      }
    }

    const pad = outBytes[outBytes.length - 1] ?? 0;
    if (pad >= 1 && pad <= 8) outBytes.length -= pad;

    const url = Buffer.from(outBytes).toString("utf8").trim().replace(/^http:\/\//i, "https://");
    return isSafeHttpUrl(url) ? url : null;
  } catch {
    return null;
  }
}

type JioSaavnSongItem = {
  id?: string;
  title?: string;
  subtitle?: string;
  image?: string;
  more_info?: {
    encrypted_media_url?: string;
    duration?: string | number;
     "320kbps"?: string | boolean;
    music?: string;
    singers?: string;
    artistMap?: {
      primary_artists?: { name?: string }[];
      artists?: { name?: string }[];
    };
  };
};

function decodeBasicEntities(val: string): string {
  return val
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&")
    .replace(/&#039;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

export async function searchJioSaavnMp3(
  track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec" | "isPersian">,
  rawQuery?: string
): Promise<SourcedMp3 | null> {
  // JioSaavn indexes global/Latin/International catalogs, not Persian-script tracks
  if (isPersianText(track.title) || isPersianText(track.artist)) return null;

  const query = `${track.artist !== "Unknown Artist" ? track.artist : ""} ${track.title}`.trim();
  if (!query || isPersianText(query)) return null;

  const doFetch = getFetch();
  const apiUrl = new URL("https://www.jiosaavn.com/api.php");
  apiUrl.searchParams.set("__call", "search.getResults");
  apiUrl.searchParams.set("_format", "json");
  apiUrl.searchParams.set("_marker", "0");
  apiUrl.searchParams.set("api_version", "4");
  apiUrl.searchParams.set("ctx", "web6dot0");
  apiUrl.searchParams.set("n", "6");
  apiUrl.searchParams.set("p", "1");
  apiUrl.searchParams.set("q", query);

  try {
    const res = await doFetch(apiUrl.toString(), {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
      signal: AbortSignal.timeout(5_500),
    });
    if (!res.ok) return null;

    const data = (await res.json()) as { results?: JioSaavnSongItem[] };
    const results = Array.isArray(data?.results) ? data.results : [];
    if (results.length === 0) return null;

    const titleTokens = extractTokens(track.title);
    const artistTokens =
      track.artist && track.artist !== "Unknown Artist" ? extractTokens(track.artist) : [];
    const queryLower = normalizeMusicText(`${query} ${rawQuery ?? ""}`).toLowerCase();

    let bestSong: JioSaavnSongItem | null = null;
    let bestScore = -1;

    for (const song of results) {
      const enc = song.more_info?.encrypted_media_url;
      if (!enc || !song.title) continue;

      const sTitle = cleanMediaTitle(decodeBasicEntities(song.title)).toLowerCase();
      const primaryArtists = (song.more_info?.artistMap?.primary_artists ?? [])
        .map((a) => a.name ?? "")
        .join(" ");
      const sArtists = decodeBasicEntities(
        `${primaryArtists} ${song.more_info?.singers ?? ""} ${song.subtitle ?? ""}`
      ).toLowerCase();

      let matchedTitle = 0;
      for (const tok of titleTokens) {
        if (sTitle.includes(tok)) matchedTitle++;
      }
      if (titleTokens.length > 0 && matchedTitle / titleTokens.length < 0.6) continue;

      let matchedArtist = 0;
      for (const tok of artistTokens) {
        if (sArtists.includes(tok) || sTitle.includes(tok)) matchedArtist++;
      }

      const durSec = Number(song.more_info?.duration ?? 0);
      const durationClose =
        track.durationSec && durSec > 0 ? Math.abs(durSec - track.durationSec) <= 8 : false;

      // Require artist match (or exact title + tight duration match) to avoid cover songs
      if (artistTokens.length > 0 && matchedArtist === 0 && !(sTitle === track.title.toLowerCase() && durationClose)) {
        continue;
      }

      let score = matchedTitle * 30 + matchedArtist * 30;
      if (durationClose) score += 25;
      if (sTitle.includes("karaoke") && !queryLower.includes("karaoke")) score -= 40;
      if (sTitle.includes("tribute") || sArtists.includes("tribute")) score -= 50;
      if (sTitle.includes("lofi") && !queryLower.includes("lofi")) score -= 25;

      if (score > bestScore) {
        bestScore = score;
        bestSong = song;
      }
    }

    if (!bestSong?.more_info?.encrypted_media_url || bestScore < 30) return null;

    const decrypted = decryptJioSaavnMediaUrl(bestSong.more_info.encrypted_media_url);
    if (!decrypted) return null;

    const has320 =
      bestSong.more_info["320kbps"] === "true" || bestSong.more_info["320kbps"] === true;
    const upgradedUrl = decrypted.replace(
      /_(?:12|48|96|160|320)(?=\.\w+(?:\?|$))/,
      has320 ? "_320" : "_160"
    );
    if (!isSafeHttpUrl(upgradedUrl)) return null;

    const rawCover = bestSong.image
      ?.replace(/\d+x\d+/, "500x500")
      .replace(/^http:\/\//i, "https://");

    return {
      mp3Url: upgradedUrl,
      source: "jiosaavn",
      qualityLabel: has320 ? "320kbps" : "160kbps",
      fileExtension: "m4a",
      durationSec: Number(bestSong.more_info.duration ?? 0) || undefined,
      coverUrl: isSafeHttpUrl(rawCover) ? rawCover : undefined,
    };
  } catch (err) {
    console.warn("jiosaavn search error:", err instanceof Error ? err.message : "unknown");
    return null;
  }
}

// ============================================================================
// ۴) Secondary YouTube Converters & InnerTube Direct Audio Stream
// ============================================================================

async function fetchOceanSaverMp3(canonicalYtUrl: string): Promise<SourcedMp3 | null> {
  const doFetch = getFetch();
  try {
    const initUrl = `https://p.oceansaver.in/ajax/download.php?copyright=0&format=mp3&url=${encodeURIComponent(canonicalYtUrl)}&api=dfcb6d76f2f6a9894gjkege8a4ab232222`;
    const initRes = await doFetch(initUrl, {
      headers: {
        "User-Agent": BROWSER_UA,
        Referer: "https://ddownr.com/",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!initRes.ok) return null;

    const initJson = (await initRes.json()) as { success?: boolean; id?: string };
    if (!initJson?.success || !initJson?.id) return null;

    const progressUrl = `https://p.oceansaver.in/ajax/progress.php?id=${encodeURIComponent(initJson.id)}`;
    for (let i = 0; i < 4; i++) {
      if (i > 0) await new Promise((r) => setTimeout(r, 1_100));
      const progRes = await doFetch(progressUrl, {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        signal: AbortSignal.timeout(4_000),
      });
      if (!progRes.ok) break;
      const prog = (await progRes.json()) as {
        success?: number;
        download_url?: string;
        text?: string;
      };
      if (prog?.success === 1 && isSafeHttpUrl(prog.download_url)) {
        return {
          mp3Url: prog.download_url,
          source: "youtube-converter",
          qualityLabel: "MP3",
          fileExtension: "mp3",
        };
      }
      if (typeof prog?.text === "string" && /error|fail/i.test(prog.text)) break;
    }
  } catch {
    // ignore
  }
  return null;
}

async function fetchJsonConverterMp3(canonicalYtUrl: string): Promise<SourcedMp3 | null> {
  const doFetch = getFetch();
  const endpoints = [
    `https://prexzyapis.com/download/ytmp3?url=${encodeURIComponent(canonicalYtUrl)}`,
  ];

  for (const endpoint of endpoints) {
    try {
      const res = await doFetch(endpoint, {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(5_500),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as Record<string, unknown>;
      const dataObj = (json?.data ?? json?.result ?? {}) as Record<string, unknown>;
      const candidates = [
        json?.downloadUrl,
        json?.download_url,
        json?.url,
        dataObj?.downloadUrl,
        dataObj?.download_url,
        dataObj?.url,
      ];
      const hit = candidates.find((u): u is string => isSafeHttpUrl(u as string));
      if (hit) {
        return {
          mp3Url: hit,
          source: "youtube-converter",
          qualityLabel: "MP3",
          fileExtension: "mp3",
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function fetchYoutubeInnerTubeM4a(videoId: string): Promise<SourcedMp3 | null> {
  const doFetch = getFetch();
  const clients = [
    {
      clientName: "ANDROID_VR",
      clientVersion: "1.60.19",
      deviceMake: "Oculus",
      deviceModel: "Quest 3",
      androidSdkVersion: 32,
      ua: "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
    },
    {
      clientName: "IOS",
      clientVersion: "19.45.4",
      deviceMake: "Apple",
      deviceModel: "iPhone16,2",
      ua: "com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)",
    },
  ];

  for (const client of clients) {
    try {
      const res = await doFetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": client.ua,
          Origin: "https://www.youtube.com",
        },
        body: JSON.stringify({
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
          context: {
            client: {
              clientName: client.clientName,
              clientVersion: client.clientVersion,
              deviceMake: client.deviceMake,
              deviceModel: client.deviceModel,
              ...(client.androidSdkVersion ? { androidSdkVersion: client.androidSdkVersion } : {}),
              hl: "en",
              gl: "US",
            },
          },
        }),
        signal: AbortSignal.timeout(5_500),
      });
      if (!res.ok) continue;

      const data = (await res.json()) as {
        streamingData?: {
          adaptiveFormats?: {
            itag?: number;
            url?: string;
            mimeType?: string;
            bitrate?: number;
          }[];
        };
      };
      const formats = data?.streamingData?.adaptiveFormats ?? [];
      const m4a =
        formats.find((f) => f.itag === 140 && isSafeHttpUrl(f.url)) ||
        formats
          .filter((f) => (f.mimeType ?? "").startsWith("audio/mp4") && isSafeHttpUrl(f.url))
          .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];

      if (m4a?.url && isSafeHttpUrl(m4a.url)) {
        return {
          mp3Url: m4a.url,
          source: "youtube-direct",
          qualityLabel: "128kbps",
          fileExtension: "m4a",
          preferStreamUpload: true,
          requestHeaders: {
            "User-Agent": client.ua,
            Origin: "https://www.youtube.com",
            Referer: "https://www.youtube.com/",
          },
        };
      }
    } catch {
      continue;
    }
  }
  return null;
}

export async function fetchSecondaryYoutubeMp3(youtubeUrl: string): Promise<SourcedMp3[]> {
  const videoId = extractYoutubeVideoId(youtubeUrl);
  if (!videoId) return [];
  const canonicalYtUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const settled = await Promise.allSettled([
    fetchJsonConverterMp3(canonicalYtUrl),
    fetchOceanSaverMp3(canonicalYtUrl),
    fetchYoutubeInnerTubeM4a(videoId),
  ]);

  const hits: SourcedMp3[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled" && r.value) {
      hits.push(r.value);
    }
  }
  return hits;
}

// ============================================================================
// ۵) Orchestrator: Multi-Provider Audio Waterfall + Direct Catalog Fallback
// ============================================================================

export async function resolveMultiProviderAudio(
  track: IdentifiedTrack,
  options?: { rawQuery?: string; instrumental?: boolean }
): Promise<{ primary: SourcedMp3; fallbacks: SourcedMp3[] } | null> {
  const rawQuery = options?.rawQuery;

  const primaryTasks: Promise<SourcedMp3 | null>[] = [];
  if (track.youtubeUrl) {
    primaryTasks.push(fetchSaveTubeMp3(track.youtubeUrl));
  }
  primaryTasks.push(searchSoundCloudMp3(track, rawQuery));
  primaryTasks.push(searchJioSaavnMp3(track, rawQuery));

  const settled = await Promise.allSettled(primaryTasks);
  const candidates: SourcedMp3[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled" && r.value) {
      candidates.push(r.value);
    }
  }

  // Sort candidates: direct MP3s first (savetube / progressive soundcloud), then 320kbps jiosaavn m4a, then HLS
  candidates.sort((a, b) => {
    const rank = (c: SourcedMp3) => {
      if (c.source === "savetube") return 100;
      if (c.source === "soundcloud" && !c.preferStreamUpload) return 95;
      if (c.source === "jiosaavn" && c.qualityLabel === "320kbps") return 90;
      if (c.source === "jiosaavn") return 80;
      if (c.source === "soundcloud") return 75;
      return 50;
    };
    return rank(b) - rank(a);
  });

  if (candidates.length === 0 && track.youtubeUrl) {
    const secondary = await fetchSecondaryYoutubeMp3(track.youtubeUrl);
    candidates.push(...secondary);
  }

  if (candidates.length === 0) return null;

  return {
    primary: candidates[0],
    fallbacks: candidates.slice(1),
  };
}

/**
 * Fallback برای حالتی که youtube-sr موقتاً در دسترس نباشد (مثلاً محدودیت نرخ یوتیوب روی سرور)،
 * تا همچنان آهنگ از طریق SoundCloud یا JioSaavn شناسایی و ارسال شود.
 */
export async function searchDirectCatalogFallback(
  rawQuery: string
): Promise<{ track: IdentifiedTrack; mp3: SourcedMp3; fallbacks: SourcedMp3[] } | null> {
  const clean = normalizeMusicText(rawQuery);
  if (!clean) return null;

  const parsed = parseArtistAndTitle(clean);
  const probeTrack: IdentifiedTrack = {
    title: parsed.title,
    artist: parsed.artist,
    cacheKey: buildTrackCacheKey(parsed.artist, parsed.title),
    isPersian: isPersianText(clean),
    identifiedBy: "query",
  };

  const settled = await Promise.allSettled([
    searchSoundCloudMp3(probeTrack, clean),
    searchJioSaavnMp3(probeTrack, clean),
  ]);

  const hits = settled
    .filter((r): r is PromiseFulfilledResult<SourcedMp3 | null> => r.status === "fulfilled")
    .map((r) => r.value)
    .filter((v): v is SourcedMp3 => Boolean(v));

  if (hits.length === 0) return null;

  const best = hits[0];
  const finalArtist = best.artist || parsed.artist;
  const finalTitle = best.title || parsed.title;

  return {
    track: {
      title: finalTitle,
      artist: finalArtist,
      cacheKey: buildTrackCacheKey(finalArtist, finalTitle),
      isPersian: isPersianText(`${finalArtist} ${finalTitle} ${clean}`),
      durationSec: best.durationSec,
      coverUrl: best.coverUrl,
      identifiedBy: "query",
    },
    mp3: best,
    fallbacks: hits.slice(1),
  };
}
