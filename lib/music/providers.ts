import { createDecipheriv, createHmac } from "node:crypto";
import { getRedis } from "../rateLimit";
import {
  emitMusicEvent,
  emitMusicFailure,
  emitProviderOutcome,
  errorFieldsOf,
  hashMusicIdentifier,
  musicErrorAttempt,
  musicHttpAttempt,
  safeFetchErrorFields,
  withinMusicScope,
} from "./musicDiagnostics";
import {
  classifyFetchError,
  diagnosticElapsedMs,
  extractSafeProviderErrorCode,
  inspectSafeJsonResponseShape,
  notifyDiagnostic,
  responseContentType,
  sanitizePlayabilityStatus,
  type DiagnosticAttempt,
  type SpotifyMetadataObserver,
  type SpotifyMetadataTrace,
  type VideoProviderObserver,
  type VideoProviderTrace,
} from "./spotifyMusicVideoDiagnostics";
import {
  buildTrackCacheKey,
  classifyUserInput,
  cleanMediaTitle,
  cleanTrackQuery,
  extractYoutubeVideoId,
  isLikelyPersianTrack,
  isPersianText,
  isSafeHttpUrl,
  isDurationWithinTolerance,
  normalizeMusicText,
  normalizeTrackIdentity,
  normalizeReleaseDate,
  parseArtistAndTitle,
  resolvePersianArtistAlias,
  toLargeCoverUrl,
  toSmallCoverUrl,
  type IdentifiedTrack,
  type MusicAudioExtension,
  type ParsedMusicLink,
  type SourcedMp3,
} from "./types";

export { cleanTrackQuery, extractYoutubeVideoId };

const PROVIDER_TIMEOUT_MS = 7_500;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const MOBILE_SAFARI_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let _providerFetchOverride: FetchLike | null = null;
let _oceanSaverPollDelayMs = 1_500;
const PROVIDER_RESULT_CACHE_TTL_MS = 2_000;
type ProviderMemoEntry = { result: SourcedMp3 | null; expiresAt: number };
const providerInFlight = new Map<string, Promise<SourcedMp3 | null>>();
const providerRecentResults = new Map<string, ProviderMemoEntry>();
let providerMemoGeneration = 0;

function providerResolutionKey(
  provider: "soundcloud" | "jiosaavn",
  track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec"> & { identifiedBy?: IdentifiedTrack["identifiedBy"] },
  rawQuery?: string
): string {
  const parts = [
    normalizeMusicText(track.artist).toLowerCase(),
    normalizeMusicText(track.title).toLowerCase(),
    String(track.durationSec ?? ""),
    normalizeMusicText(track.identifiedBy ?? "").toLowerCase(),
    normalizeMusicText(rawQuery ?? "").toLowerCase(),
  ];
  return `${provider}:${JSON.stringify(parts)}`;
}

function readProviderRecentResult(key: string): SourcedMp3 | null | undefined {
  const entry = providerRecentResults.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    providerRecentResults.delete(key);
    return undefined;
  }
  return entry.result;
}

function clearProviderResolutionMemo() {
  providerMemoGeneration += 1;
  providerInFlight.clear();
  providerRecentResults.clear();
}

/** فقط برای تست‌های خودکار */
export function setProviderFetchForTests(fn: FetchLike | null) {
  _providerFetchOverride = fn;
  clearProviderResolutionMemo();
  _scClientId = null;
  _scClientIdExpiresAt = 0;
  // A new fetch mock starts a new scenario: never inherit a negative token cache
  // or a cached artist profile from the previous one.
  _spotifyTokenFailureUntil = 0;
  spotifyArtistInfoCache.clear();
}

/** فقط برای تست‌های خودکار */
export function setOceanSaverPollDelayForTests(ms: number) {
  _oceanSaverPollDelayMs = Math.max(0, ms);
}

function getFetch(): FetchLike {
  return _providerFetchOverride ?? ((u, init) => fetch(u, init));
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

function isTransientDnsBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; syscall?: unknown; cause?: unknown };
  const code = String(value.code ?? "");
  const syscall = String(value.syscall ?? "");
  if (["EBUSY", "EAI_AGAIN", "ENOTFOUND"].includes(code) || syscall === "getaddrinfo") return true;
  return value.cause ? isTransientDnsBusy(value.cause) : false;
}

type TransientRetryOptions = {
  maxAttempts?: number;
  timeoutMs?: number;
  onRetry?: (retryIndex: number, error: unknown) => void;
};

function transientErrorCode(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const value = error as { code?: unknown; name?: unknown; cause?: unknown };
  const code = String(value.code ?? "").toUpperCase();
  if (code) return code;
  const name = String(value.name ?? "");
  if (name === "TimeoutError") return "ETIMEDOUT";
  return value.cause ? transientErrorCode(value.cause) : "";
}

function isTransientRetryable(error: unknown): boolean {
  return isTransientDnsBusy(error) || ["ETIMEDOUT", "ECONNRESET"].includes(transientErrorCode(error));
}

async function fetchWithTransientRetry(
  fetcher: FetchLike,
  url: string,
  init: RequestInit = {},
  options: TransientRetryOptions = {}
): Promise<Response> {
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 3, 3));
  const baseDelays = [0, 200, 500];
  let lastError: unknown;
  const parentSignal = init.signal;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (parentSignal?.aborted) throw new DOMException("aborted", "AbortError");
    if (attempt > 0) {
      const jitterMs = Math.floor(Math.random() * 100);
      await sleep((baseDelays[Math.min(attempt, baseDelays.length - 1)] ?? 500) + jitterMs);
    }

    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abortParent: (() => void) | undefined;
    const requestInit: RequestInit = { ...init };
    if (options.timeoutMs !== undefined) {
      controller = new AbortController();
      abortParent = () => controller?.abort(parentSignal?.reason);
      if (parentSignal) parentSignal.addEventListener("abort", abortParent, { once: true });
      timer = setTimeout(() => controller?.abort(new DOMException("request timed out", "TimeoutError")), options.timeoutMs);
      requestInit.signal = controller.signal;
    }

    try {
      return await fetcher(url, requestInit);
    } catch (error) {
      lastError = error;
      const timedOut = controller?.signal.aborted && !parentSignal?.aborted;
      const retryable = timedOut || isTransientRetryable(error);
      if (!retryable || attempt + 1 >= maxAttempts) throw error;
      options.onRetry?.(attempt + 1, error);
    } finally {
      if (timer) clearTimeout(timer);
      if (parentSignal && abortParent) parentSignal.removeEventListener("abort", abortParent);
    }
  }
  throw lastError;
}

function simplifiedMusicSearchQuery(artist: string, title: string): string {
  const simplified = (value: string) => cleanMediaTitle(value)
    .replace(/\s*(?:\(|\[)?\s*(?:feat(?:uring)?|ft)\.?\s+.*$/iu, " ")
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\b(?:official|audio|lyrics?|visualizer|remix)\b/giu, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
  return `${simplified(artist)} ${simplified(title)}`.trim();
}

function musicVideoErrorAttempt(
  attempt: string,
  error: unknown,
  details: Pick<DiagnosticAttempt, "elapsedMs" | "responsePhase"> = {}
): DiagnosticAttempt {
  const safe = classifyFetchError(error);
  return {
    attempt,
    status: "failure",
    failureReason: safe.failureReason,
    errorName: safe.errorName,
    errorCode: safe.errorCode,
    syscall: safe.syscall,
    httpStatus: safe.httpStatus,
    ...details,
  };
}

function musicVideoHttpAttempt(
  attempt: string,
  response: Response,
  failureReason = "http_error",
  details: Pick<DiagnosticAttempt, "elapsedMs" | "responsePhase"> = {}
): DiagnosticAttempt {
  return {
    attempt,
    status: "failure",
    failureReason,
    httpStatus: response.status,
    contentType: responseContentType(response),
    ...details,
  };
}

async function withMusicVideoProviderTrace(
  observer: VideoProviderObserver | undefined,
  work: (trace: VideoProviderTrace) => Promise<string | null>
): Promise<string | null> {
  const trace: VideoProviderTrace = { attempts: [] };
  try {
    const result = await work(trace);
    notifyDiagnostic(observer, trace);
    return result;
  } catch (error) {
    trace.attempts.push(musicVideoErrorAttempt("resolver", error));
    notifyDiagnostic(observer, trace);
    throw error;
  }
}

async function withSpotifyMetadataTrace(
  observer: SpotifyMetadataObserver | undefined,
  work: (trace: SpotifyMetadataTrace) => Promise<IdentifiedTrack | null>
): Promise<IdentifiedTrack | null> {
  const trace: SpotifyMetadataTrace = { attempts: [] };
  try {
    const result = await work(trace);
    notifyDiagnostic(observer, trace);
    return result;
  } catch (error) {
    trace.attempts.push(musicVideoErrorAttempt("metadata_resolver", error));
    notifyDiagnostic(observer, trace);
    throw error;
  }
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
    "8k",
    "uhd",
    "topic",
    "visualizer",
    "the",
    "and",
    "feat",
    "featuring",
    "ft",
    "prod",
    "by",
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

function withProviderTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

/** نسبت توکن‌های مشترک دو رشته (برای اطمینان از تطابق آهنگ در سرویس‌های متادیتا) */
function tokenOverlapRatio(target: string, candidate: string): number {
  const tokens = extractTokens(target);
  if (tokens.length === 0) return 0;
  const hay = normalizeMusicText(candidate).toLowerCase();
  let matched = 0;
  for (const tok of tokens) {
    if (hay.includes(tok)) matched++;
  }
  return matched / tokens.length;
}

function decodeBasicEntities(val: string): string {
  return val
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&")
    .replace(/&#039;|&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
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
  } catch (error) {
    emitMusicFailure({
      event: "music_provider",
      stage: "provider_resolution",
      error,
      failureReason: "savetube_info_decrypt_failed",
      details: { provider: "savetube", resolver: "decryptSaveTubeInfo" },
    });
    return null;
  }
}

function isSafeCdnHostname(cdnHost: unknown): cdnHost is string {
  if (typeof cdnHost !== "string") return false;
  const trimmed = cdnHost.trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(trimmed)) return false;
  return isSafeHttpUrl(`https://${trimmed}/`);
}

// SaveTube runs in parallel with the other audio providers inside the shared
// resolution window. An unresponsive random-cdn endpoint or CDN must never eat
// most of that budget, so every step is capped and the total is bounded.
const SAVETUBE_MP3_BUDGET_MS = 10_000;
const SAVETUBE_RANDOM_CDN_TIMEOUT_MS = 2_500;
const SAVETUBE_MIN_STEP_MS = 1_200;

// Retry only transient transport/HTTP failures, never indefinitely or past the caller's deadline.
function saveTubeFetch(base: FetchLike): FetchLike {
  return async (url, init = {}) => {
    for (let attempt = 0; ; attempt++) {
      const signal = init.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(2_500)])
          : AbortSignal.timeout(2_500);
      try {
        const response = await base(url, { ...init, signal });
        if (!response.ok) {
          console.warn("savetube request failed", { type: "http", status: response.status, attempt: attempt + 1 });
          if (attempt === 0 && !init.signal?.aborted && (response.status === 429 || response.status >= 500)) {
            void response.body?.cancel().catch(() => undefined);
            await sleep(150 * 2 ** attempt);
            continue;
          }
        }
        return response;
      } catch (error) {
        const safe = classifyFetchError(error, signal);
        const code = String(safe.errorCode ?? "");
        const type = /CERT|TLS|SSL|UNABLE_TO_VERIFY|SELF_SIGNED/i.test(code) ? "tls"
          : /ENOTFOUND|EAI_AGAIN|DNS/i.test(code) ? "dns"
          : safe.errorType === "timeout" ? "timeout" : "connection";
        console.warn("savetube request failed", { type, code: code || null, attempt: attempt + 1 });
        const transient = type === "timeout" || type === "connection" || code === "EAI_AGAIN";
        if (attempt >= 1 || !transient || init.signal?.aborted) throw error;
        await sleep(150 * 2 ** attempt);
      }
    }
  };
}

export async function fetchSaveTubeMp3(youtubeUrl: string): Promise<SourcedMp3 | null> {
  return withinMusicScope(async () => {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null) => {
    emitProviderOutcome({
      provider: "savetube",
      startedAt,
      attempts,
      result,
      details: { resolver: "fetchSaveTubeMp3" },
    });
    return result;
  };
  const videoId = extractYoutubeVideoId(youtubeUrl);
  if (!videoId) {
    attempts.push({ attempt: "validate", status: "empty", failureReason: "invalid_youtube_url" });
    return finish(null);
  }

  const doFetch = saveTubeFetch(getFetch());
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const deadlineAt = Date.now() + SAVETUBE_MP3_BUDGET_MS;
  const stepSignal = (wantedMs: number): AbortSignal | null => {
    const remaining = deadlineAt - Date.now();
    return remaining >= SAVETUBE_MIN_STEP_MS
      ? AbortSignal.timeout(Math.min(wantedMs, remaining))
      : null;
  };

  const cdnCandidates: string[] = [];
  const cdnSignal = stepSignal(SAVETUBE_RANDOM_CDN_TIMEOUT_MS);
  if (cdnSignal) {
    try {
      const cdnRes = await doFetch("https://media.savetube.vip/api/random-cdn", {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: cdnSignal,
      });
      if (cdnRes.ok) {
        const cdnData = (await cdnRes.json()) as { cdn?: string };
        if (isSafeCdnHostname(cdnData?.cdn)) {
          cdnCandidates.push(cdnData.cdn.trim().toLowerCase());
        }
      } else {
        attempts.push(musicHttpAttempt("random_cdn", cdnRes, "http_error", { optional: true }));
      }
    } catch (error) {
      // saveTubeFetch logged a sanitized diagnostic; fallback CDNs remain available.
      attempts.push(musicErrorAttempt("random_cdn", error, { optional: true }));
    }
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
      const infoSignal = stepSignal(6_500);
      if (!infoSignal) break;
      const infoRes = await doFetch(`https://${cdn}/v2/info`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url: canonicalUrl }),
        signal: infoSignal,
      });
      if (!infoRes.ok) {
        attempts.push(musicHttpAttempt("video_info", infoRes));
        continue;
      }

      let infoJson: { data?: string } | null = null;
      let infoParseFailed = false;
      infoJson = (await infoRes.json().catch((error: unknown) => {
        void error;
        infoParseFailed = true;
        return null;
      })) as { data?: string } | null;
      if (infoParseFailed) {
        attempts.push({ attempt: "video_info", status: "failure", failureReason: "json_parse_error", httpStatus: infoRes.status });
        continue;
      }
      if (typeof infoJson?.data !== "string" || !infoJson.data) {
        attempts.push({
          attempt: "video_info",
          status: "empty",
          failureReason: "missing_encrypted_info",
          httpStatus: infoRes.status,
          responseShape: inspectSafeJsonResponseShape(infoJson),
        });
        continue;
      }

      const meta = decryptSaveTubePayload(infoJson.data);
      if (!meta?.key) {
        attempts.push({ attempt: "decrypt_info", status: "failure", failureReason: "missing_download_key", httpStatus: infoRes.status });
        continue;
      }
      attempts.push({ attempt: "video_info", status: "success", httpStatus: infoRes.status });

      for (const quality of ["320", "128"] as const) {
        const dlSignal = stepSignal(6_500);
        if (!dlSignal) break;
        const dlRes = await doFetch(`https://${cdn}/download`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            downloadType: "audio",
            quality,
            key: meta.key,
          }),
          signal: dlSignal,
        });
        if (!dlRes.ok) {
          attempts.push(musicHttpAttempt("download_url", dlRes));
          continue;
        }

        let dlParseFailed = false;
        const dlJson = (await dlRes.json().catch((error: unknown) => {
          attempts.push(musicErrorAttempt("download_json", error));
          dlParseFailed = true;
          return null;
        })) as {
          data?: { downloadUrl?: string; url?: string };
          downloadUrl?: string;
          url?: string;
        } | null;
        if (dlParseFailed) {
          attempts.push({ attempt: "download_url", status: "failure", failureReason: "json_parse_error", httpStatus: dlRes.status });
          continue;
        }
        const directUrl =
          dlJson?.data?.downloadUrl ||
          dlJson?.data?.url ||
          dlJson?.downloadUrl ||
          dlJson?.url;

        if (isSafeHttpUrl(directUrl)) {
          attempts.push({ attempt: "download_url", status: "success", httpStatus: dlRes.status });
          return finish({
            mp3Url: directUrl,
            source: "savetube",
            qualityLabel: quality === "320" ? "320kbps" : "128kbps",
            fileExtension: "mp3",
            durationSec: typeof meta.duration === "number" && meta.duration > 0 ? meta.duration : undefined,
            requestHeaders: {
              Referer: "https://yt.savetube.me/",
              Origin: "https://yt.savetube.me",
            },
          });
        }
        attempts.push({
          attempt: "download_url",
          status: directUrl ? "failure" : "empty",
          failureReason: directUrl ? "invalid_output_url" : "missing_download_url",
          httpStatus: dlRes.status,
        });
      }
    } catch (err) {
      attempts.push(musicErrorAttempt("resolver", err));
      console.warn("savetube resolver failed", classifyFetchError(err));
    }
  }

  return finish(null);
  });
}

function classifySaveTubeInfoFailure(payload: unknown): {
  status: "failure" | "empty";
  failureReason: string;
} {
  if (payload === null) return { status: "empty", failureReason: "null_video_info_response" };
  if (Array.isArray(payload)) return { status: "empty", failureReason: "array_video_info_response" };
  if (typeof payload !== "object") return { status: "empty", failureReason: "invalid_video_info_root" };

  const value = payload as Record<string, unknown>;
  const hasData = Object.prototype.hasOwnProperty.call(value, "data");
  if (!hasData) {
    if (value.success === false || value.status === "error" || Object.prototype.hasOwnProperty.call(value, "error")) {
      return { status: "failure", failureReason: "provider_error_response" };
    }
    return {
      status: "empty",
      failureReason: Object.keys(value).length === 0 ? "empty_video_info_object" : "missing_data_field",
    };
  }
  if (value.data === null) return { status: "empty", failureReason: "null_encrypted_info" };
  if (typeof value.data !== "string") return { status: "empty", failureReason: "invalid_encrypted_info_type" };
  return { status: "empty", failureReason: "empty_encrypted_info" };
}

/** Resolve a reasonably sized MP4 rendition through SaveTube for Telegram upload. */
export async function fetchSaveTubeVideoUrl(
  youtubeUrl: string,
  observer?: VideoProviderObserver
): Promise<string | null> {
  return withMusicVideoProviderTrace(observer, async (trace) => {
    const videoId = extractYoutubeVideoId(youtubeUrl);
    if (!videoId) {
      trace.attempts.push({ attempt: "validate", status: "empty", failureReason: "invalid_youtube_url" });
      return null;
    }
    const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const doFetch = saveTubeFetch(getFetch());
    const cdnCandidates: string[] = [];
    try {
      const cdnRes = await doFetch("https://media.savetube.vip/api/random-cdn", {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(3_000),
      });
      if (cdnRes.ok) {
        const cdnData = (await cdnRes.json()) as { cdn?: string };
        if (isSafeCdnHostname(cdnData?.cdn)) cdnCandidates.push(cdnData.cdn.trim().toLowerCase());
      } else {
        trace.attempts.push({ ...musicVideoHttpAttempt("random_cdn", cdnRes), optional: true });
      }
    } catch (error) {
      trace.attempts.push({ ...musicVideoErrorAttempt("random_cdn", error), optional: true });
      // Use fallback CDNs below.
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
    for (const cdn of cdnCandidates.slice(0, 1)) {
      try {
        const infoRes = await doFetch(`https://${cdn}/v2/info`, {
          method: "POST",
          headers,
          body: JSON.stringify({ url: canonicalUrl }),
          signal: AbortSignal.timeout(4_500),
        });
        if (!infoRes.ok) {
          trace.attempts.push(musicVideoHttpAttempt("video_info", infoRes));
          continue;
        }
        let infoJson: unknown;
        try {
          infoJson = await infoRes.json();
        } catch (error) {
          trace.attempts.push({
            ...musicVideoErrorAttempt("video_info_json", error),
            failureReason: "json_parse_error",
            httpStatus: infoRes.status,
          });
          continue;
        }
        const responseShape = inspectSafeJsonResponseShape(infoJson);
        const encryptedInfo = infoJson !== null && typeof infoJson === "object"
          ? (infoJson as { data?: unknown }).data
          : undefined;
        if (typeof encryptedInfo !== "string" || !encryptedInfo) {
          trace.attempts.push({
            attempt: "video_info",
            ...classifySaveTubeInfoFailure(infoJson),
            httpStatus: infoRes.status,
            providerErrorCode: extractSafeProviderErrorCode(infoJson),
            responseShape,
          });
          continue;
        }
        trace.attempts.push({
          attempt: "video_info",
          status: "success",
          httpStatus: infoRes.status,
          responseShape,
        });
        const meta = decryptSaveTubePayload(encryptedInfo);
        if (!meta) {
          trace.attempts.push({ attempt: "decrypt_info", status: "failure", failureReason: "decrypt_failed", httpStatus: infoRes.status });
          continue;
        }
        if (!meta.key) {
          trace.attempts.push({ attempt: "decrypt_info", status: "empty", failureReason: "missing_download_key", httpStatus: infoRes.status });
          continue;
        }

        for (const quality of ["480"] as const) {
          const downloadRes = await doFetch(`https://${cdn}/download`, {
            method: "POST",
            headers,
            body: JSON.stringify({ downloadType: "video", quality, key: meta.key }),
            signal: AbortSignal.timeout(5_000),
          });
          if (!downloadRes.ok) {
            trace.attempts.push(musicVideoHttpAttempt("video_download_url", downloadRes));
            continue;
          }
          let jsonFailed = false;
          const payload = (await downloadRes.json().catch((error: unknown) => {
            jsonFailed = true;
            trace.attempts.push({
              ...musicVideoErrorAttempt("video_download_json", error),
              failureReason: "json_parse_error",
              httpStatus: downloadRes.status,
            });
            return null;
          })) as {
            data?: { downloadUrl?: string; url?: string };
            downloadUrl?: string;
            url?: string;
          } | null;
          const directUrl = payload?.data?.downloadUrl || payload?.data?.url || payload?.downloadUrl || payload?.url;
          if (isSafeHttpUrl(directUrl)) {
            trace.attempts.push({ attempt: "video_download_url", status: "success", httpStatus: downloadRes.status });
            return directUrl;
          }
          if (!jsonFailed) {
            if (directUrl) {
              trace.sawInvalidOutputUrl = true;
              trace.attempts.push({ attempt: "video_download_url", status: "failure", failureReason: "invalid_output_url", httpStatus: downloadRes.status });
            } else {
              trace.attempts.push({ attempt: "video_download_url", status: "empty", failureReason: "missing_download_url", httpStatus: downloadRes.status });
            }
          }
        }
      } catch (err) {
        trace.attempts.push(musicVideoErrorAttempt("video_resolver", err));
        if (!observer) console.warn("savetube video resolver failed", classifyFetchError(err));
      }
    }
    return null;
  });
}

// ============================================================================
// ۲) SoundCloud API v2 Progressive / HLS MP3 Resolver
// ============================================================================

let _scClientId: string | null = null;
let _scClientIdExpiresAt = 0;
const SC_CLIENT_ID_TTL_MS = 30 * 60 * 1000;
const SC_CLIENT_ID_REDIS_KEY = "music:sc:client_id";
const SC_CLIENT_ID_REDIS_TTL_SEC = 6 * 60 * 60; // 6 hours (21600s)
const SC_WIDGET_PLAYER_URL =
  "https://w.soundcloud.com/player/?url=https%3A//api.soundcloud.com/tracks/293";

function matchSoundCloudClientId(body: string): string | null {
  const m =
    body.match(/"clientId"\s*:\s*"([A-Za-z0-9]{20,48})"/) ||
    body.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{20,48})["']/) ||
    body.match(/client_id=([A-Za-z0-9]{20,48})/);
  return m?.[1] ?? null;
}

async function resolveSoundCloudClientId(forceRefresh = false): Promise<string | null> {
  const envId = process.env.SOUNDCLOUD_CLIENT_ID?.trim();
  if (envId && /^[A-Za-z0-9]{16,64}$/.test(envId)) return envId;

  const redis = getRedis();

  if (forceRefresh) {
    _scClientId = null;
    _scClientIdExpiresAt = 0;
    if (redis) {
      await redis.del(SC_CLIENT_ID_REDIS_KEY).catch((error: unknown) => {
        emitMusicFailure({
          event: "music_provider",
          stage: "provider_resolution",
          error,
          failureReason: "soundcloud_client_id_cache_delete_failed",
          details: { provider: "soundcloud", operation: "client_id_redis_delete" },
        });
      });
    }
  } else {
    if (_scClientId && Date.now() < _scClientIdExpiresAt) {
      return _scClientId;
    }
    if (redis) {
      try {
        const cached = await redis.get<string>(SC_CLIENT_ID_REDIS_KEY);
        if (typeof cached === "string" && /^[A-Za-z0-9]{16,64}$/.test(cached)) {
          _scClientId = cached;
          _scClientIdExpiresAt = Date.now() + SC_CLIENT_ID_TTL_MS;
          return cached;
        }
      } catch (error) {
        // Continue to scrape if Redis read fails
        emitMusicFailure({
          event: "music_provider",
          stage: "provider_resolution",
          error,
          failureReason: "soundcloud_client_id_cache_read_failed",
          details: { provider: "soundcloud", operation: "client_id_redis_read" },
        });
      }
    }
  }

  const doFetch = getFetch();
  const cacheAndReturn = async (cid: string) => {
    _scClientId = cid;
    _scClientIdExpiresAt = Date.now() + SC_CLIENT_ID_TTL_MS;
    if (redis) {
      await redis
        .set(SC_CLIENT_ID_REDIS_KEY, cid, { ex: SC_CLIENT_ID_REDIS_TTL_SEC })
        .catch((error: unknown) => {
          emitMusicFailure({
            event: "music_provider",
            stage: "provider_resolution",
            error,
            failureReason: "soundcloud_client_id_cache_write_failed",
            details: { provider: "soundcloud", operation: "client_id_redis_write" },
          });
        });
    }
    return cid;
  };

  // 1) Fast path: mobile SoundCloud HTML
  try {
    const mobRes = await doFetch("https://m.soundcloud.com", {
      headers: { "User-Agent": MOBILE_SAFARI_UA, Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(4_000),
    });
    if (mobRes.ok) {
      const cid = matchSoundCloudClientId(await mobRes.text());
      if (cid) return await cacheAndReturn(cid);
    }
  } catch (error) {
    // Fallback to lightweight widget player page
    emitMusicFailure({
      event: "music_provider",
      stage: "provider_resolution",
      error,
      failureReason: "soundcloud_client_id_embed_fetch_failed",
      details: { provider: "soundcloud", operation: "client_id_mobile_scrape" },
    });
  }

  // 2) Lightweight widget player page & its script assets
  try {
    const widgetRes = await doFetch(SC_WIDGET_PLAYER_URL, {
      headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(4_000),
    });
    if (widgetRes.ok) {
      const html = await widgetRes.text();
      const inlineCid = matchSoundCloudClientId(html);
      if (inlineCid) return await cacheAndReturn(inlineCid);

      const widgetScripts = [
        ...html.matchAll(/src="(https:\/\/(?:w\.soundcloud\.com|widget\.sndcdn\.com)\/[^"]+\.js)"/g),
      ].map((m) => m[1]);
      for (const scriptUrl of widgetScripts.slice(-3).reverse()) {
        if (!isSafeHttpUrl(scriptUrl)) continue;
        const jsRes = await doFetch(scriptUrl, {
          headers: { "User-Agent": BROWSER_UA },
          signal: AbortSignal.timeout(4_000),
        });
        if (!jsRes.ok) continue;
        const cid = matchSoundCloudClientId(await jsRes.text());
        if (cid) return await cacheAndReturn(cid);
      }
    }
  } catch (error) {
    // Fallback to desktop JS bundle scrape
    emitMusicFailure({
      event: "music_provider",
      stage: "provider_resolution",
      error,
      failureReason: "soundcloud_client_id_widget_fetch_failed",
      details: { provider: "soundcloud", operation: "client_id_widget_scrape" },
    });
  }

  // 3) Desktop SoundCloud main bundle fallback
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
        const cid = matchSoundCloudClientId(await jsRes.text());
        if (cid) return await cacheAndReturn(cid);
      }
    }
  } catch (error) {
    emitMusicFailure({
      event: "music_provider",
      stage: "provider_resolution",
      error,
      failureReason: "soundcloud_client_id_bundle_fetch_failed",
      details: { provider: "soundcloud", operation: "client_id_bundle_scrape" },
    });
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
  kind?: string;
  title?: string;
  permalink_url?: string;
  duration?: number;
  full_duration?: number;
  policy?: string;
  streamable?: boolean;
  artwork_url?: string | null;
  track_authorization?: string;
  release_date?: string | null;
  display_date?: string | null;
  start_date?: string | null;
  created_at?: string | null;
  user?: { username?: string | null };
  publisher_metadata?: { artist?: string | null; release_title?: string | null };
  media?: { transcodings?: SoundCloudTranscoding[] };
};

/** SoundCloud تاریخ انتشار را در یکی از فیلدهای زیر می‌فرستد */
function pickSoundCloudReleaseDate(item: SoundCloudTrackItem): string | undefined {
  return (
    normalizeReleaseDate(item.release_date) ??
    normalizeReleaseDate(item.display_date) ??
    normalizeReleaseDate(item.start_date) ??
    normalizeReleaseDate(item.created_at)
  );
}

/**
 * آیا نام خوانندهٔ هدف با متن کاندیدا از طریق نگاشت لاتین↔فارسی هم‌ارز است؟
 * (مثلاً هدف «شایع» و کاندیدای لاتینِ «Shayea») — برای الزام تطابق خواننده بدون جریمهٔ ناعادلانه.
 */
function isAliasEquivalentArtist(targetArtistClean: string, candidateTextLower: string): boolean {
  if (!targetArtistClean) return false;
  const targetNorm = normalizeMusicText(targetArtistClean).toLowerCase();
  // خوانندهٔ هدف لاتین است و معادل فارسی‌اش در کاندیدا آمده
  const targetFa = resolvePersianArtistAlias(targetArtistClean);
  if (targetFa && candidateTextLower.includes(normalizeMusicText(targetFa).toLowerCase())) {
    return true;
  }
  // کاندیدا لاتین است و معادل فارسیِ خوانندهٔ داخل آن با هدف برابر است
  const candidateFa = resolvePersianArtistAlias(candidateTextLower);
  if (candidateFa && normalizeMusicText(candidateFa).toLowerCase() === targetNorm) {
    return true;
  }
  return false;
}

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
  if (durMs > 0 && (durMs < 15_000 || durMs > 20 * 60 * 1000)) return -10_000;
  // Reject 30-second Go+ snipped previews
  if (fullDurMs > 0 && durMs > 0 && fullDurMs > durMs + 5_000) return -10_000;

  const transcodings = (item.media?.transcodings ?? []).filter((t) => !t.snipped && t.url);
  if (transcodings.length === 0) return -10_000;

  const candidateText = normalizeMusicText(
    `${item.publisher_metadata?.artist ?? ""} ${item.user?.username ?? ""} ${item.title}`
  ).toLowerCase();
  const cleanTitleStr = cleanTrackQuery("", targetTitle);
  const cleanArtistStr =
    targetArtist && targetArtist !== "Unknown Artist" ? cleanTrackQuery(targetArtist, "") : "";
  const queryContext = normalizeMusicText(`${cleanArtistStr} ${cleanTitleStr} ${rawQuery ?? ""}`).toLowerCase();

  const titleTokens = extractTokens(cleanTitleStr || targetTitle);
  const artistTokens = cleanArtistStr ? extractTokens(cleanArtistStr) : [];

  let matchedTitle = 0;
  for (const tok of titleTokens) {
    if (candidateText.includes(tok)) matchedTitle++;
  }
  let matchedArtist = 0;
  for (const tok of artistTokens) {
    if (candidateText.includes(tok)) matchedArtist++;
  }

  let matchedRaw = 0;
  const rawTokens =
    rawQuery && classifyUserInput(rawQuery).kind !== "lyrics"
      ? extractTokens(cleanTrackQuery("", rawQuery) || rawQuery)
      : [];
  for (const tok of rawTokens) {
    if (candidateText.includes(tok)) matchedRaw++;
  }

  // A matching artist/raw query must never substitute for the requested title.
  const titleWords = extractTokens(item.title);
  const exactTitleMatches = titleTokens.filter((t) => titleWords.includes(t)).length;
  if (titleTokens.length && exactTitleMatches / titleTokens.length < 0.8) return -5_000;

  // الزام تطابق خواننده (W-03): اگر خوانندهٔ هدف معلوم است، کاندیدای بدون هیچ تطابق
  // خواننده‌ای (و بدون هم‌ارزی لاتین/فارسی) رد می‌شود تا همنامِ خوانندهٔ دیگر نیاید.
  if (
    artistTokens.length > 0 &&
    matchedArtist === 0 &&
    !isAliasEquivalentArtist(cleanArtistStr, candidateText)
  ) {
    return -5_000;
  }

  let score = matchedTitle * 30 + matchedArtist * 20 + matchedRaw * 15;
  if (titleTokens.length > 0 && matchedTitle === titleTokens.length) score += 35;
  if (artistTokens.length > 0 && matchedArtist === artistTokens.length) score += 20;

  const hasProgressiveMp3 = transcodings.some(
    (t) => t.format?.protocol === "progressive" && (t.format?.mime_type ?? "").includes("audio/mpeg")
  );
  if (hasProgressiveMp3) score += 25;

  // An independently known recording duration is a hard match signal; a
  // different/full-length upload must not win on text alone.
  if (expectedDurationSec && expectedDurationSec > 0) {
    const candidateDurationSec = durMs > 0 ? durMs / 1000 : undefined;
    if (!isDurationWithinTolerance(candidateDurationSec, expectedDurationSec, 45, 0.25)) {
      return -5_000;
    }
    const diffSec = Math.abs(candidateDurationSec! - expectedDurationSec);
    if (diffSec <= 5) score += 45;
    else if (diffSec <= 15) score += 25;
    else if (diffSec > 30) score -= 25;
  }

  const penalties = ["slowed", "nightcore", "8d", "karaoke", "cover", "remix", "live"];
  for (const p of penalties) {
    if (candidateText.includes(p) && !queryContext.includes(p)) {
      score -= 10;
    }
  }

  return score;
}

async function resolveSoundCloudStreamFromItem(
  item: SoundCloudTrackItem,
  clientId: string
): Promise<SourcedMp3 | null> {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null) => {
    emitProviderOutcome({
      provider: "soundcloud-stream",
      startedAt,
      attempts,
      result,
      details: { resolver: "resolveSoundCloudStreamFromItem" },
    });
    return result;
  };
  const doFetch = getFetch();
  const transcodings = (item.media?.transcodings ?? []).filter(
    (t) => !t.snipped && typeof t.url === "string" && isSafeHttpUrl(t.url)
  );
  if (transcodings.length === 0) {
    attempts.push({ attempt: "validate", status: "empty", failureReason: "no_transcodings" });
    return finish(null);
  }

  const ranked = [...transcodings].sort((a, b) => {
    const rank = (t: SoundCloudTranscoding) => {
      const proto = t.format?.protocol ?? "";
      const mime = t.format?.mime_type ?? "";
      let s = 0;
      if (proto === "progressive" && mime.includes("audio/mpeg")) s += 100;
      else if (proto === "progressive") s += 80;
      else if (proto === "hls" && mime.includes("audio/mpeg")) s += 60;
      else if (proto === "hls") s += 40;
      else return -100;
      if (t.quality === "hq") s += 15;
      return s;
    };
    return rank(b) - rank(a);
  });

  let transcodingIndex = 0;
  for (const t of ranked) {
    const proto = t.format?.protocol ?? "";
    const mime = t.format?.mime_type ?? "";
    const attemptName = `transcoding_${++transcodingIndex}`;
    if (proto !== "progressive" && proto !== "hls") {
      attempts.push({ attempt: attemptName, status: "empty", failureReason: "unsupported_protocol", optional: true });
      continue;
    }

    try {
      const endpoint = new URL(t.url!);
      endpoint.searchParams.set("client_id", clientId);
      if (item.track_authorization) {
        endpoint.searchParams.set("track_authorization", item.track_authorization);
      }
      if (!isSafeHttpUrl(endpoint.toString())) {
        attempts.push({ attempt: attemptName, status: "failure", failureReason: "invalid_stream_endpoint", optional: true });
        continue;
      }

      const streamRes = await doFetch(endpoint.toString(), {
        headers: {
          Origin: "https://soundcloud.com",
          Referer: "https://soundcloud.com/",
          "User-Agent": BROWSER_UA,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(5_500),
      });
      if (!streamRes.ok) {
        attempts.push(musicHttpAttempt(attemptName, streamRes, "http_error", { optional: true }));
        continue;
      }

      let streamParseFailed = false;
      const streamJson = (await streamRes.json().catch(() => {
        streamParseFailed = true;
        return null;
      })) as { url?: string } | null;
      if (streamParseFailed || !isSafeHttpUrl(streamJson?.url)) {
        attempts.push({
          attempt: attemptName,
          status: streamParseFailed ? "failure" : "empty",
          failureReason: streamParseFailed ? "json_parse_error" : "missing_stream_url",
          httpStatus: streamRes.status,
          optional: true,
        });
        continue;
      }
      attempts.push({ attempt: attemptName, status: "success", httpStatus: streamRes.status });

      const isHls = proto === "hls" || /\.m3u8(?:$|\?)/i.test(streamJson.url);
      const parsedMeta = parseArtistAndTitle(
        item.title ?? "",
        item.publisher_metadata?.artist || item.user?.username
      );
      const rawArtwork = item.artwork_url?.replace(/-large\b/, "-t500x500");
      const releaseDate = pickSoundCloudReleaseDate(item);

      const fileExt: MusicAudioExtension = mime.includes("ogg")
        ? "ogg"
        : mime.includes("mp4") || mime.includes("aac")
          ? "m4a"
          : "mp3";

      return finish({
        mp3Url: streamJson.url,
        source: "soundcloud",
        qualityLabel: t.quality === "hq" ? "256kbps" : "MP3",
        fileExtension: fileExt,
        preferStreamUpload: isHls,
        title: parsedMeta.title,
        artist: parsedMeta.artist !== "Unknown Artist" ? parsedMeta.artist : undefined,
        durationSec: item.duration ? Math.round(item.duration / 1000) : undefined,
        coverUrl: isSafeHttpUrl(rawArtwork) ? rawArtwork : undefined,
        coverThumbUrl: toSmallCoverUrl(rawArtwork),
        releaseDate,
      });
    } catch (error) {
      attempts.push(musicErrorAttempt(attemptName, error, { optional: true }));
      continue;
    }
  }

  return finish(null);
}

type ProviderSearchOutcome = { result: SourcedMp3 | null; cacheableNegative: boolean };

async function searchSoundCloudMp3Uncached(
  track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec"> & { identifiedBy?: IdentifiedTrack["identifiedBy"] },
  rawQuery?: string
): Promise<ProviderSearchOutcome> {
  return withinMusicScope(async () => {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null, failureReason?: string) => {
    emitProviderOutcome({
      provider: "soundcloud",
      startedAt,
      attempts,
      result,
      failureReason: failureReason ?? null,
      details: { resolver: "searchSoundCloudMp3" },
    });
    return result;
  };
  const complete = (result: SourcedMp3 | null, failureReason?: string): ProviderSearchOutcome => {
    const finished = finish(result, failureReason);
    return {
      result: finished,
      cacheableNegative: finished !== null || !attempts.some((attempt) => attempt.status === "failure"),
    };
  };
  let clientId = await resolveSoundCloudClientId(false);
  if (!clientId) {
    attempts.push({ attempt: "client_id", status: "empty", failureReason: "soundcloud_client_id_unavailable" });
    return complete(null, "soundcloud_client_id_unavailable");
  }

  const doFetch = getFetch();
  const queries: string[] = [];
  const searchArtist = "identifiedBy" in track && track.identifiedBy === "shazam"
    ? track.artist.replace(/\s+(?:music|official|topic|vevo)$/iu, "").trim()
    : track.artist;
  const primary = cleanTrackQuery(searchArtist, track.title);
  if (primary) queries.push(primary);

  const simplifiedQuery = simplifiedMusicSearchQuery(searchArtist, track.title);
  if (simplifiedQuery && !queries.includes(simplifiedQuery)) queries.push(simplifiedQuery);

  const persianAlias = resolvePersianArtistAlias(searchArtist);
  if (persianAlias && track.title) {
    const pq = cleanTrackQuery(persianAlias, track.title);
    if (pq && !queries.includes(pq)) queries.push(pq);
  }
  if (
    rawQuery &&
    classifyUserInput(rawQuery).kind !== "lyrics" &&
    !/^https?:\/\//i.test(rawQuery.trim())
  ) {
    const rq = cleanTrackQuery("", rawQuery) || normalizeMusicText(rawQuery);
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
        attempts.push({ attempt: "search_auth", status: "failure", failureReason: "soundcloud_client_id_rejected", httpStatus: res.status, optional: true });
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

      if (!res.ok) {
        attempts.push(musicHttpAttempt("search", res));
        continue;
      }
      let searchParseFailed = false;
      const json = (await res.json().catch(() => {
        searchParseFailed = true;
        return null;
      })) as { collection?: SoundCloudTrackItem[] } | null;
      if (searchParseFailed || !json) {
        attempts.push({ attempt: "search", status: "failure", failureReason: "json_parse_error", httpStatus: res.status });
        continue;
      }
      const items = Array.isArray(json?.collection) ? json.collection : [];
      if (items.length === 0) {
        attempts.push({ attempt: "search", status: "empty", failureReason: "no_results", httpStatus: res.status });
        continue;
      }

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
        .filter((x) => x.score > -1_000)
        .sort((a, b) => b.score - a.score);

      for (const candidate of scored.slice(0, 3)) {
        const resolved = await resolveSoundCloudStreamFromItem(candidate.item, clientId);
        if (resolved) return complete(resolved);
      }
      attempts.push({ attempt: "search", status: "empty", failureReason: "no_stream_resolved", httpStatus: res.status });
    } catch (err) {
      attempts.push(musicErrorAttempt("search", err));
      console.warn("soundcloud search error:", err instanceof Error ? err.message : "unknown");
    }
  }

  return complete(null);
  });
}

export async function searchSoundCloudMp3(
  track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec"> & { identifiedBy?: IdentifiedTrack["identifiedBy"] },
  rawQuery?: string
): Promise<SourcedMp3 | null> {
  const key = providerResolutionKey("soundcloud", track, rawQuery);
  const recent = readProviderRecentResult(key);
  if (recent !== undefined) return recent;
  const pending = providerInFlight.get(key);
  if (pending) return pending;
  const generation = providerMemoGeneration;
  const work = (async () => {
    const outcome = await searchSoundCloudMp3Uncached(track, rawQuery);
    if (generation === providerMemoGeneration && (outcome.result !== null || outcome.cacheableNegative)) {
      providerRecentResults.set(key, {
        result: outcome.result,
        expiresAt: Date.now() + PROVIDER_RESULT_CACHE_TTL_MS,
      });
    }
    return outcome.result;
  })();
  providerInFlight.set(key, work);
  try {
    return await work;
  } finally {
    if (providerInFlight.get(key) === work) providerInFlight.delete(key);
  }
}

// ============================================================================
// ۳) JioSaavn Resolver (Official generateAuthToken + Public APIs + Pure-TS Fallback)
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

/** Pure-TS DES-ECB fallback (never uses OpenSSL des-ecb cipher) */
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
    release_date?: string;
    release_year?: string | number;
    "320kbps"?: string | boolean;
    music?: string;
    singers?: string;
    artistMap?: {
      primary_artists?: { name?: string }[];
      artists?: { name?: string }[];
    };
  };
};

type PublicSaavnSongItem = {
  name?: string;
  title?: string;
  duration?: string | number;
  releaseDate?: string;
  primaryArtists?: string;
  artists?: { primary?: { name?: string }[]; all?: { name?: string }[] };
  image?: ({ quality?: string; url?: string; link?: string } | string)[];
  downloadUrl?: { quality?: string; url?: string; link?: string }[];
};

function scoreSaavnCandidate(
  candidateTitle: string,
  candidateArtists: string,
  candidateDurationSec: number,
  targetArtist: string,
  targetTitle: string,
  expectedDurationSec?: number,
  rawQuery?: string,
  allowArtistCreditedSingleWordTitle = false
): number {
  const sTitle = normalizeTrackIdentity(cleanTrackQuery("", decodeBasicEntities(candidateTitle)));
  const sArtists = normalizeTrackIdentity(decodeBasicEntities(candidateArtists));
  const titleTokens = extractTokens(normalizeTrackIdentity(cleanTrackQuery("", targetTitle) || targetTitle));
  const cleanTargetArtist = targetArtist.replace(/\s+(?:music|official|topic|vevo)$/iu, "").trim();
  const artistTokens =
    cleanTargetArtist && cleanTargetArtist !== "Unknown Artist"
      ? extractTokens(normalizeTrackIdentity(cleanTrackQuery(cleanTargetArtist, "")))
      : [];
  const queryLower = normalizeMusicText(`${targetArtist} ${targetTitle} ${rawQuery ?? ""}`).toLowerCase();

  let matchedTitle = 0;
  for (const tok of titleTokens) {
    if (sTitle.includes(tok)) matchedTitle++;
  }
  const candidateTitleTokens = extractTokens(sTitle);
  const exactTitleMatches = titleTokens.filter((t) => candidateTitleTokens.includes(t)).length;
  if (titleTokens.length && exactTitleMatches / titleTokens.length < 0.8) return -1_000;

  let matchedArtist = 0;
  for (const tok of artistTokens) {
    if (sArtists.includes(tok) || sTitle.includes(tok)) matchedArtist++;
  }

  // الزام تطابق خواننده (W-03): همنامِ خوانندهٔ دیگر رد می‌شود (با احتساب هم‌ارزی لاتین/فارسی)
  if (artistTokens.length > 0 && matchedArtist === 0) {
    const cleanArtistStr =
      targetArtist && targetArtist !== "Unknown Artist" ? cleanTrackQuery(targetArtist, "") : "";
    const haystack = normalizeMusicText(`${sArtists} ${sTitle}`).toLowerCase();
    if (!isAliasEquivalentArtist(cleanArtistStr, haystack)) return -1_000;
  }

  if (titleTokens.length === 1 && candidateTitleTokens.length > 1) {
    // Single-word titles are common (e.g. Babydoll). Permit the catalog title
    // to include credited artist tokens only for acoustically identified Shazam
    // tracks, while continuing to reject meaningful variants such as Remix.
    const extras = candidateTitleTokens.filter((token) => token !== titleTokens[0]);
    const targetArtistTokens = new Set(artistTokens);
    if (!allowArtistCreditedSingleWordTitle || matchedArtist === 0 ||
        extras.length === 0 || extras.some((token) => !targetArtistTokens.has(token))) {
      return -1_000;
    }
  }

  let score = matchedTitle * 30 + matchedArtist * 20;
  if (titleTokens.length > 0 && matchedTitle === titleTokens.length) score += 25;

  // Duration is an independent hard gate whenever the catalog supplied it.
  if (expectedDurationSec && expectedDurationSec > 0) {
    if (!isDurationWithinTolerance(candidateDurationSec, expectedDurationSec, 45, 0.25)) {
      return -1_000;
    }
    const diff = Math.abs(candidateDurationSec - expectedDurationSec);
    if (diff <= 5) score += 45;
    else if (diff <= 15) score += 25;
    else if (diff > 30) score -= 25;
  }

  if (sTitle.includes("karaoke") && !queryLower.includes("karaoke")) score -= 20;
  if ((sTitle.includes("tribute") || sArtists.includes("tribute")) && !queryLower.includes("tribute")) score -= 20;

  return score;
}

async function generateJioSaavnAuthUrl(encryptedMediaUrl: string): Promise<string | null> {
  const doFetch = getFetch();
  const authEndpoint = `https://www.jiosaavn.com/api.php?__call=song.generateAuthToken&url=${encodeURIComponent(encryptedMediaUrl)}&bitrate=320&api_version=4&_format=json&ctx=web6dot0&_marker=0`;
  try {
    const res = await doFetch(authEndpoint, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/json",
        Referer: "https://www.jiosaavn.com/",
      },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      emitMusicEvent({
        event: "music_provider",
        stage: "provider_resolution",
        status: "failure",
        failureReason: "jiosaavn_auth_http_error",
        details: {
          provider: "jiosaavn",
          operation: "generate_auth_token",
          attempt: "auth_token",
          httpStatus: res.status,
          contentType: responseContentType(res),
        },
      });
      return null;
    }
    let parseFailed = false;
    const json = (await res.json().catch(() => {
      parseFailed = true;
      return null;
    })) as { auth_url?: string; status?: string } | null;
    if (parseFailed || !json) {
      emitMusicEvent({
        event: "music_provider",
        stage: "provider_resolution",
        status: "failure",
        failureReason: "jiosaavn_auth_invalid_response",
        details: {
          provider: "jiosaavn",
          operation: "generate_auth_token",
          attempt: "auth_token_json",
          httpStatus: res.status,
        },
      });
      return null;
    }
    const raw = typeof json?.auth_url === "string" ? json.auth_url.trim().replace(/^http:\/\//i, "https://") : "";
    if (!isSafeHttpUrl(raw)) {
      emitMusicEvent({
        event: "music_provider",
        stage: "provider_resolution",
        status: "empty",
        failureReason: "jiosaavn_auth_url_missing",
        details: {
          provider: "jiosaavn",
          operation: "generate_auth_token",
          attempt: "auth_token_payload",
          httpStatus: res.status,
          responseShape: inspectSafeJsonResponseShape(json),
        },
      });
      return null;
    }
    return raw;
  } catch (error) {
    emitMusicFailure({
      event: "music_provider",
      stage: "provider_resolution",
      error,
      failureReason: "jiosaavn_auth_request_failed",
      details: { provider: "jiosaavn", operation: "generate_auth_token", attempt: "auth_token" },
    });
    return null;
  }
}

type PublicMirrorOutcome = { result: SourcedMp3 | null; hadNetworkFailure: boolean };

async function searchJioSaavnPublicMirrors(
  query: string,
  track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec"> & { identifiedBy?: IdentifiedTrack["identifiedBy"] },
  rawQuery?: string
): Promise<PublicMirrorOutcome> {
  const doFetch = getFetch();
  let hadNetworkFailure = false;
  const endpoints = [
    `https://saavn.dev/api/search/songs?query=${encodeURIComponent(query)}`,
    `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(query)}`,
  ];

  let mirrorIndex = 0;
  for (const endpoint of endpoints) {
    const attemptName = `mirror_${++mirrorIndex}`;
    try {
      const res = await fetchWithTransientRetry(doFetch, endpoint, {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
      }, {
        timeoutMs: 5_500,
        onRetry: (retryIndex) => emitMusicEvent({
          event: "music_provider",
          stage: "provider_resolution",
          status: "empty",
          failureReason: null,
          details: {
            provider: "jiosaavn",
            operation: "public_mirror_retry",
            attempt: `${attemptName}_retry_${retryIndex}`,
            retryable: true,
          },
        }),
      });
      if (!res.ok) {
        emitMusicEvent({
          event: "music_provider",
          stage: "provider_resolution",
          status: "failure",
          failureReason: "jiosaavn_mirror_http_error",
          details: {
            provider: "jiosaavn",
            operation: "public_mirror_search",
            attempt: attemptName,
            httpStatus: res.status,
            contentType: responseContentType(res),
          },
          level: "warn",
        });
        continue;
      }

      let parseFailed = false;
      const json = (await res.json().catch(() => {
        parseFailed = true;
        return null;
      })) as {
        data?: { results?: PublicSaavnSongItem[] };
        results?: PublicSaavnSongItem[];
      } | null;
      if (parseFailed || !json) {
        emitMusicEvent({
          event: "music_provider",
          stage: "provider_resolution",
          status: "failure",
          failureReason: "jiosaavn_mirror_invalid_response",
          details: {
            provider: "jiosaavn",
            operation: "public_mirror_search",
            attempt: attemptName,
            httpStatus: res.status,
          },
          level: "warn",
        });
        continue;
      }
      const items = json?.data?.results ?? json?.results ?? [];
      if (!Array.isArray(items) || items.length === 0) {
        emitMusicEvent({
          event: "music_provider",
          stage: "provider_resolution",
          status: "empty",
          failureReason: "jiosaavn_mirror_no_results",
          details: {
            provider: "jiosaavn",
            operation: "public_mirror_search",
            attempt: attemptName,
            httpStatus: res.status,
            responseShape: inspectSafeJsonResponseShape(json),
          },
        });
        continue;
      }

      const ranked = items
        .map((song) => {
          const dlList = Array.isArray(song.downloadUrl) ? song.downloadUrl : [];
          if (dlList.length === 0) return null;
          const titleStr = song.name || song.title || "";
          if (!titleStr) return null;
          const artistsStr = [
            song.primaryArtists ?? "",
            ...(song.artists?.primary ?? []).map((a) => a.name ?? ""),
            ...(song.artists?.all ?? []).map((a) => a.name ?? ""),
          ].join(" ");
          const durSec = Number(song.duration ?? 0);
          const score = scoreSaavnCandidate(
            titleStr,
            artistsStr,
            durSec,
            track.artist,
            track.title,
            track.durationSec,
            rawQuery,
            track.identifiedBy === "shazam"
          );
          if (score < 0) return null;
          return { song, dlList, titleStr, artistsStr, durSec, score };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .sort((a, b) => b.score - a.score);

      for (const candidate of ranked.slice(0, 2)) {
        const sortedUrls = [...candidate.dlList].sort((a, b) => {
          const bitrate = (q?: string) => Number((q || "").replace(/[^\d]/g, "")) || 0;
          return bitrate(b.quality) - bitrate(a.quality);
        });
        for (const item of sortedUrls) {
          const rawUrl = (item.url || item.link || "").trim().replace(/^http:\/\//i, "https://");
          if (!isSafeHttpUrl(rawUrl)) continue;
          const qNum = Number((item.quality || "").replace(/[^\d]/g, "")) || 0;
          const rawImg = Array.isArray(candidate.song.image)
            ? candidate.song.image[candidate.song.image.length - 1]
            : undefined;
          const imgUrl =
            typeof rawImg === "string"
              ? rawImg
              : rawImg?.url || rawImg?.link;
          const safeCover = imgUrl?.replace(/^http:\/\//i, "https://");

          return {
            result: {
              mp3Url: rawUrl,
              source: "jiosaavn",
              qualityLabel: qNum >= 320 ? "320kbps" : qNum >= 160 ? "160kbps" : "M4A",
              fileExtension: /\.mp3(?:$|\?)/i.test(rawUrl) ? "mp3" : "m4a",
              durationSec: candidate.durSec > 0 ? candidate.durSec : undefined,
              coverUrl: isSafeHttpUrl(safeCover) ? safeCover : undefined,
              coverThumbUrl: toSmallCoverUrl(safeCover),
              releaseDate: normalizeReleaseDate(candidate.song.releaseDate),
            },
            hadNetworkFailure,
          };
        }
      }
    } catch (error) {
      hadNetworkFailure = true;
      emitMusicFailure({
        event: "music_provider",
        stage: "provider_resolution",
        error,
        failureReason: "jiosaavn_mirror_request_failed",
        details: { provider: "jiosaavn", operation: "public_mirror_search", attempt: attemptName },
      });
      continue;
    }
  }

  return { result: null, hadNetworkFailure };
}

async function searchJioSaavnMp3Uncached(
  track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec" | "isPersian"> & { identifiedBy?: IdentifiedTrack["identifiedBy"] },
  rawQuery?: string
): Promise<ProviderSearchOutcome> {
  return withinMusicScope(async () => {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null, failureReason?: string) => {
    emitProviderOutcome({
      provider: "jiosaavn",
      startedAt,
      attempts,
      result,
      failureReason: failureReason ?? null,
      details: { resolver: "searchJioSaavnMp3" },
    });
    return result;
  };
  let sawNetworkFailure = false;
  const complete = (result: SourcedMp3 | null, failureReason?: string): ProviderSearchOutcome => {
    const finished = finish(result, failureReason);
    return {
      result: finished,
      cacheableNegative: finished !== null || (!sawNetworkFailure && !attempts.some((attempt) => attempt.status === "failure")),
    };
  };
  const searchArtist = track.identifiedBy === "shazam"
    ? track.artist.replace(/\s+(?:music|official|topic|vevo)$/iu, "").trim()
    : track.artist;
  let query = cleanTrackQuery(searchArtist, track.title);
  if ((!query || isPersianText(query)) && rawQuery && !/^https?:\/\//i.test(rawQuery.trim())) {
    const cleanedRaw = cleanTrackQuery("", rawQuery);
    if (cleanedRaw && !isPersianText(cleanedRaw)) {
      query = cleanedRaw;
    }
  }
  if (!query || isPersianText(query)) {
    attempts.push({ attempt: "validate", status: "empty", failureReason: "query_not_supported" });
    return complete(null, "query_not_supported");
  }

  const doFetch = getFetch();
  const apiUrl = new URL("https://www.jiosaavn.com/api.php");
  apiUrl.searchParams.set("__call", "search.getResults");
  apiUrl.searchParams.set("_format", "json");
  apiUrl.searchParams.set("_marker", "0");
  apiUrl.searchParams.set("api_version", "4");
  apiUrl.searchParams.set("ctx", "web6dot0");
  apiUrl.searchParams.set("n", "10");
  apiUrl.searchParams.set("q", query);

  try {
    const res = await fetchWithTransientRetry(doFetch, apiUrl.toString(), {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
    }, { timeoutMs: 5_500 });

    if (res.ok) {
      let parseFailed = false;
      const data = (await res.json().catch(() => {
        parseFailed = true;
        return null;
      })) as { results?: JioSaavnSongItem[] } | null;
      if (parseFailed || !data) {
        attempts.push({ attempt: "search", status: "failure", failureReason: "json_parse_error", httpStatus: res.status });
        return complete(null, "jiosaavn_invalid_response");
      }
      const results = Array.isArray(data?.results) ? data.results : [];

      const ranked = results
        .map((song) => {
          const enc = song.more_info?.encrypted_media_url;
          if (!enc || !song.title) return null;
          const primaryArtists = (song.more_info?.artistMap?.primary_artists ?? [])
            .map((a) => a.name ?? "")
            .join(" ");
          const artistsStr = `${primaryArtists} ${song.more_info?.singers ?? ""} ${song.subtitle ?? ""}`;
          const durSec = Number(song.more_info?.duration ?? 0);
          const score = scoreSaavnCandidate(
            song.title,
            artistsStr,
            durSec,
            track.artist,
            track.title,
            track.durationSec,
            rawQuery,
            track.identifiedBy === "shazam"
          );
          if (score < 0) return null;
          return { song, enc, durSec, score };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .sort((a, b) => b.score - a.score);

      for (const candidate of ranked.slice(0, 2)) {
        const has320 =
          candidate.song.more_info?.["320kbps"] === "true" ||
          candidate.song.more_info?.["320kbps"] === true;

        // Method 1 (Official API): song.generateAuthToken — zero DES cipher needed
        let directUrl = await generateJioSaavnAuthUrl(candidate.enc);

        // Extra fallback via Pure-TS DES (OpenSSL-free) if generateAuthToken was unavailable
        if (!directUrl) {
          const decrypted = decryptJioSaavnMediaUrl(candidate.enc);
          if (decrypted) {
            const upgraded = decrypted.replace(
              /_(?:12|48|96|160|320)(?=\.\w+(?:\?|$))/,
              has320 ? "_320" : "_160"
            );
            if (isSafeHttpUrl(upgraded)) directUrl = upgraded;
          }
        }

        if (!directUrl) {
          attempts.push({ attempt: "auth_token", status: "failure", failureReason: "jiosaavn_stream_url_unavailable" });
          continue;
        }

        const rawCover = candidate.song.image
          ?.replace(/\d+x\d+/, "500x500")
          .replace(/^http:\/\//i, "https://");

        // JioSaavn more_info.release_date دقیقاً YYYY-MM-DD است (و release_year فقط سال)
        const saavnReleaseDate =
          normalizeReleaseDate(candidate.song.more_info?.release_date) ??
          normalizeReleaseDate(candidate.song.more_info?.release_year);

        attempts.push({ attempt: "search", status: "success", httpStatus: res.status });
        return complete({
          mp3Url: directUrl,
          source: "jiosaavn",
          qualityLabel: has320 ? "320kbps" : "160kbps",
          fileExtension: "m4a",
          durationSec: candidate.durSec > 0 ? candidate.durSec : undefined,
          coverUrl: isSafeHttpUrl(rawCover) ? rawCover : undefined,
          coverThumbUrl: toSmallCoverUrl(rawCover),
          releaseDate: saavnReleaseDate,
        });
      }
      attempts.push({ attempt: "ranking", status: "empty", failureReason: "no_ranked_candidate", httpStatus: res.status });
    } else {
      attempts.push(musicHttpAttempt("search", res));
    }
  } catch (err) {
    sawNetworkFailure = true;
    attempts.push(musicErrorAttempt("search", err));
    console.warn("jiosaavn search error:", err instanceof Error ? err.message : "unknown");
  }

  // Method 2 (Public mirrors backup): saavn.dev + jiosaavn-api-privatecvc2.vercel.app
  const simpleQuery = simplifiedMusicSearchQuery(searchArtist, track.title);
  const mirrorQueries = [...new Set([query, simpleQuery].filter(Boolean))];
  let mirrorHit: SourcedMp3 | null = null;
  for (let index = 0; index < mirrorQueries.length && !mirrorHit; index++) {
    const mirrorOutcome = await searchJioSaavnPublicMirrors(mirrorQueries[index], track, rawQuery);
    sawNetworkFailure = sawNetworkFailure || mirrorOutcome.hadNetworkFailure;
    mirrorHit = mirrorOutcome.result;
    if (index > 0) emitMusicEvent({
      event: "music_provider",
      stage: "provider_resolution",
      status: mirrorHit ? "success" : "empty",
      failureReason: mirrorHit ? null : "no_result",
      details: {
        provider: "jiosaavn",
        operation: "simplified_fallback_query",
        fallbackSearched: true,
        fallbackIndex: index,
        resultReturned: Boolean(mirrorHit),
      },
    });
  }
  if (mirrorHit) {
    attempts.push({ attempt: "public_mirror", status: "success" });
    return complete(mirrorHit);
  }
  attempts.push({ attempt: "public_mirror", status: "empty", failureReason: "mirrors_empty" });
  return complete(null);
  });
}

export async function searchJioSaavnMp3(
  track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec" | "isPersian"> & { identifiedBy?: IdentifiedTrack["identifiedBy"] },
  rawQuery?: string
): Promise<SourcedMp3 | null> {
  const key = providerResolutionKey("jiosaavn", track, rawQuery);
  const recent = readProviderRecentResult(key);
  if (recent !== undefined) return recent;
  const pending = providerInFlight.get(key);
  if (pending) return pending;
  const generation = providerMemoGeneration;
  const work = (async () => {
    const outcome = await searchJioSaavnMp3Uncached(track, rawQuery);
    if (generation === providerMemoGeneration && (outcome.result !== null || outcome.cacheableNegative)) {
      providerRecentResults.set(key, {
        result: outcome.result,
        expiresAt: Date.now() + PROVIDER_RESULT_CACHE_TTL_MS,
      });
    }
    return outcome.result;
  })();
  providerInFlight.set(key, work);
  try {
    return await work;
  } finally {
    if (providerInFlight.get(key) === work) providerInFlight.delete(key);
  }
}

/** Wrapper convenient for direct calls & unit tests */
export async function fetchJioSaavnMp3(
  artist: string,
  title: string,
  durationSec?: number,
  rawQuery?: string
): Promise<SourcedMp3 | null> {
  return await searchJioSaavnMp3(
    { artist, title, durationSec, isPersian: isPersianText(`${artist} ${title}`) },
    rawQuery
  );
}

/** Wrapper convenient for direct calls & unit tests */
export async function fetchSoundCloudMp3(
  artist: string,
  title: string,
  durationSec?: number,
  rawQuery?: string
): Promise<SourcedMp3 | null> {
  return await searchSoundCloudMp3(
    { artist, title, durationSec },
    rawQuery
  );
}

// ============================================================================
// ۴) Direct YouTube Converters & Piped / InnerTube Audio Streams
// ============================================================================

export async function fetchOceanSaverVideoUrl(
  canonicalYtUrl: string,
  observer?: VideoProviderObserver
): Promise<string | null> {
  return withMusicVideoProviderTrace(observer, async (trace) => {
    if (!extractYoutubeVideoId(canonicalYtUrl)) {
      trace.attempts.push({ attempt: "validate", status: "empty", failureReason: "invalid_youtube_url" });
      return null;
    }
    const doFetch = getFetch();
    let activeAttempt = "initialize";
    let activeStartedAt = Date.now();
    let receivedResponse = false;
    const beginAttempt = (attempt: string) => {
      activeAttempt = attempt;
      activeStartedAt = Date.now();
      receivedResponse = false;
    };
    const afterResponseDetails = () => ({
      elapsedMs: diagnosticElapsedMs(activeStartedAt),
      responsePhase: "after_response" as const,
    });

    try {
      const initUrl = `https://p.oceansaver.in/ajax/download.php?format=480&url=${encodeURIComponent(canonicalYtUrl)}&api=dfcb6d76f2f6a9894gjkege8a4ab232222`;
      beginAttempt("initialize");
      const initRes = await doFetch(initUrl, {
        headers: { "User-Agent": BROWSER_UA, Referer: "https://ddownr.com/", Accept: "application/json" },
        signal: AbortSignal.timeout(3_500),
      });
      receivedResponse = true;
      if (!initRes.ok) {
        trace.attempts.push(musicVideoHttpAttempt("initialize", initRes, "http_error", afterResponseDetails()));
        return null;
      }
      let initJson: { success?: boolean | number; id?: string };
      try {
        initJson = (await initRes.json()) as { success?: boolean | number; id?: string };
      } catch (error) {
        const diagnostic = musicVideoErrorAttempt("initialize_json", error, afterResponseDetails());
        trace.attempts.push({
          ...diagnostic,
          // Receiving headers and then losing the body is a transport failure,
          // not malformed JSON; both happen after_response.
          failureReason: diagnostic.errorName === "SyntaxError" ? "json_parse_error" : diagnostic.failureReason,
          httpStatus: initRes.status,
        });
        return null;
      }
      if (initJson?.success === false || initJson?.success === 0) {
        trace.attempts.push({ attempt: "initialize", status: "failure", failureReason: "provider_rejected_request", httpStatus: initRes.status, ...afterResponseDetails() });
        return null;
      }
      if (!initJson?.id) {
        trace.attempts.push({ attempt: "initialize", status: "empty", failureReason: "missing_job_id", httpStatus: initRes.status, ...afterResponseDetails() });
        return null;
      }
      trace.attempts.push({ attempt: "initialize", status: "success", httpStatus: initRes.status, ...afterResponseDetails() });

      const progressUrl = `https://p.oceansaver.in/ajax/progress.php?id=${encodeURIComponent(initJson.id)}`;
      for (let i = 0; i < 5; i++) {
        if (i > 0) await sleep(Math.min(_oceanSaverPollDelayMs, 700));
        const attempt = `progress_${i + 1}`;
        beginAttempt(attempt);
        const progressRes = await doFetch(progressUrl, {
          headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
          signal: AbortSignal.timeout(2_500),
        });
        receivedResponse = true;
        if (!progressRes.ok) {
          trace.attempts.push(musicVideoHttpAttempt(attempt, progressRes, "http_error", afterResponseDetails()));
          break;
        }
        let progress: { success?: number; download_url?: string; text?: string };
        try {
          progress = (await progressRes.json()) as { success?: number; download_url?: string; text?: string };
        } catch (error) {
          const diagnostic = musicVideoErrorAttempt(`${attempt}_json`, error, afterResponseDetails());
          trace.attempts.push({
            ...diagnostic,
            failureReason: diagnostic.errorName === "SyntaxError" ? "json_parse_error" : diagnostic.failureReason,
            httpStatus: progressRes.status,
          });
          break;
        }
        if (progress.success === 1 && isSafeHttpUrl(progress.download_url)) {
          trace.attempts.push({ attempt, status: "success", httpStatus: progressRes.status, ...afterResponseDetails() });
          return progress.download_url;
        }
        if (progress.success === 1 && progress.download_url) {
          trace.sawInvalidOutputUrl = true;
          trace.attempts.push({ attempt, status: "failure", failureReason: "invalid_output_url", httpStatus: progressRes.status, ...afterResponseDetails() });
        } else {
          trace.attempts.push({
            attempt,
            status: "empty",
            failureReason: progress.success === 1 ? "missing_download_url" : "conversion_pending",
            httpStatus: progressRes.status,
            ...afterResponseDetails(),
          });
        }
        if (typeof progress.text === "string" && /\b(?:error|fail|unavailable)\b/i.test(progress.text)) {
          trace.attempts.push({ attempt: `${attempt}_status`, status: "failure", failureReason: "provider_reported_error", httpStatus: progressRes.status, ...afterResponseDetails() });
          break;
        }
      }
    } catch (err) {
      trace.attempts.push(musicVideoErrorAttempt(activeAttempt, err, {
        elapsedMs: diagnosticElapsedMs(activeStartedAt),
        responsePhase: receivedResponse ? "after_response" : "before_response",
      }));
      if (!observer) console.warn("oceansaver video resolver failed:", err instanceof Error ? err.message : "unknown");
    }
    return null;
  });
}

export async function fetchOceanSaverMp3(canonicalYtUrl: string): Promise<SourcedMp3 | null> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const attempts: DiagnosticAttempt[] = [];
    const finish = (result: SourcedMp3 | null) => {
      emitProviderOutcome({
        provider: "oceansaver",
        startedAt,
        attempts,
        result,
        details: { resolver: "fetchOceanSaverMp3" },
      });
      return result;
    };
    const doFetch = getFetch();
    try {
      const initUrl = `https://p.oceansaver.in/ajax/download.php?format=mp3&url=${encodeURIComponent(canonicalYtUrl)}&api=dfcb6d76f2f6a9894gjkege8a4ab232222`;
      const initRes = await doFetch(initUrl, {
        headers: {
          "User-Agent": BROWSER_UA,
          Referer: "https://ddownr.com/",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(5_500),
      });
      if (!initRes.ok) {
        attempts.push(musicHttpAttempt("initialize", initRes));
        return finish(null);
      }

      let initParseFailed = false;
      const initJson = (await initRes.json().catch(() => {
        initParseFailed = true;
        return null;
      })) as { success?: boolean | number; id?: string } | null;
      if (initParseFailed) {
        attempts.push({ attempt: "initialize", status: "failure", failureReason: "json_parse_error", httpStatus: initRes.status });
        return finish(null);
      }
      if (!initJson?.id || initJson.success === false || initJson.success === 0) {
        attempts.push({
          attempt: "initialize",
          status: initJson?.success === false || initJson?.success === 0 ? "failure" : "empty",
          failureReason: initJson?.success === false || initJson?.success === 0
            ? "provider_rejected_request"
            : "missing_job_id",
          httpStatus: initRes.status,
        });
        return finish(null);
      }
      attempts.push({ attempt: "initialize", status: "success", httpStatus: initRes.status });

      const progressUrl = `https://p.oceansaver.in/ajax/progress.php?id=${encodeURIComponent(initJson.id)}`;
      for (let i = 0; i < 10; i++) {
        if (i > 0) await sleep(_oceanSaverPollDelayMs);
        const attempt = `progress_${i + 1}`;
        const progRes = await doFetch(progressUrl, {
          headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
          signal: AbortSignal.timeout(4_500),
        });
        if (!progRes.ok) {
          attempts.push(musicHttpAttempt(attempt, progRes));
          break;
        }
        let progParseFailed = false;
        const prog = (await progRes.json().catch(() => {
          progParseFailed = true;
          return null;
        })) as {
          success?: number;
          download_url?: string;
          text?: string;
        } | null;
        if (progParseFailed) {
          attempts.push({ attempt, status: "failure", failureReason: "json_parse_error", httpStatus: progRes.status });
          break;
        }
        if (prog?.success === 1 && isSafeHttpUrl(prog.download_url)) {
          attempts.push({ attempt, status: "success", httpStatus: progRes.status });
          return finish({
            mp3Url: prog.download_url,
            source: "youtube-converter",
            qualityLabel: "MP3",
            fileExtension: "mp3",
          });
        }
        if (typeof prog?.text === "string" && /\b(?:error|fail|unavailable)\b/i.test(prog.text)) {
          attempts.push({ attempt, status: "failure", failureReason: "provider_reported_error", httpStatus: progRes.status });
          break;
        }
        attempts.push({
          attempt,
          status: prog?.success === 1 ? "failure" : "empty",
          failureReason: prog?.success === 1 ? "invalid_output_url" : "conversion_pending",
          httpStatus: progRes.status,
        });
      }
    } catch (error) {
      attempts.push(musicErrorAttempt("resolver", error));
    }
    return finish(null);
  });
}

export async function fetchCnvMp3(
  canonicalYtUrl: string,
  title?: string
): Promise<SourcedMp3 | null> {
  const videoId = extractYoutubeVideoId(canonicalYtUrl);
  if (!videoId) return null;

  const doFetch = getFetch();
  const headers = {
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
    Origin: "https://cnvmp3.com",
    Referer: "https://cnvmp3.com/",
    "User-Agent": BROWSER_UA,
  };

  const extractCnvUrl = (json: Record<string, unknown> | null | undefined): string | null => {
    if (!json || typeof json !== "object") return null;
    if (json.success === false) return null;
    const dataObj = (json.data ?? json.result ?? {}) as Record<string, unknown>;
    const candidates = [
      json.download_link,
      json.download_url,
      json.downloadUrl,
      json.server_path,
      json.url,
      dataObj.download_link,
      dataObj.download_url,
      dataObj.downloadUrl,
      dataObj.server_path,
      dataObj.url,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && isSafeHttpUrl(c)) return c;
    }
    return null;
  };

  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null) => {
    emitProviderOutcome({
      provider: "cnvmp3",
      startedAt,
      attempts,
      result,
      details: { resolver: "fetchCnvMp3" },
    });
    return result;
  };
  try {
    const checkRes = await fetchWithTransientRetry(doFetch, "https://cnvmp3.com/check_database.php", {
      method: "POST",
      headers,
      body: JSON.stringify({ youtube_id: videoId, quality: 1, formatValue: 1 }),
      signal: AbortSignal.timeout(5_000),
    });
    if (checkRes.ok) {
      const checkJson = (await checkRes.json().catch(() => null)) as Record<string, unknown> | null;
      const hit = extractCnvUrl(checkJson);
      if (hit) {
        attempts.push({ attempt: "check_database", status: "success", httpStatus: checkRes.status });
        return finish({
          mp3Url: hit,
          source: "cnvmp3",
          qualityLabel: "320kbps",
          fileExtension: "mp3",
          requestHeaders: { Referer: "https://cnvmp3.com/", Origin: "https://cnvmp3.com" },
        });
      }
      attempts.push({
        attempt: "check_database",
        status: "empty",
        failureReason: checkJson ? "missing_download_url" : "json_parse_error",
        httpStatus: checkRes.status,
      });
    } else {
      attempts.push(musicHttpAttempt("check_database", checkRes));
    }

    const dlRes = await fetchWithTransientRetry(doFetch, "https://cnvmp3.com/download_video_ucep.php", {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: canonicalYtUrl,
        youtube_id: videoId,
        quality: 1,
        title: (title ? cleanTrackQuery("", title) : "") || videoId,
        formatValue: 1,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (dlRes.ok) {
      const dlJson = (await dlRes.json().catch(() => null)) as Record<string, unknown> | null;
      const hit = extractCnvUrl(dlJson);
      if (hit) {
        attempts.push({ attempt: "download", status: "success", httpStatus: dlRes.status });
        return finish({
          mp3Url: hit,
          source: "cnvmp3",
          qualityLabel: "320kbps",
          fileExtension: "mp3",
          requestHeaders: { Referer: "https://cnvmp3.com/", Origin: "https://cnvmp3.com" },
        });
      }
      attempts.push({
        attempt: "download",
        status: "empty",
        failureReason: dlJson ? "missing_download_url" : "json_parse_error",
        httpStatus: dlRes.status,
      });
    } else {
      attempts.push(musicHttpAttempt("download", dlRes));
    }
  } catch (error) {
    attempts.push(musicErrorAttempt("resolver", error));
  }

  return finish(null);
}

const DEFAULT_PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://api.piped.private.coffee",
  "https://pipedapi.drgns.space",
];

type PipedAudioStream = {
  url?: string;
  mimeType?: string;
  format?: string;
  bitrate?: number;
  quality?: string;
  videoOnly?: boolean;
};

export async function fetchPipedAudio(
  videoIdOrUrl: string,
  options?: { youtubeMusic?: boolean }
): Promise<SourcedMp3 | null> {
  return withinMusicScope(async () => {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null) => {
    emitProviderOutcome({
      provider: "piped",
      startedAt,
      attempts,
      result,
      details: { resolver: "fetchPipedAudio" },
    });
    return result;
  };
  const videoId = extractYoutubeVideoId(videoIdOrUrl) ?? videoIdOrUrl;
  if (!videoId) return finish(null);
  const doFetch = getFetch();

  const customInstances = process.env.PIPED_API_URLS?.split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter((s) => isSafeHttpUrl(s));
  const instances = customInstances?.length
    ? [...new Set([...customInstances, ...DEFAULT_PIPED_INSTANCES])]
    : DEFAULT_PIPED_INSTANCES;

  let instanceIndex = 0;
  for (const base of instances) {
    const attemptName = `instance_${++instanceIndex}`;
    try {
      const res = await fetchWithTransientRetry(doFetch, `${base}/streams/${encodeURIComponent(videoId)}`, {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        attempts.push(musicHttpAttempt(attemptName, res));
        continue;
      }

      let parseFailed = false;
      const data = (await res.json().catch(() => {
        parseFailed = true;
        return null;
      })) as {
        audioStreams?: PipedAudioStream[];
        duration?: number;
        thumbnailUrl?: string;
      } | null;
      if (parseFailed || !data) {
        attempts.push({ attempt: attemptName, status: "failure", failureReason: "json_parse_error", httpStatus: res.status });
        continue;
      }
      const streams = (data?.audioStreams ?? []).filter(
        (s) => !s.videoOnly && typeof s.url === "string" && isSafeHttpUrl(s.url)
      );
      if (streams.length === 0) {
        attempts.push({ attempt: attemptName, status: "empty", failureReason: "no_audio_streams", httpStatus: res.status });
        continue;
      }

      const ranked = [...streams].sort((a, b) => {
        const score = (s: PipedAudioStream) => {
          const mime = (s.mimeType ?? "").toLowerCase();
          const fmt = (s.format ?? "").toLowerCase();
          let baseScore = 0;
          if (mime.includes("audio/mpeg") || fmt === "mp3") baseScore += 300;
          else if (mime.includes("audio/mp4") || fmt === "m4a" || fmt === "mp4") baseScore += 200;
          else if (mime.includes("audio/ogg") || fmt === "ogg") baseScore += 100;
          else if (mime.includes("audio/webm") || fmt === "webm") baseScore += 50;
          return baseScore + Math.min(99, Math.round(Number(s.bitrate ?? 0) / 3000));
        };
        return score(b) - score(a);
      });

      const best = ranked[0];
      if (!best?.url) {
        attempts.push({ attempt: attemptName, status: "empty", failureReason: "no_audio_streams", httpStatus: res.status });
        continue;
      }

      const mime = (best.mimeType ?? "").toLowerCase();
      const fmt = (best.format ?? "").toLowerCase();
      const fileExt: MusicAudioExtension =
        mime.includes("mpeg") || fmt === "mp3"
          ? "mp3"
          : mime.includes("mp4") || fmt === "m4a" || fmt === "mp4"
            ? "m4a"
            : mime.includes("ogg") || fmt === "ogg"
              ? "ogg"
              : mime.includes("webm") || fmt === "webm"
                ? "webm"
                : "m4a";

      const kbps = best.bitrate ? `${Math.round(best.bitrate / 1000)}kbps` : undefined;

      attempts.push({ attempt: attemptName, status: "success", httpStatus: res.status });
      return finish({
        mp3Url: best.url,
        source: options?.youtubeMusic ? "youtube-music" : "piped",
        qualityLabel: kbps || best.quality || fileExt.toUpperCase(),
        fileExtension: fileExt,
        preferStreamUpload: true,
        durationSec: typeof data.duration === "number" && data.duration > 0 ? data.duration : undefined,
        coverUrl: isSafeHttpUrl(data.thumbnailUrl) ? data.thumbnailUrl : undefined,
      });
    } catch (error) {
      attempts.push(musicErrorAttempt(attemptName, error));
      continue;
    }
  }

  return finish(null);
  });
}

async function fetchJsonConverterMp3(canonicalYtUrl: string): Promise<SourcedMp3 | null> {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null) => {
    emitProviderOutcome({
      provider: "jsonconverter",
      startedAt,
      attempts,
      result,
      details: { resolver: "fetchJsonConverterMp3" },
    });
    return result;
  };
  const doFetch = getFetch();
  const endpoints = [
    `https://prexzyapis.com/download/ytmp3?url=${encodeURIComponent(canonicalYtUrl)}`,
  ];

  let endpointIndex = 0;
  for (const endpoint of endpoints) {
    const attemptName = `endpoint_${++endpointIndex}`;
    try {
      const res = await doFetch(endpoint, {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(5_500),
      });
      if (!res.ok) {
        attempts.push(musicHttpAttempt(attemptName, res));
        continue;
      }
      let parseFailed = false;
      const json = (await res.json().catch(() => {
        parseFailed = true;
        return null;
      })) as Record<string, unknown> | null;
      if (parseFailed || !json) {
        attempts.push({ attempt: attemptName, status: "failure", failureReason: "json_parse_error", httpStatus: res.status });
        continue;
      }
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
        attempts.push({ attempt: attemptName, status: "success", httpStatus: res.status });
        return finish({
          mp3Url: hit,
          source: "youtube-converter",
          qualityLabel: "MP3",
          fileExtension: "mp3",
        });
      }
      attempts.push({
        attempt: attemptName,
        status: "empty",
        failureReason: "missing_download_url",
        httpStatus: res.status,
        responseShape: inspectSafeJsonResponseShape(json),
      });
    } catch (error) {
      attempts.push(musicErrorAttempt(attemptName, error));
      continue;
    }
  }
  return finish(null);
}

/** Direct progressive MP4 YouTube rendition (video + audio in one stream), when available. */
export async function fetchYoutubeProgressiveVideoUrl(
  videoId: string,
  observer?: VideoProviderObserver
): Promise<string | null> {
  return withMusicVideoProviderTrace(observer, async (trace) => {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      trace.attempts.push({ attempt: "validate", status: "empty", failureReason: "invalid_youtube_id" });
      return null;
    }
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
        ua: "com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iPhone OS 18_1_0 like Mac OS X;)",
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
            context: { client: {
              clientName: client.clientName,
              clientVersion: client.clientVersion,
              deviceMake: client.deviceMake,
              deviceModel: client.deviceModel,
              ...(client.androidSdkVersion ? { androidSdkVersion: client.androidSdkVersion } : {}),
              hl: "en",
              gl: "US",
            } },
          }),
          signal: AbortSignal.timeout(3_500),
        });
        if (!res.ok) {
          trace.attempts.push(musicVideoHttpAttempt(client.clientName, res));
          continue;
        }
        let data: {
          playabilityStatus?: { status?: unknown; reason?: unknown } | null;
          streamingData?: {
            formats?: { itag?: number; url?: string; mimeType?: string; qualityLabel?: string; bitrate?: number }[];
            adaptiveFormats?: unknown[];
          } | null;
        } | null;
        try {
          data = (await res.json()) as typeof data;
        } catch (error) {
          trace.attempts.push({ ...musicVideoErrorAttempt(`${client.clientName}_json`, error), failureReason: "json_parse_error", httpStatus: res.status });
          continue;
        }
        const rawPlayabilityReason = data?.playabilityStatus?.reason;
        const playabilityStatus = sanitizePlayabilityStatus(data?.playabilityStatus?.status);
        const streamingData = data?.streamingData;
        const streamingDataPresent = Boolean(
          streamingData && typeof streamingData === "object" && !Array.isArray(streamingData)
        );
        const rawFormats = streamingData?.formats;
        const rawAdaptiveFormats = streamingData?.adaptiveFormats;
        const hasFormatsArray = Array.isArray(rawFormats);
        const hasAdaptiveFormatsArray = Array.isArray(rawAdaptiveFormats);
        const formats = hasFormatsArray ? rawFormats : [];
        const adaptiveFormatsCount = hasAdaptiveFormatsArray ? rawAdaptiveFormats.length : 0;
        const playerDiagnostics: Pick<DiagnosticAttempt,
          | "playabilityStatus"
          | "playabilityReasonCode"
          | "playabilityReasonPresent"
          | "streamingDataPresent"
          | "formatsCount"
          | "adaptiveFormatsCount"
        > = {
          playabilityStatus,
          playabilityReasonCode: extractSafeProviderErrorCode({ code: rawPlayabilityReason }),
          playabilityReasonPresent: rawPlayabilityReason !== undefined && rawPlayabilityReason !== null && rawPlayabilityReason !== "",
          streamingDataPresent,
          formatsCount: formats.length,
          adaptiveFormatsCount,
        };
        if (formats.length === 0) {
          const playabilityFailure = playabilityStatus && playabilityStatus !== "OK"
            ? `playability_${playabilityStatus.toLowerCase()}`
            : null;
          const failureReason = playabilityFailure ??
            (!streamingDataPresent
              ? "missing_streaming_data"
              : adaptiveFormatsCount > 0
                ? "adaptive_formats_only"
                : !hasFormatsArray && !hasAdaptiveFormatsArray
                  ? "missing_format_arrays"
                  : !hasFormatsArray
                    ? "missing_formats_array"
                    : !hasAdaptiveFormatsArray
                      ? "empty_formats_without_adaptive_metadata"
                      : "empty_format_lists");
          trace.attempts.push({
            attempt: client.clientName,
            status: playabilityFailure ? "failure" : "empty",
            failureReason,
            httpStatus: res.status,
            ...playerDiagnostics,
          });
          continue;
        }
        for (const format of formats) {
          const mime = (format.mimeType ?? "").toLowerCase();
          const lowResolution = !format.qualityLabel || !/^(720|1080|1440|2160)p/i.test(format.qualityLabel);
          const otherwiseCompatible = mime.startsWith("video/mp4") && lowResolution && (/mp4a/.test(mime) || format.itag === 18);
          if (otherwiseCompatible && format.url && !isSafeHttpUrl(format.url)) trace.sawInvalidOutputUrl = true;
        }
        const candidates = formats
          .filter((format) => {
            const mime = (format.mimeType ?? "").toLowerCase();
            const hasAacAudio = /mp4a/.test(mime);
            const lowResolution = !format.qualityLabel || !/^(720|1080|1440|2160)p/i.test(format.qualityLabel);
            return isSafeHttpUrl(format.url) && mime.startsWith("video/mp4") && lowResolution && (hasAacAudio || format.itag === 18);
          })
          .sort((a, b) => {
            const height = (value?: string) => Number(/^(\d+)p/i.exec(value ?? "")?.[1] ?? 0);
            return height(b.qualityLabel) - height(a.qualityLabel) || (b.bitrate ?? 0) - (a.bitrate ?? 0);
          });
        const best = candidates[0];
        if (best?.url && isSafeHttpUrl(best.url)) {
          trace.attempts.push({ attempt: client.clientName, status: "success", httpStatus: res.status, ...playerDiagnostics });
          return best.url;
        }
        trace.attempts.push({
          attempt: client.clientName,
          status: trace.sawInvalidOutputUrl ? "failure" : "empty",
          failureReason: trace.sawInvalidOutputUrl ? "invalid_output_url" : "no_compatible_mp4_format",
          httpStatus: res.status,
          ...playerDiagnostics,
        });
      } catch (err) {
        trace.attempts.push(musicVideoErrorAttempt(client.clientName, err));
        if (!observer) console.warn("youtube progressive video resolver failed:", err instanceof Error ? err.message : "unknown");
        continue;
      }
    }
    return null;
  });
}

async function fetchYoutubeInnerTubeM4a(videoId: string): Promise<SourcedMp3 | null> {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null) => {
    emitProviderOutcome({
      provider: "youtube-innertube",
      startedAt,
      attempts,
      result,
      details: { resolver: "fetchYoutubeInnerTubeM4a" },
    });
    return result;
  };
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

  let clientIndex = 0;
  for (const client of clients) {
    const attemptName = `client_${++clientIndex}`;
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
      if (!res.ok) {
        attempts.push(musicHttpAttempt(attemptName, res));
        continue;
      }

      let parseFailed = false;
      const data = (await res.json().catch(() => {
        parseFailed = true;
        return null;
      })) as {
        streamingData?: {
          adaptiveFormats?: {
            itag?: number;
            url?: string;
            mimeType?: string;
            bitrate?: number;
          }[];
        };
      } | null;
      if (parseFailed || !data) {
        attempts.push({ attempt: attemptName, status: "failure", failureReason: "json_parse_error", httpStatus: res.status });
        continue;
      }
      const formats = data?.streamingData?.adaptiveFormats ?? [];
      const m4a =
        formats.find((f) => f.itag === 140 && isSafeHttpUrl(f.url)) ||
        formats
          .filter((f) => (f.mimeType ?? "").startsWith("audio/mp4") && isSafeHttpUrl(f.url))
          .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];

      if (m4a?.url && isSafeHttpUrl(m4a.url)) {
        attempts.push({ attempt: attemptName, status: "success", httpStatus: res.status });
        return finish({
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
        });
      }
      attempts.push({
        attempt: attemptName,
        status: "empty",
        failureReason: formats.length ? "no_audio_stream" : "no_streaming_data",
        httpStatus: res.status,
      });
    } catch (error) {
      attempts.push(musicErrorAttempt(attemptName, error));
      continue;
    }
  }
  return finish(null);
}

export async function fetchSecondaryYoutubeMp3(
  youtubeUrl: string,
  title?: string
): Promise<SourcedMp3[]> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const attempts: DiagnosticAttempt[] = [];
    const videoId = extractYoutubeVideoId(youtubeUrl);
    if (!videoId) {
      attempts.push({ attempt: "validate", status: "empty", failureReason: "invalid_youtube_url" });
      emitProviderOutcome({
        provider: "youtube-secondary",
        stage: "provider_resolution",
        startedAt,
        attempts,
        result: null,
        aggregate: true,
        details: { resolver: "fetchSecondaryYoutubeMp3", candidateCount: 0 },
      });
      return [];
    }
    const canonicalYtUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const providers: Array<{ name: string; task: Promise<SourcedMp3 | null> }> = [
      { name: "cnvmp3", task: fetchCnvMp3(canonicalYtUrl, title) },
      { name: "oceansaver", task: fetchOceanSaverMp3(canonicalYtUrl) },
      { name: "piped", task: fetchPipedAudio(videoId) },
      { name: "jsonconverter", task: fetchJsonConverterMp3(canonicalYtUrl) },
      { name: "youtube-innertube", task: fetchYoutubeInnerTubeM4a(videoId) },
    ];
    const settled = await Promise.allSettled(providers.map((entry) => entry.task));

    const hits: SourcedMp3[] = [];
    settled.forEach((r, index) => {
      const provider = providers[index].name;
      if (r.status === "fulfilled" && r.value) {
        hits.push(r.value);
      } else if (r.status === "rejected") {
        // Never drop a secondary-provider rejection silently.
        attempts.push(musicErrorAttempt(provider, r.reason));
      } else {
        attempts.push({ attempt: provider, status: "empty", failureReason: "no_result", optional: true });
      }
    });
    emitProviderOutcome({
      provider: "youtube-secondary",
      stage: "provider_resolution",
      startedAt,
      attempts,
      // The aggregate event describes the waterfall, not a single MP3 source.
      result: hits.length
        ? { source: "youtube-secondary", fileExtension: hits[0].fileExtension }
        : null,
      aggregate: true,
      failureReason: hits.length ? null : "secondary_providers_empty",
      details: {
        resolver: "fetchSecondaryYoutubeMp3",
        candidateCount: hits.length,
        fallbackSource: hits[0]?.source ?? null,
        succeededProviders: settled
          .map((r, index) => (r.status === "fulfilled" && r.value ? providers[index].name : null))
          .filter(Boolean),
        failedProviders: settled
          .map((r, index) => (r.status === "rejected" ? providers[index].name : null))
          .filter(Boolean),
      },
    });
    return hits;
  });
}

// ============================================================================
// ۵) Direct Music Link Metadata Resolvers (YouTube, Spotify, SoundCloud)
// ============================================================================

export async function fetchYoutubeOembed(videoId: string): Promise<{
  title: string;
  artist: string;
  thumbnailUrl?: string;
} | null> {
  if (!videoId) return null;
  const doFetch = getFetch();
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`;
  try {
    const res = await doFetch(oembedUrl, {
      headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(4_500),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    };
    if (!json?.title) return null;
    const parsed = parseArtistAndTitle(json.title, json.author_name);
    return {
      title: parsed.title,
      artist: parsed.artist,
      thumbnailUrl: isSafeHttpUrl(json.thumbnail_url) ? json.thumbnail_url : undefined,
    };
  } catch (error) {
    emitMusicFailure({
      event: "music_metadata",
      stage: "metadata_lookup",
      error,
      failureReason: "youtube_oembed_failed",
      details: { provider: "youtube-oembed", operation: "oembed" },
    });
    return null;
  }
}

/**
 * فال‌بک متادیتای ویدیوی یوتیوب وقتی oEmbed رسمی شکست می‌خورد (W-09):
 * اول oEmbed جایگزین (noembed)، بعد تگ‌های og صفحهٔ ویدیو.
 * هرگز با videoId به‌عنوان کوئری متنی سرچ نمی‌شود.
 */
export async function fetchYoutubePageMeta(videoId: string): Promise<{
  title: string;
  artist: string;
  thumbnailUrl?: string;
} | null> {
  if (!videoId) return null;
  const doFetch = getFetch();
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

  // 1) oEmbed جایگزین (noembed)
  try {
    const res = await doFetch(`https://noembed.com/embed?url=${encodeURIComponent(watchUrl)}`, {
      headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(4_500),
    });
    if (res.ok) {
      const json = (await res.json().catch(() => null)) as {
        title?: string;
        author_name?: string;
        thumbnail_url?: string;
      } | null;
      if (json?.title) {
        const parsed = parseArtistAndTitle(json.title, json.author_name);
        return {
          title: parsed.title,
          artist: parsed.artist,
          thumbnailUrl: isSafeHttpUrl(json.thumbnail_url) ? json.thumbnail_url : undefined,
        };
      }
    }
  } catch (error) {
    // Fall through to page meta tags
    emitMusicFailure({
      event: "music_metadata",
      stage: "metadata_lookup",
      error,
      failureReason: "youtube_noembed_failed",
      details: { provider: "noembed", operation: "oembed_fallback" },
    });
  }

  // 2) تگ‌های Open Graph صفحهٔ ویدیو
  try {
    const res = await doFetch(watchUrl, {
      headers: { Accept: "text/html", "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(4_500),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const ogTitle = extractMetaTag(html, "og:title");
    if (!ogTitle) return null;
    const cleaned = ogTitle.replace(/\s*-\s*YouTube\s*$/i, "").trim();
    if (!cleaned) return null;
    const parsed = parseArtistAndTitle(cleaned, undefined);
    const ogImage = extractMetaTag(html, "og:image");
    return {
      title: parsed.title,
      artist: parsed.artist,
      thumbnailUrl: isSafeHttpUrl(ogImage ?? undefined) ? ogImage! : undefined,
    };
  } catch (error) {
    emitMusicFailure({
      event: "music_metadata",
      stage: "metadata_lookup",
      error,
      failureReason: "youtube_page_meta_failed",
      details: { provider: "youtube-page", operation: "page_meta" },
    });
    return null;
  }
}

function extractMetaTag(html: string, nameOrProp: string): string | null {
  const escaped = nameOrProp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(
      `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
      "i"
    ),
    new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
      "i"
    ),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m?.[1]) return decodeBasicEntities(m[1].trim());
  }
  return null;
}

function parseSpotifyEmbedHtml(html: string): {
  title?: string;
  artist?: string;
  primaryArtist?: string;
  featuredArtists?: string[];
  durationSec?: number;
  coverUrl?: string;
  releaseDate?: string;
} {
  const out: {
    title?: string;
    artist?: string;
    primaryArtist?: string;
    featuredArtists?: string[];
    durationSec?: number;
    coverUrl?: string;
    releaseDate?: string;
  } = {};

  // 1) Try Next.js __NEXT_DATA__ JSON inside Spotify embed
  const nextDataMatch = html.match(
    /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (nextDataMatch?.[1]) {
    try {
      const json = JSON.parse(nextDataMatch[1]) as {
        props?: {
          pageProps?: {
            state?: {
              data?: {
                entity?: {
                  name?: string;
                  title?: string;
                  subtitle?: string;
                  duration?: number;
                  releaseDate?: string;
                  release_date?: string;
                  released_at?: string;
                  artists?: { name?: string }[];
                  visualIdentity?: { image?: { url?: string }[] };
                  coverArt?: { sources?: { url?: string }[] };
                };
              };
            };
          };
        };
      };
      const entity = json?.props?.pageProps?.state?.data?.entity;
      if (entity) {
        if (typeof entity.name === "string" && entity.name.trim()) {
          out.title = normalizeMusicText(entity.name);
        } else if (typeof entity.title === "string" && entity.title.trim()) {
          out.title = normalizeMusicText(entity.title);
        }
        const artistNames = (entity.artists ?? [])
          .map((a) => a.name?.trim())
          .filter((n): n is string => Boolean(n));
        if (artistNames.length > 0) {
          out.artist = normalizeMusicText(artistNames.join(", "));
          out.primaryArtist = normalizeMusicText(artistNames[0]);
          out.featuredArtists = artistNames.slice(1).map((name) => normalizeMusicText(name));
        } else if (typeof entity.subtitle === "string" && entity.subtitle.trim()) {
          out.artist = normalizeMusicText(entity.subtitle);
        }
        if (typeof entity.duration === "number" && entity.duration > 0) {
          out.durationSec =
            entity.duration > 10_000
              ? Math.round(entity.duration / 1000)
              : Math.round(entity.duration);
        }
        const cover =
          entity.coverArt?.sources?.[0]?.url || entity.visualIdentity?.image?.[0]?.url;
        if (isSafeHttpUrl(cover)) out.coverUrl = cover;
        const rawRelease = entity.releaseDate || entity.release_date || entity.released_at;
        out.releaseDate = normalizeReleaseDate(rawRelease);
      }
    } catch {
      // Fallback to regex / meta extraction
    }
  }

  // 2) Fallback: inline JSON keys or meta tags
  if (!out.title) {
    const ogTitle = extractMetaTag(html, "og:title");
    if (ogTitle) {
      const cleaned = ogTitle.replace(/\s*\|\s*Spotify$/i, "").trim();
      const byMatch = cleaned.match(/^(.+?)\s*-\s*song(?:\s+and\s+lyrics)?\s+by\s+(.+)$/i);
      if (byMatch) {
        out.title = normalizeMusicText(byMatch[1]);
        out.artist = out.artist || normalizeMusicText(byMatch[2]);
      } else {
        out.title = normalizeMusicText(cleaned);
      }
    }
  }

  if (!out.artist) {
    const ogDesc = extractMetaTag(html, "og:description");
    // Format: "Listen to <Title> on Spotify. <Artist> · Song · <Year>."
    if (ogDesc) {
      const dotMatch = ogDesc.match(/on Spotify\.\s*([^·|]+?)\s*·\s*(?:Song|Single|Track)/i);
      if (dotMatch?.[1]) {
        out.artist = normalizeMusicText(dotMatch[1]);
      }
    }
    const musicianDesc = extractMetaTag(html, "music:musician_description");
    if (!out.artist && musicianDesc) {
      out.artist = normalizeMusicText(musicianDesc);
    }
  }

  if (!out.title) {
    const titleTagMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (titleTagMatch?.[1]) {
      const raw = decodeBasicEntities(titleTagMatch[1]).replace(/\s*\|\s*Spotify$/i, "").trim();
      const byMatch = raw.match(/^(.+?)(?:\s*-\s*song(?:\s+and\s+lyrics)?)?\s+by\s+(.+)$/i);
      if (byMatch) {
        out.title = normalizeMusicText(byMatch[1]);
        out.artist = out.artist || normalizeMusicText(byMatch[2]);
      } else if (raw && raw.toLowerCase() !== "spotify") {
        out.title = normalizeMusicText(raw);
      }
    }
  }

  if (!out.coverUrl) {
    const ogImage = extractMetaTag(html, "og:image");
    if (isSafeHttpUrl(ogImage)) out.coverUrl = ogImage;
  }

  if (!out.durationSec) {
    const durTag = extractMetaTag(html, "music:duration");
    if (durTag && Number(durTag) > 0) out.durationSec = Math.round(Number(durTag));
  }

  if (!out.releaseDate) {
    const metaDate =
      extractMetaTag(html, "music:release_date") ||
      extractMetaTag(html, "og:release_date") ||
      extractMetaTag(html, "article:published_time");
    out.releaseDate = normalizeReleaseDate(metaDate);
  }

  if (!out.releaseDate) {
    // inline JSON inside the embed payload ({"release_date":"2011-06-15"...})
    const inline =
      html.match(/"release_date"\s*:\s*"([^"]{4,40})"/i)?.[1] ??
      html.match(/"releaseDate"\s*:\s*"?([0-9]{4}(?:-[0-9]{2}(?:-[0-9]{2})?)?)"?/i)?.[1];
    out.releaseDate = normalizeReleaseDate(inline);
  }

  if (!out.releaseDate) {
    // "… · Song · 2011." style year in the og:description
    const yearInDesc = extractMetaTag(html, "og:description")?.match(
      /·\s*(19|20)\d{2}\s*\.?\s*$/
    );
    if (yearInDesc?.[0]) out.releaseDate = normalizeReleaseDate(yearInDesc[0].replace(/[^\d]/g, ""));
  }

  return out;
}

export async function resolveSpotifyLinkMeta(
  link: Extract<ParsedMusicLink, { kind: "spotify" }>,
  observer?: SpotifyMetadataObserver
): Promise<IdentifiedTrack | null> {
  return withSpotifyMetadataTrace(observer, async (trace) => {
    const doFetch = getFetch();
    let trackId = link.trackId;

    // Resolve shortlinks like spotify.link/... or spoti.fi/...
    if (!trackId) {
      try {
        const res = await doFetch(link.url, {
          headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
          redirect: "follow",
          signal: AbortSignal.timeout(5_500),
        });
        if (res.url && isSafeHttpUrl(res.url)) {
          const m = res.url.match(/\/track\/([A-Za-z0-9]{22})/i);
          if (m?.[1]) trackId = m[1];
        }
        if (!trackId && res.ok) {
          const html = await res.text();
          const m = html.match(/open\.spotify\.com\/(?:intl-[a-z0-9-]+\/)?track\/([A-Za-z0-9]{22})/i);
          if (m?.[1]) trackId = m[1];
        }
        trace.attempts.push(trackId
          ? { attempt: "shortlink", status: "success", httpStatus: res.status }
          : { attempt: "shortlink", status: "empty", failureReason: "track_id_not_found", httpStatus: res.status });
      } catch (error) {
        trace.attempts.push(musicVideoErrorAttempt("shortlink", error));
        return null;
      }
    }

    if (!trackId) {
      trace.attempts.push({ attempt: "validate", status: "empty", failureReason: "missing_track_id" });
      return null;
    }

    const canonicalUrl = `https://open.spotify.com/track/${trackId}`;
    const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
    const embedUrl = `https://open.spotify.com/embed/track/${trackId}`;

    const [oembedRes, embedRes] = await Promise.allSettled([
      doFetch(oembedUrl, {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(4_500),
      }),
      doFetch(embedUrl, {
        headers: { Accept: "text/html", "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(5_500),
      }),
    ]);

    let oembedTitle = "";
    let oembedCover: string | undefined;
    if (oembedRes.status === "rejected") {
      trace.attempts.push(musicVideoErrorAttempt("oembed", oembedRes.reason));
    } else if (!oembedRes.value.ok) {
      trace.attempts.push(musicVideoHttpAttempt("oembed", oembedRes.value));
    } else {
      let parseFailed = false;
      const oj = (await oembedRes.value.json().catch((error: unknown) => {
        parseFailed = true;
        trace.attempts.push({ ...musicVideoErrorAttempt("oembed_json", error), failureReason: "json_parse_error", httpStatus: oembedRes.status === "fulfilled" ? oembedRes.value.status : null });
        return null;
      })) as { title?: string; thumbnail_url?: string } | null;
      if (oj?.title) oembedTitle = normalizeMusicText(oj.title);
      if (isSafeHttpUrl(oj?.thumbnail_url)) oembedCover = oj.thumbnail_url;
      if (!parseFailed) {
        trace.attempts.push(oj?.title
          ? { attempt: "oembed", status: "success", httpStatus: oembedRes.value.status }
          : { attempt: "oembed", status: "empty", failureReason: "missing_oembed_title", httpStatus: oembedRes.value.status });
      }
    }

    let embedMeta: ReturnType<typeof parseSpotifyEmbedHtml> = {};
    if (embedRes.status === "rejected") {
      trace.attempts.push(musicVideoErrorAttempt("embed", embedRes.reason));
    } else if (!embedRes.value.ok) {
      trace.attempts.push(musicVideoHttpAttempt("embed", embedRes.value));
    } else {
      embedMeta = parseSpotifyEmbedHtml(await embedRes.value.text());
      trace.attempts.push(embedMeta.title || embedMeta.artist
        ? { attempt: "embed", status: "success", httpStatus: embedRes.value.status, contentType: responseContentType(embedRes.value) }
        : { attempt: "embed", status: "empty", failureReason: "missing_embed_metadata", httpStatus: embedRes.value.status, contentType: responseContentType(embedRes.value) });
    }

    // Fallback to canonical open.spotify.com/track page meta tags if artist is still unknown
    if (!embedMeta.artist || !embedMeta.title) {
      try {
        const pageRes = await doFetch(canonicalUrl, {
          headers: { Accept: "text/html", "User-Agent": BROWSER_UA },
          signal: AbortSignal.timeout(5_000),
        });
        if (pageRes.ok) {
          const pageMeta = parseSpotifyEmbedHtml(await pageRes.text());
          embedMeta = {
            title: embedMeta.title || pageMeta.title,
            artist: embedMeta.artist || pageMeta.artist,
            primaryArtist: embedMeta.primaryArtist || pageMeta.primaryArtist,
            featuredArtists: embedMeta.featuredArtists?.length ? embedMeta.featuredArtists : pageMeta.featuredArtists,
            durationSec: embedMeta.durationSec ?? pageMeta.durationSec,
            coverUrl: embedMeta.coverUrl || pageMeta.coverUrl,
            releaseDate: embedMeta.releaseDate || pageMeta.releaseDate,
          };
          trace.attempts.push(pageMeta.title || pageMeta.artist
            ? { attempt: "canonical_page", status: "success", httpStatus: pageRes.status }
            : { attempt: "canonical_page", status: "empty", failureReason: "missing_page_metadata", httpStatus: pageRes.status });
        } else {
          trace.attempts.push(musicVideoHttpAttempt("canonical_page", pageRes));
        }
      } catch (error) {
        trace.attempts.push(musicVideoErrorAttempt("canonical_page", error));
      }
    }

    const finalTitle = cleanMediaTitle(embedMeta.title || oembedTitle) || embedMeta.title || oembedTitle;
    const finalArtist = embedMeta.artist || "Unknown Artist";
    if (!finalTitle) {
      trace.attempts.push({ attempt: "identity", status: "empty", failureReason: "missing_track_title" });
      return null;
    }

    return {
      title: finalTitle,
      artist: finalArtist,
      primaryArtist: embedMeta.primaryArtist,
      featuredArtists: embedMeta.featuredArtists,
      cacheKey: buildTrackCacheKey(finalArtist, finalTitle, undefined, trackId),
      isPersian: isLikelyPersianTrack(finalArtist, finalTitle),
      spotifyId: trackId,
      durationSec: embedMeta.durationSec,
      coverUrl: embedMeta.coverUrl || oembedCover,
      coverThumbUrl: toSmallCoverUrl(embedMeta.coverUrl || oembedCover),
      releaseDate: embedMeta.releaseDate,
      identifiedBy: "spotify",
      confidence: "high",
    };
  });
}

export async function resolveSoundCloudLinkTrack(
  link: Extract<ParsedMusicLink, { kind: "soundcloud" }>
): Promise<{
  track: IdentifiedTrack;
  mp3?: SourcedMp3;
  canonicalUrl: string;
} | null> {
  const doFetch = getFetch();
  let targetUrl = link.url;

  if (link.isShortLink) {
    try {
      const res = await doFetch(link.url, {
        headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
        redirect: "follow",
        signal: AbortSignal.timeout(5_000),
      });
      if (res.url && isSafeHttpUrl(res.url)) {
        const parsed = new URL(res.url);
        if (parsed.hostname.toLowerCase().includes("soundcloud.com")) {
          targetUrl = `${parsed.origin}${parsed.pathname}`;
        }
      }
    } catch (error) {
      // keep original
      emitMusicFailure({
        event: "music_provider",
        stage: "provider_resolution",
        error,
        failureReason: "soundcloud_shortlink_resolve_failed",
        details: { provider: "soundcloud", operation: "resolve_shortlink", optional: true },
      });
    }
  }

  // 1) Try official api-v2/resolve to grab exact track metadata + stream immediately
  let clientId = await resolveSoundCloudClientId(false);
  if (clientId) {
    try {
      const buildResolveUrl = (cid: string) =>
        `https://api-v2.soundcloud.com/resolve?url=${encodeURIComponent(targetUrl)}&client_id=${encodeURIComponent(cid)}`;

      const headers = {
        Origin: "https://soundcloud.com",
        Referer: "https://soundcloud.com/",
        "User-Agent": BROWSER_UA,
        Accept: "application/json",
      };

      let res = await doFetch(buildResolveUrl(clientId), {
        headers,
        signal: AbortSignal.timeout(5_500),
      });
      if ((res.status === 401 || res.status === 403) && !process.env.SOUNDCLOUD_CLIENT_ID) {
        const refreshed = await resolveSoundCloudClientId(true);
        if (refreshed && refreshed !== clientId) {
          clientId = refreshed;
          res = await doFetch(buildResolveUrl(clientId), {
            headers,
            signal: AbortSignal.timeout(5_500),
          });
        }
      }
      if (res.ok) {
        const item = (await res.json()) as SoundCloudTrackItem;
        if (item && item.kind === "track" && item.title) {
          const parsedMeta = parseArtistAndTitle(
            item.title,
            item.publisher_metadata?.artist || item.user?.username
          );
          const rawArtwork = item.artwork_url?.replace(/-large\b/, "-t500x500");
          const durSec = item.duration ? Math.round(item.duration / 1000) : undefined;
          const track: IdentifiedTrack = {
            title: parsedMeta.title,
            artist: parsedMeta.artist,
            cacheKey: buildTrackCacheKey(parsedMeta.artist, parsedMeta.title),
            isPersian: isLikelyPersianTrack(parsedMeta.artist, parsedMeta.title),
            durationSec: durSec,
            coverUrl: isSafeHttpUrl(rawArtwork) ? rawArtwork : undefined,
            coverThumbUrl: toSmallCoverUrl(rawArtwork),
            releaseDate: pickSoundCloudReleaseDate(item),
            identifiedBy: "catalog",
            confidence: "high",
          };
          const fullDurMs = Number(item.full_duration ?? item.duration ?? 0);
          const isFullTrack =
            item.policy !== "BLOCK" &&
            item.policy !== "SNIP" &&
            item.streamable !== false &&
            !(fullDurMs > 0 && item.duration && fullDurMs > item.duration + 5_000);

          const mp3 = isFullTrack
            ? await resolveSoundCloudStreamFromItem(item, clientId)
            : null;
          return { track, mp3: mp3 ?? undefined, canonicalUrl: item.permalink_url || targetUrl };
        }
      }
    } catch (error) {
      // Fallback to oEmbed
      emitMusicFailure({
        event: "music_provider",
        stage: "provider_resolution",
        error,
        failureReason: "soundcloud_resolve_api_failed",
        details: { provider: "soundcloud", operation: "resolve_api" },
      });
    }
  }

  // 2) Fallback: SoundCloud oEmbed (zero client_id needed)
  try {
    const oembedUrl = `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(targetUrl)}`;
    const res = await doFetch(oembedUrl, {
      headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(4_500),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        title?: string;
        author_name?: string;
        thumbnail_url?: string;
      };
      if (json?.title) {
        const parsed = parseArtistAndTitle(json.title, json.author_name);
        return {
          track: {
            title: parsed.title,
            artist: parsed.artist,
            cacheKey: buildTrackCacheKey(parsed.artist, parsed.title),
            isPersian: isLikelyPersianTrack(parsed.artist, parsed.title),
            coverUrl: isSafeHttpUrl(json.thumbnail_url) ? json.thumbnail_url : undefined,
            identifiedBy: "catalog",
            confidence: "high",
          },
          canonicalUrl: targetUrl,
        };
      }
    }
  } catch (error) {
    // Fallback to URL path slug
    emitMusicFailure({
      event: "music_provider",
      stage: "provider_resolution",
      error,
      failureReason: "soundcloud_oembed_failed",
      details: { provider: "soundcloud", operation: "oembed" },
    });
  }

  // 3) Last resort: parse slug from https://soundcloud.com/<artist>/<track>
  try {
    const parsedUrl = new URL(targetUrl);
    const segs = parsedUrl.pathname.split("/").filter(Boolean);
    if (segs.length >= 2) {
      const artist = decodeURIComponent(segs[0]).replace(/[-_]+/g, " ").trim();
      const title = decodeURIComponent(segs[1]).replace(/[-_]+/g, " ").trim();
      if (title) {
        return {
          track: {
            title,
            artist: artist || "Unknown Artist",
            cacheKey: buildTrackCacheKey(artist || "Unknown Artist", title),
            isPersian: isLikelyPersianTrack(artist, title),
            identifiedBy: "query",
          },
          canonicalUrl: targetUrl,
        };
      }
    }
  } catch (error) {
    emitMusicFailure({
      event: "music_provider",
      stage: "provider_resolution",
      error,
      failureReason: "soundcloud_slug_parse_failed",
      details: { provider: "soundcloud", operation: "slug_fallback" },
    });
  }

  return null;
}

// ============================================================================
// ۵.۵) Metadata Enrichment: iTunes Search + Deezer Public (releaseDate / cover / canonical names)
// ============================================================================

const ENRICH_TIMEOUT_MS = 4_000;
const ENRICH_DETAIL_TIMEOUT_MS = 1_500;

export interface MusicMetaEnrichment {
  artist?: string;
  title?: string;
  /** YYYY-MM-DD (یا فقط سال) */
  releaseDate?: string;
  /** کاور مربع باکیفیت برای پیام تصویر (≥600px) */
  coverUrl?: string;
  /** کاور کوچک JPEG (≤320x320) برای پارامتر thumbnail فایل صوتی */
  coverThumbUrl?: string;
  /** تطابق مطمئن با آهنگ درخواستی (برای جایگزینی نام استاندارد) */
  matched: boolean;
}

type ItunesSearchItem = {
  artistName?: string;
  trackName?: string;
  collectionName?: string;
  releaseDate?: string;
  artworkUrl100?: string;
  trackTimeMillis?: number;
  kind?: string;
};

async function enrichFromItunes(query: string, target: EnrichTarget): Promise<MusicMetaEnrichment | null> {
  const doFetch = getFetch();
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=5`;
  try {
    const res = await doFetch(url, {
      headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(ENRICH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { resultCount?: number; results?: ItunesSearchItem[] };
    const items = Array.isArray(json?.results) ? json.results : [];
    if (items.length === 0) return null;

    let best: { item: ItunesSearchItem; score: number } | null = null;
    for (const item of items) {
      if (!item?.trackName) continue;
      const haystack = `${item.artistName ?? ""} ${item.trackName}`;
      const titleRatio = tokenOverlapRatio(target.title, item.trackName);
      const artistRatio = target.artist ? tokenOverlapRatio(target.artist, haystack) : 0;
      let score = titleRatio * 100 + artistRatio * 40;
      if (target.durationSec && item.trackTimeMillis) {
        const diff = Math.abs(item.trackTimeMillis / 1000 - target.durationSec);
        if (diff <= 15) score += 12;
        else if (diff > 90) score -= 25;
      }
      if (score < 45) continue;
      if (!best || score > best.score) best = { item, score };
    }
    if (!best) return null;

    const item = best.item;
    const rawCover = typeof item.artworkUrl100 === "string" ? item.artworkUrl100 : undefined;
    // Apple الگوی ثابتی دارد: /100x100bb.jpg → /600x600bb.jpg (پیام تصویر) و /300x300bb.jpg (تامنیل صوت)
    const coverUrl = toLargeCoverUrl(rawCover) ?? (isSafeHttpUrl(rawCover) ? rawCover : undefined);
    const coverThumbUrl = toSmallCoverUrl(rawCover);
    const titleRatio = tokenOverlapRatio(target.title, item.trackName ?? "");
    const artistRatio = target.artist ? tokenOverlapRatio(target.artist, item.artistName ?? "") : 0;

    return {
      artist: item.artistName ? cleanMediaTitle(item.artistName) || undefined : undefined,
      title: item.trackName ? cleanMediaTitle(item.trackName) || undefined : undefined,
      releaseDate: normalizeReleaseDate(item.releaseDate),
      coverUrl,
      coverThumbUrl,
      matched: titleRatio >= 0.7 && artistRatio >= 0.6,
    };
  } catch (err) {
    console.warn("itunes enrich error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_metadata",
      stage: "metadata_enrichment",
      error: err,
      details: { provider: "itunes", operation: "enrich" },
    });
    return null;
  }
}

type DeezerSearchItem = {
  id?: number;
  title?: string;
  artist?: { name?: string };
  album?: { cover_xl?: string; cover_medium?: string; cover_big?: string };
  duration?: number;
  explicit_lyrics?: boolean;
};

async function enrichFromDeezer(query: string, target: EnrichTarget): Promise<MusicMetaEnrichment | null> {
  const doFetch = getFetch();
  try {
    const res = await doFetch(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=5`, {
      headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(ENRICH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: DeezerSearchItem[] };
    const items = Array.isArray(json?.data) ? json.data : [];
    if (items.length === 0) return null;

    let best: { item: DeezerSearchItem; score: number } | null = null;
    for (const item of items) {
      if (!item?.title) continue;
      const haystack = `${item.artist?.name ?? ""} ${item.title}`;
      const titleRatio = tokenOverlapRatio(target.title, item.title);
      const artistRatio = target.artist ? tokenOverlapRatio(target.artist, haystack) : 0;
      let score = titleRatio * 100 + artistRatio * 40;
      if (target.durationSec && item.duration) {
        const diff = Math.abs(item.duration - target.durationSec);
        if (diff <= 15) score += 12;
        else if (diff > 90) score -= 25;
      }
      if (score < 45) continue;
      if (!best || score > best.score) best = { item, score };
    }
    if (!best) return null;

    const item = best.item;
    const coverUrl = toLargeCoverUrl(item.album?.cover_xl ?? item.album?.cover_big);
    const coverThumbUrl = toSmallCoverUrl(item.album?.cover_medium ?? item.album?.cover_xl);
    const titleRatio = tokenOverlapRatio(target.title, item.title ?? "");
    const artistRatio = target.artist ? tokenOverlapRatio(target.artist, item.artist?.name ?? "") : 0;

    let releaseDate = normalizeReleaseDate((item as { release_date?: string }).release_date);
    if (!releaseDate && item.id) {
      // /track/{id} releases the exact publication date (search endpoint omits it)
      const detail = await withProviderTimeout(
        (async () => {
          const dRes = await doFetch(`https://api.deezer.com/track/${item.id}`, {
            headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
            signal: AbortSignal.timeout(ENRICH_DETAIL_TIMEOUT_MS),
          });
          if (!dRes.ok) return null;
          return (await dRes.json()) as { release_date?: string };
        })(),
        ENRICH_DETAIL_TIMEOUT_MS + 250
      );
      releaseDate = normalizeReleaseDate(detail?.release_date);
    }

    return {
      artist: item.artist?.name ? cleanMediaTitle(item.artist.name) || undefined : undefined,
      title: item.title ? cleanMediaTitle(item.title) || undefined : undefined,
      releaseDate,
      coverUrl,
      coverThumbUrl,
      matched: titleRatio >= 0.7 && artistRatio >= 0.6,
    };
  } catch (err) {
    console.warn("deezer enrich error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_metadata",
      stage: "metadata_enrichment",
      error: err,
      details: { provider: "deezer", operation: "enrich" },
    });
    return null;
  }
}

type EnrichTarget = { artist: string; title: string; durationSec?: number };

function buildEnrichQuery(target: EnrichTarget, rawQuery?: string): string {
  const primary = cleanTrackQuery(target.artist, target.title);
  if (primary && !isPersianText(primary)) return primary;
  const persianAlias = resolvePersianArtistAlias(target.artist);
  if (persianAlias && target.title) {
    const aliasQuery = cleanTrackQuery(persianAlias, target.title);
    if (aliasQuery) return aliasQuery;
  }
  const raw = rawQuery ? cleanTrackQuery("", rawQuery) : "";
  if (
    raw &&
    !isPersianText(raw) &&
    classifyUserInput(rawQuery ?? "").kind !== "lyrics"
  )
    return raw;
  return primary || cleanTrackQuery(target.artist, "") || target.title;
}

/**
 * غنی‌سازی سریع و بدون کلید متادیتای استاندارد آهنگ (artist/title/releaseDate/cover).
 * iTunes Search (دقیق‌ترین تاریخ انتشار برای آهنگ‌های ایرانی و جهانی) + Deezer Public به‌عنوان پشتیبان.
 */
export async function enrichTrackMetadata(
  target: EnrichTarget & { rawQuery?: string }
): Promise<MusicMetaEnrichment | null> {
  const artist = target.artist && target.artist !== "Unknown Artist" ? target.artist : "";
  const title = target.title && target.title !== "Unknown Track" ? target.title : "";
  if (!artist && !title) return null;

  const query = buildEnrichQuery({ artist, title, durationSec: target.durationSec }, target.rawQuery);
  if (!query || query.length < 3) return null;

  const normalizedTarget: EnrichTarget = { artist, title: title || artist, durationSec: target.durationSec };

  const [itunesRes, deezerRes] = await Promise.all([
    withProviderTimeout(enrichFromItunes(query, normalizedTarget), ENRICH_TIMEOUT_MS),
    withProviderTimeout(enrichFromDeezer(query, normalizedTarget), ENRICH_TIMEOUT_MS),
  ]);

  const itunes = itunesRes ?? null;
  const deezer = deezerRes ?? null;

  if (itunes?.matched && (itunes.releaseDate || itunes.coverUrl)) return itunes;
  if (deezer?.matched && (deezer.releaseDate || deezer.coverUrl)) return deezer;

  // آهنگ در هر دو منبع فقط نیمه‌متطابق بود: نام‌ها قابل اعتماد نیستند،
  // ولی تاریخ/کاور (وقتی خودِ آهنگ در منابع اصلی چیزی ندارد) قابل استفاده است.
  const loose = itunes ?? deezer;
  if (loose && (loose.releaseDate || loose.coverUrl)) {
    return { ...loose, artist: undefined, title: undefined, matched: false };
  }
  return null;
}

// ============================================================================
// ۵.۹) LRCLIB — شناسایی قطعه از روی متن شعر (W-02/N-01)
// ============================================================================

type LrclibItem = {
  trackName?: string;
  artistName?: string;
  albumName?: string;
  duration?: number;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
};

/**
 * جستجوی قطعهٔ شعری در LRCLIB (`GET https://lrclib.net/api/search?q=...`).
 * سرور LRCLIB روی متن شعر ایندکس دارد؛ برای کوئری صرفاً شعری ترتیب نتایج سرور
 * معیار اصلی است و هم‌پوشانی عنوان/خواننده با کوئری فقط tie-breaker است
 * (برای کوئری‌های مخلوطِ «خواننده + شعر» مثل Adele... ترتیب را اصلاح می‌کند).
 */
export async function resolveTrackFromLyricsLrclib(
  lyricsQuery: string
): Promise<IdentifiedTrack | null> {
  // شعر کامل کاربر می‌تواند تا ۲۰۰۰ نویسه باشد؛ برای جستجوی LRCLIB قطعهٔ اول کافی است
  const q = normalizeMusicText(lyricsQuery).slice(0, 600);
  if (q.length < 2) return null;

  const doFetch = getFetch();
  const url = `https://lrclib.net/api/search?q=${encodeURIComponent(q)}`;
  let json: unknown;
  try {
    const res = await doFetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "TelegramMusicBot/1.0 (+https://lrclib.net)",
      },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    if (!res.ok) {
      emitMusicEvent({
        event: "music_provider",
        stage: "provider_resolution",
        status: "failure",
        failureReason: "lrclib_http_error",
        details: {
          provider: "lrclib",
          operation: "lyrics_track_lookup",
          attempt: "lrclib_http",
          httpStatus: res.status,
          contentType: responseContentType(res),
        },
      });
      return null;
    }
    json = await res.json().catch(() => null);
  } catch (error) {
    emitMusicFailure({
      event: "music_provider",
      stage: "provider_resolution",
      error,
      failureReason: "lrclib_request_failed",
      details: { provider: "lrclib", operation: "lyrics_track_lookup", attempt: "lrclib_request" },
    });
    return null;
  }
  if (!json) {
    emitMusicEvent({
      event: "music_provider",
      stage: "provider_resolution",
      status: "invalid",
      failureReason: "lrclib_invalid_response",
      details: { provider: "lrclib", operation: "lyrics_track_lookup", attempt: "lrclib_json" },
    });
    return null;
  }

  const items: LrclibItem[] = Array.isArray(json)
    ? (json as LrclibItem[])
    : Array.isArray((json as { data?: unknown }).data)
      ? ((json as { data: LrclibItem[] }).data as LrclibItem[])
      : [];

  const queryTokens = extractTokens(q);
  let best: { item: LrclibItem; score: number; index: number } | null = null;
  items.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    if (item.instrumental === true) return;
    const trackName = typeof item.trackName === "string" ? item.trackName.trim() : "";
    if (!trackName) return;
    // LRCLIB search can return metadata matches; verify the user's words against
    // the actual lyrics instead of trusting the first search result.
    const lyricText = item.plainLyrics || item.syncedLyrics || "";
    const orderedLyrics = extractTokens(lyricText.replace(/\[\d{1,2}:\d{2}(?:\.\d+)?\]/g, " "));
    const lyricTokens = new Set(orderedLyrics);
    if (queryTokens.length < 3 || !lyricTokens.size) return;
    const matched = queryTokens.filter((tok) => lyricTokens.has(tok)).length;
    const ordered = ` ${orderedLyrics.join(" ")} `;
    const hasPhrase = queryTokens.some((_, i) => i + 3 <= queryTokens.length &&
      ordered.includes(` ${queryTokens.slice(i, i + 3).join(" ")} `));
    if (!hasPhrase || matched / queryTokens.length < 0.8) return;
    const score = matched / queryTokens.length * 1000 - index;
    if (!best || score > best.score) best = { item, score, index };
  });
  if (!best) return null;

  const item = (best as { item: LrclibItem }).item;
  const title = cleanMediaTitle(item.trackName ?? "") || normalizeMusicText(item.trackName ?? "");
  const artistRaw = typeof item.artistName === "string" ? item.artistName.trim() : "";
  const artist = (artistRaw ? cleanMediaTitle(artistRaw) : "") || "Unknown Artist";
  if (!title) return null;

  return {
    title,
    artist,
    cacheKey: buildTrackCacheKey(artist, title),
    isPersian: isPersianText(title) || isPersianText(artist) || isLikelyPersianTrack(artist, title, q),
    durationSec:
      typeof item.duration === "number" && item.duration > 0
        ? Math.round(item.duration)
        : undefined,
    identifiedBy: "lrclib",
    confidence: "high",
  };
}


// ============================================================================
// ۵.۱۰) Spotify Web API — مرجع اصلی شناسایی ترک و دیسکوگرافی آرتیست (توکن ناشناس وب‌پلیر)
// ============================================================================

export interface SpotifyTrackRef {
  spotifyId: string;
  title: string;
  artist: string;
  durationSec?: number;
  coverUrl?: string;
  spotifyUrl: string;
  popularity?: number;
}

let _spotifyToken: string | null = null;
let _spotifyTokenExpiresAt = 0;
let _spotifyTokenPending: Promise<string | null> | null = null;
let _spotifyTokenFailureStatus: number | undefined;
let _spotifyTokenFailureReason = "token-missing";
/**
 * A denied/blocked token endpoint is not retried on every single request:
 * failures are remembered for a minute so a WAF/CDN rejection cannot turn into
 * one blocked round trip per user action. Successes keep their real lifetime.
 */
const SPOTIFY_TOKEN_FAILURE_TTL_MS = 60_000;
let _spotifyTokenFailureUntil = 0;

async function getSpotifyAccessToken(doFetch: FetchLike): Promise<string | null> {
  if (_spotifyToken && Date.now() < _spotifyTokenExpiresAt - 60_000) return _spotifyToken;
  if (_spotifyTokenPending) return _spotifyTokenPending;
  if (Date.now() < _spotifyTokenFailureUntil) {
    // Negative-cache hit: no network call happens here, so elapsedMs is ~0.
    emitMusicEvent({
      event: "spotify.access_token",
      stage: "spotify_token",
      status: "failure",
      failureReason: "token-failure-cached",
      startedAt: Date.now(),
      details: {
        httpStatus: _spotifyTokenFailureStatus ?? null,
        cached: true,
        tokenFailureReason: _spotifyTokenFailureReason,
        retryAfterSec: Math.max(1, Math.ceil((_spotifyTokenFailureUntil - Date.now()) / 1000)),
      },
    });
    return null;
  }
  const pending = requestSpotifyAccessToken(doFetch);
  _spotifyTokenPending = pending;
  try { return await pending; } finally { if (_spotifyTokenPending === pending) _spotifyTokenPending = null; }
}

// TEMP-DIAG: temporary, secret-free fingerprint of a failed token response.
// Remove this helper and its call site once the production failure is confirmed.
const SPOTIFY_TOKEN_DIAG_HEADERS = ["server", "via", "x-vercel-id", "cf-ray", "retry-after"] as const;

async function collectSpotifyTokenDiagnostics(
  res: Response,
  startedAt: number
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  try {
    const headers: Record<string, string> = {};
    for (const name of SPOTIFY_TOKEN_DIAG_HEADERS) {
      const value = res.headers.get(name);
      if (value) headers[name.replace(/-/g, "_")] = value.slice(0, 120);
    }
    out.responseHeaders = headers;
    out.finalUrl = typeof res.url === "string" && res.url ? res.url.slice(0, 200) : null;
    out.redirected = res.redirected === true;
    out.serverDurationMs = Math.max(0, Date.now() - startedAt);
    out.vercelRegion = process.env.VERCEL_REGION ?? null;
    const body = await res.text().catch(() => "");
    out.bodySnippet = body.replace(/\s+/g, " ").trim().slice(0, 300);
    out.bodyBytes = body.length;
  } catch {
    // Diagnostics must never break the token path.
  }
  return out;
}

async function requestSpotifyAccessToken(doFetch: FetchLike): Promise<string | null> {
  _spotifyTokenFailureStatus = undefined;
  _spotifyTokenFailureReason = "token-missing";
  const startedAt = Date.now();
  const fail = (eventReason: string, extra: Record<string, unknown> = {}) => {
    // 403 URL-block responses are a strong signal of an environment/WAF block;
    // cache them longer so failed music requests cannot amplify the denial.
    const failureTtl = _spotifyTokenFailureStatus === 403 ? 3 * 60_000 : SPOTIFY_TOKEN_FAILURE_TTL_MS;
    _spotifyTokenFailureUntil = Date.now() + failureTtl;
    emitMusicEvent({
      event: "spotify.access_token",
      stage: "spotify_token",
      status: "failure",
      failureReason: eventReason,
      startedAt,
      details: { httpStatus: _spotifyTokenFailureStatus ?? null, ...extra },
    });
    return null;
  };
  try {
    const res = await doFetch("https://open.spotify.com/get_access_token", {
      headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      _spotifyTokenFailureStatus = res.status;
      _spotifyTokenFailureReason = "token-http-error";
      // TEMP-DIAG: see collectSpotifyTokenDiagnostics above.
      const diagnostic = await collectSpotifyTokenDiagnostics(res, startedAt);
      return fail("token-http-error", {
        attempt: "token_http",
        contentType: responseContentType(res),
        ...diagnostic,
      });
    }
    _spotifyTokenFailureStatus = undefined;
    _spotifyTokenFailureUntil = 0;
    let parseFailed = false;
    const json = (await res.json().catch(() => {
      parseFailed = true;
      return null;
    })) as {
      accessToken?: string;
      accessTokenExpirationTimestampMs?: number;
    } | null;
    if (parseFailed) return fail("token-json-parse", { attempt: "token_json", httpStatus: res.status });
    if (!json?.accessToken) return fail("token-missing-field", { attempt: "token_response", httpStatus: res.status });
    _spotifyToken = json.accessToken;
    _spotifyTokenExpiresAt =
      typeof json.accessTokenExpirationTimestampMs === "number" &&
      json.accessTokenExpirationTimestampMs > 0
        ? json.accessTokenExpirationTimestampMs
        : Date.now() + 30 * 60 * 1000;
    emitMusicEvent({
      event: "spotify.access_token",
      stage: "spotify_token",
      status: "success",
      startedAt,
      details: { httpStatus: res.status },
    });
    return _spotifyToken;
  } catch (err) {
    const safe = safeFetchErrorFields(err);
    const timeout = safe.errorType === "timeout" || safe.errorType === "aborted";
    _spotifyTokenFailureReason = timeout ? "timeout" : "network";
    return fail(timeout ? "token-timeout" : "token-network-error", { ...safe });
  }
}

interface SpotifyApiTrackItem {
  id?: string;
  name?: string;
  duration_ms?: number;
  popularity?: number;
  artists?: { name?: string }[];
  album?: { images?: { url?: string }[] };
  external_urls?: { spotify?: string };
}

function mapSpotifyTrackItem(
  item: SpotifyApiTrackItem,
  fallbackCoverUrl?: string
): SpotifyTrackRef | null {
  const id = typeof item.id === "string" ? item.id : "";
  // Remove featuring-artist suffixes from the title, but preserve recording
  // variants such as remastered/live/remix so they retain separate identities.
  const rawTitle = typeof item.name === "string" ? item.name : "";
  const preStripped = rawTitle.replace(/\s*\((?:with|feat\.?|ft\.?)\s+[^)]*\)\s*$/gi, "");
  const title = cleanMediaTitle(preStripped);
  if (!id || !title) return null;
  // فقط خوانندهٔ اصلی در کلید کش و کپشن می‌نشیند تا با مسیرهای دیگر (یوتیوب/ساندکلاد) یکی شود
  const artist = cleanMediaTitle(
    typeof item.artists?.[0]?.name === "string" ? item.artists[0].name : ""
  );
  const coverUrl = item.album?.images?.[0]?.url || fallbackCoverUrl;
  const spotifyUrl = item.external_urls?.spotify;
  return {
    spotifyId: id,
    title,
    artist: artist || "Unknown Artist",
    durationSec:
      typeof item.duration_ms === "number" && item.duration_ms > 0
        ? Math.round(item.duration_ms / 1000)
        : undefined,
    coverUrl: isSafeHttpUrl(coverUrl) ? coverUrl : undefined,
    spotifyUrl: isSafeHttpUrl(spotifyUrl) ? spotifyUrl : `https://open.spotify.com/track/${id}`,
    popularity: typeof item.popularity === "number" ? item.popularity : undefined,
  };
}

/** جستجوی ترک در اسپاتیفای — مرجع اصلی شناسایی برای ورودی متنی */
export async function searchSpotifyTracks(
  query: string,
  limit = 6
): Promise<SpotifyTrackRef[]> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const q = normalizeMusicText(query).trim();
    if (q.length < 2) {
      emitMusicEvent({
        event: "spotify.search",
        stage: "spotify_search",
        status: "skipped",
        failureReason: "query_too_short",
        startedAt,
      });
      return [];
    }
    const doFetch = getFetch();
    const token = await getSpotifyAccessToken(doFetch);
    if (!token) {
      emitMusicEvent({
        event: "spotify.search",
        stage: "spotify_search",
        status: "failure",
        failureReason: "spotify_token_unavailable",
        startedAt,
        details: { tokenFailureReason: _spotifyTokenFailureReason, httpStatus: _spotifyTokenFailureStatus ?? null },
      });
      return [];
    }
    try {
      const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=${Math.min(Math.max(limit, 1), 20)}`;
      const res = await doFetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) {
        emitMusicEvent({
          event: "spotify.search",
          stage: "spotify_search",
          status: "failure",
          failureReason: "spotify_api_http_error",
          startedAt,
          details: { attempt: "search_http", httpStatus: res.status, contentType: responseContentType(res) },
        });
        return [];
      }
      let parseFailed = false;
      const json = (await res.json().catch(() => {
        parseFailed = true;
        return null;
      })) as {
        tracks?: { items?: SpotifyApiTrackItem[] };
      } | null;
      if (parseFailed || !json || typeof json !== "object") {
        emitMusicEvent({
          event: "spotify.search",
          stage: "spotify_search",
          status: "failure",
          failureReason: "spotify_api_invalid_response",
          startedAt,
          details: { attempt: "search_json", httpStatus: res.status },
        });
        return [];
      }
      if (!Array.isArray(json.tracks?.items)) {
        emitMusicEvent({
          event: "spotify.search",
          stage: "spotify_search",
          status: "empty",
          failureReason: "spotify_api_incomplete_data",
          startedAt,
          details: {
            attempt: "search_payload",
            httpStatus: res.status,
            responseShape: inspectSafeJsonResponseShape(json),
          },
        });
        return [];
      }
      const items = json.tracks.items;
      const mapped = items
        .map((it) => mapSpotifyTrackItem(it))
        .filter((v): v is SpotifyTrackRef => Boolean(v));
      const dropped = items.length - mapped.length;
      emitMusicEvent({
        event: "spotify.search",
        stage: "spotify_search",
        status: mapped.length > 0 ? "success" : "empty",
        failureReason: mapped.length > 0 ? null : dropped > 0 ? "spotify_api_incomplete_items" : "no_results",
        startedAt,
        details: {
          httpStatus: res.status,
          itemCount: items.length,
          resultCount: mapped.length,
          droppedItemCount: dropped,
        },
      });
      return mapped;
    } catch (err) {
      const safe = safeFetchErrorFields(err);
      emitMusicEvent({
        event: "spotify.search",
        stage: "spotify_search",
        status: "failure",
        failureReason: safe.errorType === "timeout" || safe.errorType === "aborted"
          ? "spotify_api_timeout"
          : "spotify_api_network_error",
        startedAt,
        details: { attempt: "search_request", ...safe },
      });
      return [];
    }
  });
}

/**
 * انتخاب بهترین نتیجهٔ اسپاتیفای با تطابق سخت‌گیرانهٔ عنوان (و خواننده اگر معلوم است).
 * هدف: آهنگِ هم‌خواننده ولی اشتباه هرگز به‌جای ترک درخواستی انتخاب نشود.
 */
const RELAXED_TITLE_VARIANTS = new Set([
  "reimagined", "remaster", "remastered", "live", "remix", "remixed", "acoustic",
  "slowed", "speed", "sped", "up", "nightcore", "reverb", "radio", "edit",
  "extended", "mix", "instrumental", "karaoke", "cover", "demo", "version", "unplugged",
]);
const RELAXED_TITLE_DESCRIPTORS = new Set([
  "persian", "rock", "pop", "acoustic", "studio", "radio", "extended", "official",
]);

/**
 * Identity tokens used only by the opt-in YouTube second pass. The strict
 * catalog matcher above remains the first and unchanged decision path.
 */
export function relaxedSpotifyIdentityTokens(value: string, title = false): string[] {
  let text = String(value ?? "");
  if (title) {
    // A featured artist is a credit, not part of the recording title.
    text = text.replace(/\b(?:feat(?:uring)?|ft)\.?\s+.*$/iu, " ");
  }
  const tokens = extractTokens(normalizeTrackIdentity(text));
  if (!title) return tokens;

  const suffixIndex = tokens.findIndex((token) => RELAXED_TITLE_VARIANTS.has(token));
  if (suffixIndex < 0) return tokens;
  let start = suffixIndex;
  // Spotify occasionally appends a short genre/edition phrase before
  // "reimagined" (for example, "Persian Rock Reimagined"). Remove only
  // known descriptors, never arbitrary words from a real title.
  if (tokens[suffixIndex] === "reimagined") {
    while (start > 0 && suffixIndex - start < 2 && RELAXED_TITLE_DESCRIPTORS.has(tokens[start - 1])) start--;
  }
  return tokens.slice(0, start);
}

export function pickBestSpotifyTrack(
  candidates: SpotifyTrackRef[],
  expected: {
    artist?: string;
    title?: string;
    rawQuery?: string;
    expectedDurationSec?: number;
  }
): SpotifyTrackRef | null {
  if (!candidates.length) return null;
  const expectedArtist = (expected.artist || "").trim();
  const structured = Boolean(
    expectedArtist && expected.title && expectedArtist !== "Unknown Artist"
  );
  const titleTokens = structured ? extractTokens(expected.title || "") : [];
  const artistTokens = structured ? extractTokens(expectedArtist) : [];
  const combinedTokens = structured
    ? []
    : extractTokens(expected.rawQuery || expected.title || "");

  let best: { ref: SpotifyTrackRef; score: number } | null = null;
  for (const ref of candidates) {
    const titleHay = normalizeMusicText(ref.title).toLowerCase();
    const artistHay = normalizeMusicText(ref.artist).toLowerCase();
    let score: number;
    if (structured) {
      const actualTitleTokens = extractTokens(ref.title);
      const titleMatched = titleTokens.filter((t) => actualTitleTokens.includes(t)).length;
      const titleRatio = titleTokens.length ? titleMatched / titleTokens.length : 0;
      let artistRatio = artistTokens.length
        ? artistTokens.filter((t) => extractTokens(ref.artist).includes(t)).length /
          artistTokens.length
        : 1;
      if (
        artistTokens.length &&
        artistRatio < 0.5 &&
        isAliasEquivalentArtist(expectedArtist, artistHay)
      ) {
        artistRatio = 1;
      }
      if (titleTokens.length === 0) continue;
      if (titleMatched === 0) continue;
      // Catalog-driven canonical identity is stricter than search relevance:
      // require at least 0.88 title and 0.75 artist overlap before replacing it.
      if (titleTokens.length >= 2 && titleRatio < 0.88) continue;
      if (titleTokens.length === 1 && actualTitleTokens.length > 1) continue;
      if (artistTokens.length > 0 && artistRatio < 0.75) continue;
      score = titleRatio * 100 + artistRatio * 30;
    } else {
      if (!combinedTokens.length) continue;
      const candidateTokens = new Set([...extractTokens(ref.title), ...extractTokens(ref.artist)]);
      const matched = combinedTokens.filter((t) => candidateTokens.has(t)).length;
      const ratio = matched / combinedTokens.length;
      if (combinedTokens.length >= 2 && ratio < 1) continue;
      if (combinedTokens.length === 1 && matched === 0) continue;
      score = ratio * 100;
    }

    if (expected.expectedDurationSec && expected.expectedDurationSec > 0) {
      if (!isDurationWithinTolerance(ref.durationSec, expected.expectedDurationSec, 45, 0.25)) {
        continue;
      }
      const durationDiff = Math.abs(ref.durationSec! - expected.expectedDurationSec);
      if (durationDiff <= 5) score += 45;
      else if (durationDiff <= 15) score += 25;
      else if (durationDiff > 30) score -= 25;
    }

    score += Math.min(ref.popularity ?? 0, 100) / 1000;
    if (!best || score > best.score) best = { ref, score };
  }
  return best?.ref ?? null;
}

/**
 * Conservative second-pass identity matcher for a rejected YouTube/catalog
 * candidate. It only accepts a candidate whose complete title is contained in
 * the normalized requested title, whose artist is evidenced by the candidate,
 * and whose independently known duration is within the normal tolerance.
 */
export function pickBestSpotifyTrackRelaxed(
  candidates: SpotifyTrackRef[],
  expected: {
    artist?: string;
    title?: string;
    expectedDurationSec?: number;
  }
): SpotifyTrackRef | null {
  if (!candidates.length || !expected.title?.trim()) return null;
  const expectedTitleTokens = relaxedSpotifyIdentityTokens(expected.title, true);
  const expectedArtistTokens = relaxedSpotifyIdentityTokens(expected.artist ?? "");
  if (!expectedTitleTokens.length) return null;
  const expectedTitleSet = new Set(expectedTitleTokens);
  let best: { ref: SpotifyTrackRef; score: number } | null = null;

  for (const ref of candidates) {
    const candidateTitleTokens = relaxedSpotifyIdentityTokens(ref.title, true);
    const candidateArtistTokens = relaxedSpotifyIdentityTokens(ref.artist ?? "");
    if (!candidateTitleTokens.length || !candidateArtistTokens.length) continue;
    const titleMatched = candidateTitleTokens.filter((token) => expectedTitleSet.has(token));
    const titleCoverage = titleMatched.length / expectedTitleTokens.length;
    const candidateTitleCoverage = titleMatched.length / candidateTitleTokens.length;
    // A shorter title may be a catalog suffix/credit normalization, but it
    // must not be merely a one-word fragment of a multi-word request.
    if (titleMatched.length !== candidateTitleTokens.length) continue;
    if (expectedTitleTokens.length > 1 && titleCoverage < 0.75) continue;
    if (expectedTitleTokens.length > 1 && candidateTitleTokens.length === 1 && titleCoverage < 1) continue;

    const candidateArtistSet = new Set(candidateArtistTokens);
    const artistMatched = expectedArtistTokens.filter((token) => candidateArtistSet.has(token));
    const artistEvidence = candidateArtistTokens.length > 0 &&
      artistMatched.length > 0 &&
      artistMatched.length / candidateArtistTokens.length >= 0.5;
    if (!artistEvidence) continue;

    if (expected.expectedDurationSec && expected.expectedDurationSec > 0 &&
        !isDurationWithinTolerance(ref.durationSec, expected.expectedDurationSec, 45, 0.25)) {
      continue;
    }

    const artistCoverage = expectedArtistTokens.length
      ? artistMatched.length / expectedArtistTokens.length
      : 0;
    let score = titleCoverage * 100 + candidateTitleCoverage * 20 + artistCoverage * 30;
    if (expected.expectedDurationSec && expected.expectedDurationSec > 0) {
      const durationDiff = Math.abs((ref.durationSec ?? 0) - expected.expectedDurationSec);
      if (durationDiff <= 5) score += 45;
      else if (durationDiff <= 15) score += 25;
    }
    score += Math.min(ref.popularity ?? 0, 100) / 1000;
    if (!best || score > best.score) best = { ref, score };
  }
  return best?.ref ?? null;
}

export type SpotifyArtistInfo = {
  name: string;
  spotifyUrl: string;
  imageUrl?: string;
  followers?: number;
  genres: string[];
  popularity?: number;
  /** Where the profile came from; `deezer` means the Spotify API was unavailable. */
  source?: "spotify" | "deezer";
};

/** Fetch lyrics for a known Spotify track, accepting LRCLIB only after artist/title matching. */
export async function fetchSpotifyTrackLyrics(track: {
  artist: string;
  title: string;
  durationSec?: number;
}): Promise<string | null> {
  const artist = track.artist.trim();
  const title = track.title.trim();
  if (!artist || !title || artist === "Unknown Artist") return null;

  const doFetch = getFetch();
  const params = new URLSearchParams({ artist_name: artist, track_name: title });
  if (track.durationSec && Number.isFinite(track.durationSec)) {
    params.set("duration", String(Math.round(track.durationSec)));
  }

  const collectItems = (raw: unknown): LrclibItem[] => {
    if (Array.isArray(raw)) return raw as LrclibItem[];
    return raw && typeof raw === "object" ? [raw as LrclibItem] : [];
  };
  const searchParams = new URLSearchParams({ q: `${artist} ${title}` });
  const urls = [
    `https://lrclib.net/api/get?${params.toString()}`,
    `https://lrclib.net/api/search?${searchParams.toString()}`,
  ];

  for (const url of urls) {
    let raw: unknown;
    try {
      const response = await doFetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "TelegramMusicBot/1.0 (+https://lrclib.net)",
        },
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
      if (!response.ok) {
        emitMusicEvent({
          event: "music_provider",
          stage: "provider_resolution",
          status: "failure",
          failureReason: "lrclib_lyrics_http_error",
          details: {
            provider: "lrclib",
            operation: "track_lyrics",
            attempt: `lrclib_endpoint_${urls.indexOf(url) + 1}`,
            httpStatus: response.status,
            contentType: responseContentType(response),
          },
        });
        continue;
      }
      raw = await response.json().catch(() => null);
    } catch (error) {
      emitMusicFailure({
        event: "music_provider",
        stage: "provider_resolution",
        error,
        failureReason: "lrclib_lyrics_request_failed",
        details: {
          provider: "lrclib",
          operation: "track_lyrics",
          attempt: `lrclib_endpoint_${urls.indexOf(url) + 1}`,
        },
      });
      continue;
    }

    const candidates = collectItems(raw)
      .filter((item) => item && typeof item.trackName === "string" && typeof item.artistName === "string")
      .map((item, index) => ({
        item,
        ref: {
          spotifyId: `lrclib-${index}`,
          spotifyUrl: "",
          title: item.trackName!.trim(),
          artist: item.artistName!.trim(),
          durationSec: typeof item.duration === "number" ? item.duration : undefined,
        } satisfies SpotifyTrackRef,
      }));
    if (!candidates.length) continue;

    const matched = pickBestSpotifyTrack(
      candidates.map((candidate) => candidate.ref),
      { artist, title, expectedDurationSec: track.durationSec }
    );
    const selected = matched
      ? candidates.find((candidate) => candidate.ref === matched)
      : undefined;
    if (!selected || selected.item.instrumental === true) continue;

    const lyrics = selected.item.plainLyrics || selected.item.syncedLyrics || "";
    const cleaned = lyrics
      .replace(/\r\n?/g, "\n")
      .replace(/\[\d{1,2}:\d{2}(?:[.:]\d+)?\]/g, "")
      .trim();
    if (cleaned) return cleaned;
  }
  return null;
}

// Canvas is an undocumented API; none of its fields are assumed to be stable.
export type SpotifyCanvasResult =
  | { kind: "found"; url: string; mediaType: "video"; ttlSeconds?: number }
  | { kind: "not-found"; ttlSeconds?: number }
  | { kind: "unavailable"; stage: "token" | "request" | "response" | "parse" | "validate"; reason: string; httpStatus?: number; retryAfterSec?: number };

type ProtoField = { field: number; wire: number; data?: Uint8Array; value?: number };
function protobufFields(bytes: Uint8Array): ProtoField[] {
  let offset = 0;
  const readVarint = (): number => {
    let n = 0, shift = 0;
    while (offset < bytes.length && shift <= 49) {
      const b = bytes[offset++]; n += (b & 127) * 2 ** shift;
      if (!(b & 128)) { if (!Number.isSafeInteger(n)) throw new Error("protobuf overflow"); return n; }
      shift += 7;
    }
    throw new Error("invalid protobuf");
  };
  const result: ProtoField[] = [];
  while (offset < bytes.length) {
    const tag = readVarint(), wire = tag & 7, field = Math.floor(tag / 8);
    if (!field) throw new Error("invalid field");
    if (wire === 2) {
      const length = readVarint();
      if (length > bytes.length - offset) throw new Error("invalid length");
      result.push({ field, wire, data: bytes.subarray(offset, offset + length) }); offset += length;
    } else if (wire === 0) result.push({ field, wire, value: readVarint() });
    else if (wire === 1 || wire === 5) offset += wire === 1 ? 8 : 4;
    else throw new Error("unsupported wire type");
    if (offset > bytes.length) throw new Error("invalid field length");
  }
  return result;
}
function canvasVarint(value: number): Buffer {
  const bytes: number[] = [];
  do { const byte = value % 128; value = Math.floor(value / 128); bytes.push(byte | (value ? 128 : 0)); } while (value);
  return Buffer.from(bytes);
}
function canvasField(field: number, value: Buffer): Buffer {
  return Buffer.concat([canvasVarint(field * 8 + 2), canvasVarint(value.length), value]);
}
const canvasInflight = new Map<string, Promise<SpotifyCanvasResult>>();
let canvasCooldownUntil = 0;
const CANVAS_MAX_BYTES = 256 * 1024;

// Unofficial web-player token protocol. Spotify can rotate this version without notice.
// Kept local rather than fetching executable code or secrets from a third party at runtime.
const CANVAS_TOTP_VERSION = "61";
const CANVAS_TOTP_DATA = [44,55,47,42,70,40,34,114,76,74,50,111,120,97,75,76,94,102,43,69,49,120,118,80,64,78];
let canvasWebToken: string | null = null;
let canvasWebTokenExpiresAt = 0;
let canvasWebTokenPending: Promise<string | null> | null = null;

function canvasTotp(nowMs: number): string {
  const key = Buffer.from(CANVAS_TOTP_DATA.map((v, i) => v ^ ((i % 33) + 9)).join(""), "utf8");
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 30_000)));
  const hash = createHmac("sha1", key).update(counter).digest();
  const offset = hash[hash.length - 1] & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function getCanvasWebToken(doFetch: FetchLike): Promise<string | null> {
  if (canvasWebToken && Date.now() < canvasWebTokenExpiresAt - 60_000) return canvasWebToken;
  if (canvasWebTokenPending) return canvasWebTokenPending;
  const pending = (async () => {
    try {
      // Server time is optional: do not let a time endpoint outage suppress the token attempt.
      let serverNow = Date.now();
      try {
        const timeRes = await doFetch("https://open.spotify.com/api/server-time", {
          headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
          redirect: "error", signal: AbortSignal.timeout(3_000),
        });
        if (timeRes.ok) {
          const data = await timeRes.json() as { serverTime?: unknown };
          const seconds = Number(data.serverTime);
          if (Number.isFinite(seconds) && Math.abs(seconds * 1000 - Date.now()) < 300_000) serverNow = seconds * 1000;
        } else await timeRes.body?.cancel().catch(() => {});
      } catch { /* use the local clock */ }
      const url = new URL("https://open.spotify.com/api/token");
      url.search = new URLSearchParams({ reason: "init", productType: "mobile-web-player", totp: canvasTotp(Date.now()), totpServer: canvasTotp(serverNow), totpVer: CANVAS_TOTP_VERSION }).toString();
      const res = await doFetch(url.toString(), {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json", Origin: "https://open.spotify.com", Referer: "https://open.spotify.com/" },
        redirect: "error", signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        _spotifyTokenFailureStatus = res.status; _spotifyTokenFailureReason = "web-token-http-error";
        await res.body?.cancel().catch(() => {}); return null;
      }
      const data = await res.json() as { accessToken?: unknown; accessTokenExpirationTimestampMs?: unknown };
      if (typeof data.accessToken !== "string" || !data.accessToken) { _spotifyTokenFailureStatus = undefined; _spotifyTokenFailureReason = "web-token-missing"; return null; }
      canvasWebToken = data.accessToken;
      canvasWebTokenExpiresAt = typeof data.accessTokenExpirationTimestampMs === "number" && data.accessTokenExpirationTimestampMs > Date.now()
        ? data.accessTokenExpirationTimestampMs : Date.now() + 5 * 60_000;
      return canvasWebToken;
    } catch (err) {
      _spotifyTokenFailureStatus = undefined;
      _spotifyTokenFailureReason = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError") ? "timeout" : "web-token-network";
      return null;
    }
  })();
  canvasWebTokenPending = pending;
  try { return await pending; } finally { if (canvasWebTokenPending === pending) canvasWebTokenPending = null; }
}

async function getCanvasToken(doFetch: FetchLike): Promise<string | null> {
  if (canvasWebToken && Date.now() < canvasWebTokenExpiresAt - 60_000) return canvasWebToken;
  const token = await getSpotifyAccessToken(doFetch);
  // Preserve existing metadata authentication and fall back only for denied/retired endpoints.
  if (token || ![400, 403, 404].includes(_spotifyTokenFailureStatus ?? 0)) return token;
  return getCanvasWebToken(doFetch);
}

export function resetSpotifyCanvasForTests() { canvasCooldownUntil = 0; canvasInflight.clear(); _spotifyToken = null; _spotifyTokenExpiresAt = 0; _spotifyTokenFailureUntil = 0; canvasWebToken = null; canvasWebTokenExpiresAt = 0; canvasWebTokenPending = null; spotifyArtistInfoCache.clear(); }

export function fetchSpotifyTrackCanvas(trackId: string): Promise<SpotifyCanvasResult> {
  if (!/^[A-Za-z0-9]{22}$/.test(trackId)) return Promise.resolve({ kind: "unavailable", stage: "validate", reason: "invalid-track-id" });
  const inflight = canvasInflight.get(trackId);
  if (inflight) return inflight;
  const work = fetchSpotifyCanvasInternal(trackId).finally(() => { if (canvasInflight.get(trackId) === work) canvasInflight.delete(trackId); });
  canvasInflight.set(trackId, work);
  return work;
}

async function fetchSpotifyCanvasInternal(trackId: string): Promise<SpotifyCanvasResult> {
  const start = Date.now();
  const metrics: { contentType?: string; byteLength?: number; canvasCount?: number; protoMediaType?: number; hasTtlField?: boolean; tokenCacheHit?: boolean; rejectedHost?: string; rejectedExt?: string } = {};
  const unavailable = (stage: "token" | "request" | "response" | "parse" | "validate", reason: string, httpStatus?: number, retryAfterSec?: number): SpotifyCanvasResult => {
    console.warn("spotify.canvas", { trackId, stage, reason, httpStatus, retryAfterSec, durationMs: Date.now() - start, ...metrics });
    return { kind: "unavailable", stage, reason, ...(httpStatus ? { httpStatus } : {}), ...(retryAfterSec ? { retryAfterSec } : {}) };
  };
  if (Date.now() < canvasCooldownUntil) return unavailable("request", "cooldown", undefined, Math.ceil((canvasCooldownUntil - Date.now()) / 1000));
  const doFetch = getFetch();
  metrics.tokenCacheHit = Boolean((_spotifyToken && Date.now() < _spotifyTokenExpiresAt - 60_000) || (canvasWebToken && Date.now() < canvasWebTokenExpiresAt - 60_000));
  let token = await getCanvasToken(doFetch);
  if (!token) {
    if (_spotifyTokenFailureStatus && ([401, 403, 429].includes(_spotifyTokenFailureStatus) || _spotifyTokenFailureStatus >= 500)) canvasCooldownUntil = Date.now() + 60_000;
    return unavailable("token", _spotifyTokenFailureReason, _spotifyTokenFailureStatus);
  }
  const body = canvasField(1, canvasField(1, Buffer.from(`spotify:track:${trackId}`)));
  let res: Response;
  try {
    const request = (accessToken: string) => doFetch("https://spclient.wg.spotify.com/canvaz-cache/v0/canvases", {
      method: "POST", headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/protobuf", "Content-Type": "application/x-protobuf", "User-Agent": BROWSER_UA },
      body: Uint8Array.from(body), signal: AbortSignal.timeout(6_000),
    });
    res = await request(token);
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      if (_spotifyToken === token) { _spotifyToken = null; _spotifyTokenExpiresAt = 0; }
      if (canvasWebToken === token) { canvasWebToken = null; canvasWebTokenExpiresAt = 0; }
      token = await getCanvasToken(doFetch);
      if (!token) return unavailable("token", _spotifyTokenFailureReason, _spotifyTokenFailureStatus);
      res = await request(token);
    }
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return unavailable("request", name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
  }
  if (res.status === 204) return { kind: "not-found" };
  if (!res.ok) {
    const status = res.status;
    const retryHeader = res.headers.get("retry-after");
    const seconds = retryHeader && /^\d+$/.test(retryHeader) ? Number(retryHeader) : retryHeader ? Math.ceil((Date.parse(retryHeader) - Date.now()) / 1000) : 0;
    const retry = Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) : undefined;
    if ([401, 403, 429].includes(status) || status >= 500) canvasCooldownUntil = Date.now() + (retry ?? 60) * 1000;
    await res.body?.cancel().catch(() => {});
    return unavailable("request", status === 401 || status === 403 || status === 429 ? `http-${status}` : status >= 500 ? "http-5xx" : "http-4xx", status, retry);
  }
  if (res.status !== 200) { await res.body?.cancel().catch(() => {}); return unavailable("response", "unexpected-status", res.status); }
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  metrics.contentType = contentType.slice(0, 80);
  if (contentType !== "application/protobuf" && contentType !== "application/x-protobuf") {
    await res.body?.cancel().catch(() => {});
    return unavailable("response", "bad-content-type");
  }
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > CANVAS_MAX_BYTES) { await res.body?.cancel().catch(() => {}); return unavailable("response", "payload-too-large"); }
  const chunks: Uint8Array[] = []; let total = 0;
  try {
    if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read(); if (done) break;
          total += value.length;
          if (total > CANVAS_MAX_BYTES) { await reader.cancel().catch(() => {}); return unavailable("response", "payload-too-large"); }
          chunks.push(value);
        }
      } finally { reader.releaseLock(); }
    }
  } catch (err) {
    return unavailable("response", err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError") ? "timeout" : "network");
  }
  try {
    metrics.byteLength = total;
    const outer = protobufFields(Buffer.concat(chunks));
    metrics.hasTtlField = outer.some(f => f.field === 2 && f.wire === 0);
    const ttl = outer.find(f => f.field === 2 && f.wire === 0)?.value;
    const ttlSeconds = ttl && ttl > 0 ? ttl : undefined;
    const entries = outer.filter(f => f.field === 1);
    metrics.canvasCount = entries.length;
    if (!entries.length) {
      if (outer.length && !outer.some(f => f.field === 2 && f.wire === 0)) return unavailable("parse", "schema-mismatch");
      return { kind: "not-found", ...(ttlSeconds ? { ttlSeconds } : {}) };
    }
    let reason = "schema-mismatch";
    for (const entry of entries) {
      if (!entry.data) continue;
      const fields = protobufFields(entry.data);
      metrics.protoMediaType = fields.find(f => f.field === 4 && f.wire === 0)?.value;
      const text = (n: number) => { const v = fields.find(f => f.field === n && f.data); return v?.data ? Buffer.from(v.data).toString("utf8") : ""; };
      const uri = text(5); if (!uri) { reason = "schema-mismatch"; continue; }
      if (uri !== `spotify:track:${trackId}`) { reason = "uri-mismatch"; continue; }
      const raw = text(2); if (!raw) { reason = "schema-mismatch"; continue; }
      let url: URL;
      try { url = new URL(raw); } catch { reason = "url-rejected"; continue; }
      if (url.protocol !== "https:" || url.hostname !== "canvaz.scdn.co" || url.username || url.password || url.port) { metrics.rejectedHost = /^[a-z0-9.-]{1,253}$/.test(url.hostname) ? url.hostname : "invalid"; reason = "url-rejected"; continue; }
      // The undocumented enum values are not sufficiently verified to infer a media type.
      if (!/\.mp4$/i.test(url.pathname)) { metrics.rejectedExt = url.pathname.match(/\.[a-z0-9]{1,8}$/i)?.[0]?.toLowerCase(); reason = "unsupported-media-type"; continue; }
      console.info("spotify.canvas", { trackId, stage: "complete", result: "found", durationMs: Date.now() - start, ...metrics });
      return { kind: "found", url: raw, mediaType: "video", ...(ttlSeconds ? { ttlSeconds } : {}) };
    }
    return unavailable("validate", reason);
  } catch { return unavailable("parse", "protobuf-invalid"); }
}

// ============================================================================
// Spotify artist info: result cache + token-denied fallback
// ============================================================================

/** Successful profiles are stable for hours; "no data" must not stick around. */
const SPOTIFY_ARTIST_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SPOTIFY_ARTIST_FAILURE_TTL_MS = 60_000;
const SPOTIFY_ARTIST_CACHE_MAX_ENTRIES = 500;
const SPOTIFY_ARTIST_FALLBACK_TIMEOUT_MS = 4_000;

type SpotifyArtistCacheEntry = { artist: SpotifyArtistInfo | null; expiresAt: number };
const spotifyArtistInfoCache = new Map<string, SpotifyArtistCacheEntry>();

function readSpotifyArtistCache(trackId: string): SpotifyArtistCacheEntry | null {
  const hit = spotifyArtistInfoCache.get(trackId);
  if (!hit) return null;
  if (Date.now() >= hit.expiresAt) {
    spotifyArtistInfoCache.delete(trackId);
    return null;
  }
  return hit;
}

function writeSpotifyArtistCache(trackId: string, artist: SpotifyArtistInfo | null) {
  if (spotifyArtistInfoCache.size >= SPOTIFY_ARTIST_CACHE_MAX_ENTRIES) {
    const oldest = spotifyArtistInfoCache.keys().next().value;
    if (oldest) spotifyArtistInfoCache.delete(oldest);
  }
  spotifyArtistInfoCache.set(trackId, {
    artist,
    expiresAt:
      Date.now() + (artist ? SPOTIFY_ARTIST_CACHE_TTL_MS : SPOTIFY_ARTIST_FAILURE_TTL_MS),
  });
}

/** فقط برای تست‌های خودکار */
export function resetSpotifyArtistInfoCacheForTests() {
  spotifyArtistInfoCache.clear();
  _spotifyTokenFailureUntil = 0;
}

type DeezerArtistItem = {
  id?: number;
  name?: string;
  nb_fan?: number;
  link?: string;
  picture_xl?: string;
};

/**
 * Auth-free artist profile (Deezer public API). Deezer has no Spotify id map, so
 * the track id is first resolved to an artist name through Spotify's public
 * embed HTML — the same bridge `resolveSpotifyLinkMeta` already relies on.
 * Returns null instead of guessing when either step is inconclusive.
 */
async function fetchArtistInfoWithoutSpotifyApi(
  trackId: string,
  doFetch: FetchLike
): Promise<SpotifyArtistInfo | null> {
  let artistName = "";
  try {
    const embedRes = await doFetch(`https://open.spotify.com/embed/track/${trackId}`, {
      headers: { Accept: "text/html", "User-Agent": BROWSER_UA },
      signal: AbortSignal.timeout(SPOTIFY_ARTIST_FALLBACK_TIMEOUT_MS),
    });
    if (embedRes.ok) {
      const meta = parseSpotifyEmbedHtml(await embedRes.text());
      artistName = (meta.primaryArtist || meta.artist || "").trim();
    } else {
      await embedRes.body?.cancel().catch(() => {});
    }
  } catch {
    // Without an artist name the public catalog cannot be queried safely.
  }
  if (artistName.length < 2) return null;

  try {
    const res = await doFetch(
      `https://api.deezer.com/search/artist?q=${encodeURIComponent(artistName)}&limit=5`,
      {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: AbortSignal.timeout(SPOTIFY_ARTIST_FALLBACK_TIMEOUT_MS),
      }
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const json = (await res.json().catch(() => null)) as { data?: DeezerArtistItem[] } | null;
    const items = Array.isArray(json?.data) ? json.data : [];
    let best: { item: DeezerArtistItem; score: number } | null = null;
    for (const item of items) {
      const name = item?.name?.trim();
      if (!name) continue;
      const score = tokenOverlapRatio(artistName, name);
      if (score < 0.6) continue;
      if (!best || score > best.score) best = { item, score };
    }
    if (!best?.item.name) return null;
    const matchName = best.item.name.trim();
    return {
      name: matchName,
      // Deezer knows no Spotify artist id; a Spotify search URL stays honest.
      spotifyUrl: `https://open.spotify.com/search/${encodeURIComponent(matchName)}`,
      imageUrl: isSafeHttpUrl(best.item.picture_xl) ? best.item.picture_xl : undefined,
      followers:
        typeof best.item.nb_fan === "number" && best.item.nb_fan >= 0
          ? best.item.nb_fan
          : undefined,
      genres: [],
      source: "deezer",
    };
  } catch {
    return null;
  }
}

type SpotifyArtistEmitInput = {
  stage: string;
  status: "success" | "failure" | "empty" | "invalid" | "partial_failure" | "skipped";
  failureReason?: string | null;
  details?: Record<string, unknown>;
};

type SpotifyArtistEmit = (input: SpotifyArtistEmitInput) => void;

/** Spotify Web API profile reads; `emit` is only called with the caller's scope. */
async function fetchSpotifyArtistInfoFromApi(
  trackId: string,
  token: string,
  emit: SpotifyArtistEmit
): Promise<SpotifyArtistInfo | null> {
  const doFetch = getFetch();
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  let stageName = "track_fetch";
  try {
    const trackResponse = await doFetch(`https://api.spotify.com/v1/tracks/${trackId}`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (!trackResponse.ok) {
      emit({
        stage: "track_fetch",
        status: "failure",
        failureReason: "spotify_api_http_error",
        details: {
          attempt: "track_http",
          httpStatus: trackResponse.status,
          contentType: responseContentType(trackResponse),
        },
      });
      return null;
    }
    let trackParseFailed = false;
    const trackData = (await trackResponse.json().catch(() => {
      trackParseFailed = true;
      return null;
    })) as {
      artists?: { id?: string; name?: string }[];
    } | null;
    if (trackParseFailed || !trackData || typeof trackData !== "object") {
      emit({
        stage: "track_fetch",
        status: "invalid",
        failureReason: "spotify_api_invalid_response",
        details: { attempt: "track_json", httpStatus: trackResponse.status },
      });
      return null;
    }
    const primary = trackData?.artists?.find(
      (artist) => /^[A-Za-z0-9]{22}$/.test(artist.id ?? "") && artist.name?.trim()
    );
    if (!primary?.id || !primary.name) {
      emit({
        stage: "track_fetch",
        status: "empty",
        failureReason: "spotify_api_incomplete_data",
        details: {
          attempt: "track_payload",
          httpStatus: trackResponse.status,
          responseShape: inspectSafeJsonResponseShape(trackData),
        },
      });
      return null;
    }
    emit({
      stage: "track_fetch",
      status: "success",
      details: { httpStatus: trackResponse.status, artistHash: hashMusicIdentifier(primary.id) },
    });

    const fallbackUrl = `https://open.spotify.com/artist/${primary.id}`;
    stageName = "artist_profile";
    let profileFailedReason: string | null = null;
    const profileResponse = await doFetch(`https://api.spotify.com/v1/artists/${primary.id}`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    }).catch((error: unknown) => {
      const safe = safeFetchErrorFields(error);
      profileFailedReason = safe.errorType === "timeout" || safe.errorType === "aborted"
        ? "spotify_api_timeout"
        : "spotify_api_network_error";
      emit({
        stage: "artist_profile",
        status: "failure",
        failureReason: profileFailedReason,
        details: { attempt: "profile_request", ...safe, artistHash: hashMusicIdentifier(primary.id) },
      });
      return null;
    });
    if (profileResponse && !profileResponse.ok) {
      profileFailedReason = "spotify_api_http_error";
      emit({
        stage: "artist_profile",
        status: "failure",
        failureReason: profileFailedReason,
        details: {
          attempt: "profile_http",
          httpStatus: profileResponse.status,
          contentType: responseContentType(profileResponse),
          artistHash: hashMusicIdentifier(primary.id),
        },
      });
    }
    let profileParseFailed = false;
    const profile = profileResponse?.ok
      ? ((await profileResponse.json().catch(() => {
          profileParseFailed = true;
          return null;
        })) as {
          name?: string;
          followers?: { total?: number };
          genres?: string[];
          popularity?: number;
          images?: { url?: string }[];
          external_urls?: { spotify?: string };
        } | null)
      : null;
    if (profileResponse?.ok && (profileParseFailed || !profile)) {
      profileFailedReason = "spotify_api_invalid_response";
      emit({
        stage: "artist_profile",
        status: "invalid",
        failureReason: profileFailedReason,
        details: {
          attempt: "profile_json",
          httpStatus: profileResponse.status,
          artistHash: hashMusicIdentifier(primary.id),
        },
      });
    } else if (profileResponse?.ok && profile) {
      emit({
        stage: "artist_profile",
        status: "success",
        details: { httpStatus: profileResponse.status, artistHash: hashMusicIdentifier(primary.id) },
      });
    }

    const artist: SpotifyArtistInfo = {
      name: profile?.name?.trim() || primary.name.trim(),
      spotifyUrl: isSafeHttpUrl(profile?.external_urls?.spotify)
        ? profile.external_urls.spotify
        : fallbackUrl,
      imageUrl: profile?.images?.find((image) => isSafeHttpUrl(image.url))?.url,
      followers:
        typeof profile?.followers?.total === "number" ? profile.followers.total : undefined,
      genres: Array.isArray(profile?.genres)
        ? profile.genres.filter((genre): genre is string => typeof genre === "string").slice(0, 5)
        : [],
      popularity:
        typeof profile?.popularity === "number" ? profile.popularity : undefined,
      source: "spotify",
    };
    emit({
      stage: "complete",
      status: profileFailedReason ? "partial_failure" : "success",
      failureReason: profileFailedReason,
      details: {
        artistHash: hashMusicIdentifier(primary.id),
        profileStatus: profileResponse?.status ?? "network_error",
        hasFollowers: typeof artist.followers === "number",
        genreCount: artist.genres.length,
        hasPopularity: typeof artist.popularity === "number",
      },
    });
    return artist;
  } catch (error) {
    const safe = errorFieldsOf(error, "spotify_artist_lookup_failed");
    emit({
      stage: stageName,
      status: "failure",
      failureReason: safe.errorType === "timeout" || safe.errorType === "aborted"
        ? "spotify_api_timeout"
        : "spotify_artist_lookup_failed",
      details: { attempt: "lookup", ...safe },
    });
    return null;
  }
}

/**
 * Fetch the primary artist profile for a Spotify track ID.
 * Spotify's unofficial token endpoint can be denied for a whole egress IP, so
 * the profile is cached, a denied token falls back to the web-player token, and
 * the public Deezer catalog is used when no Spotify API call succeeds.
 */
export async function fetchSpotifyArtistInfoForTrack(
  trackId: string
): Promise<SpotifyArtistInfo | null> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const trackHash = hashMusicIdentifier(trackId);
    const emit: SpotifyArtistEmit = (input) =>
      emitMusicEvent({
        event: "spotify.artist.lookup",
        stage: input.stage,
        status: input.status,
        failureReason: input.failureReason ?? null,
        startedAt,
        details: { trackHash, ...input.details },
      });

    if (!/^[A-Za-z0-9]{22}$/.test(trackId)) {
      emit({ stage: "validate", status: "invalid", failureReason: "invalid_track_id" });
      return null;
    }

    const cached = readSpotifyArtistCache(trackId);
    if (cached) {
      emit({
        stage: "cache",
        status: cached.artist ? "success" : "empty",
        failureReason: cached.artist ? null : "artist_info_cached_unavailable",
        details: { cacheHit: true, hasArtist: Boolean(cached.artist) },
      });
      return cached.artist;
    }

    const doFetch = getFetch();
    const fallback = async (spotifyFailure: string): Promise<SpotifyArtistInfo | null> => {
      const publicProfile = await fetchArtistInfoWithoutSpotifyApi(trackId, doFetch);
      if (publicProfile) {
        writeSpotifyArtistCache(trackId, publicProfile);
        emit({
          stage: "fallback",
          status: "success",
          details: {
            provider: publicProfile.source ?? "deezer",
            spotifyFailure,
            hasFollowers: typeof publicProfile.followers === "number",
          },
        });
        return publicProfile;
      }
      writeSpotifyArtistCache(trackId, null);
      emit({
        stage: "fallback",
        status: "empty",
        failureReason: "artist_info_unavailable_all_sources",
        details: { spotifyFailure, providersTried: ["spotify_api", "deezer"] },
      });
      return null;
    };

    let token = await getSpotifyAccessToken(doFetch);
    let tokenSource = "legacy";
    if (!token) {
      // Same Bearer format for api.spotify.com; the canvas path already uses it.
      token = await getCanvasWebToken(doFetch);
      if (token) tokenSource = "web";
    }
    if (!token) {
      emit({
        stage: "access_token",
        status: "failure",
        failureReason: "spotify_token_unavailable",
        details: {
          tokenFailureReason: _spotifyTokenFailureReason,
          httpStatus: _spotifyTokenFailureStatus ?? null,
        },
      });
      return fallback("spotify_token_unavailable");
    }
    emit({ stage: "access_token", status: "success", details: { tokenSource } });

    const artist = await fetchSpotifyArtistInfoFromApi(trackId, token, emit);
    if (artist) {
      writeSpotifyArtistCache(trackId, artist);
      return artist;
    }
    return fallback("spotify_api_unavailable");
  });
}

export function extractSpotifyArtistId(urlOrId: string): string | null {
  const raw = (urlOrId || "").trim();
  if (/^[A-Za-z0-9]{22}$/.test(raw)) return raw;
  const m = raw.match(/open\.spotify\.com\/(?:intl-[a-z0-9-]+\/)?artist\/([A-Za-z0-9]{22})/i);
  return m ? m[1] : null;
}

/** دیسکوگرافی آرتیست از اسپاتیفای (top tracks + تکمیل از آلبوم‌ها) با حذف تکراری و سقف تعداد */
export async function fetchSpotifyArtistTracks(
  artistIdOrUrl: string,
  maxTracks = 10
): Promise<{ artist: string; tracks: SpotifyTrackRef[] } | null> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const artistHash = hashMusicIdentifier(artistIdOrUrl);
    const emit = (input: {
      stage: string;
      status: "success" | "failure" | "empty" | "invalid" | "partial_failure" | "skipped";
      failureReason?: string | null;
      details?: Record<string, unknown>;
    }) =>
      emitMusicEvent({
        event: "spotify.artist.tracks",
        stage: input.stage,
        status: input.status,
        failureReason: input.failureReason ?? null,
        startedAt,
        details: { artistHash, ...input.details },
      });

    const artistId = extractSpotifyArtistId(artistIdOrUrl);
    if (!artistId) {
      emit({ stage: "validate", status: "invalid", failureReason: "invalid_artist_id" });
      return null;
    }
    const doFetch = getFetch();
    const token = await getSpotifyAccessToken(doFetch);
    if (!token) {
      emit({
        stage: "access_token",
        status: "failure",
        failureReason: "spotify_token_unavailable",
        details: {
          tokenFailureReason: _spotifyTokenFailureReason,
          httpStatus: _spotifyTokenFailureStatus ?? null,
        },
      });
      return null;
    }
    const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    const seen = new Map<string, SpotifyTrackRef>();
    const addItems = (items: unknown, fallbackCoverUrl?: string) => {
      if (!Array.isArray(items)) return;
      for (const raw of items as SpotifyApiTrackItem[]) {
        const ref = mapSpotifyTrackItem(raw, fallbackCoverUrl);
        if (ref && !seen.has(ref.spotifyId)) seen.set(ref.spotifyId, ref);
      }
    };

    let artistName = "Unknown Artist";
    let stageName = "artist_profile";
    let albumCount = 0;
    let albumTrackFailures = 0;
    let lastFailureReason: string | null = null;
    const noteFailure = (reason: string) => {
      lastFailureReason = reason;
    };
    try {
      const artistRes = await doFetch(`https://api.spotify.com/v1/artists/${artistId}`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (artistRes.ok) {
        let parseFailed = false;
        const aj = (await artistRes.json().catch(() => {
          parseFailed = true;
          return null;
        })) as { name?: string } | null;
        const nm = cleanMediaTitle(typeof aj?.name === "string" ? aj.name : "");
        if (parseFailed) {
          noteFailure("spotify_api_invalid_response");
          emit({
            stage: "artist_profile",
            status: "invalid",
            failureReason: "spotify_api_invalid_response",
            details: { attempt: "artist_json", httpStatus: artistRes.status },
          });
        } else if (nm) {
          artistName = nm;
          emit({ stage: "artist_profile", status: "success", details: { httpStatus: artistRes.status } });
        } else {
          noteFailure("spotify_api_incomplete_data");
          emit({
            stage: "artist_profile",
            status: "empty",
            failureReason: "spotify_api_incomplete_data",
            details: {
              attempt: "artist_payload",
              httpStatus: artistRes.status,
              responseShape: inspectSafeJsonResponseShape(aj),
            },
          });
        }
      } else {
        noteFailure("spotify_api_http_error");
        emit({
          stage: "artist_profile",
          status: "failure",
          failureReason: "spotify_api_http_error",
          details: {
            attempt: "artist_http",
            httpStatus: artistRes.status,
            contentType: responseContentType(artistRes),
          },
        });
      }

      stageName = "top_tracks";
      const topRes = await doFetch(
        `https://api.spotify.com/v1/artists/${artistId}/top-tracks?market=US`,
        { headers, signal: AbortSignal.timeout(6_000) }
      );
      if (topRes.ok) {
        let parseFailed = false;
        const tj = (await topRes.json().catch(() => {
          parseFailed = true;
          return null;
        })) as { tracks?: unknown } | null;
        if (parseFailed || !tj || typeof tj !== "object") {
          noteFailure("spotify_api_invalid_response");
          emit({
            stage: "top_tracks",
            status: "invalid",
            failureReason: "spotify_api_invalid_response",
            details: { attempt: "top_tracks_json", httpStatus: topRes.status },
          });
        } else if (!Array.isArray(tj.tracks)) {
          noteFailure("spotify_api_incomplete_data");
          emit({
            stage: "top_tracks",
            status: "empty",
            failureReason: "spotify_api_incomplete_data",
            details: {
              attempt: "top_tracks_payload",
              httpStatus: topRes.status,
              responseShape: inspectSafeJsonResponseShape(tj),
            },
          });
        } else {
          addItems(tj.tracks);
          emit({
            stage: "top_tracks",
            status: seen.size > 0 ? "success" : "empty",
            failureReason: seen.size > 0 ? null : "no_results",
            details: { httpStatus: topRes.status, trackCount: seen.size, itemCount: tj.tracks.length },
          });
        }
      } else {
        noteFailure("spotify_api_http_error");
        emit({
          stage: "top_tracks",
          status: "failure",
          failureReason: "spotify_api_http_error",
          details: {
            attempt: "top_tracks_http",
            httpStatus: topRes.status,
            contentType: responseContentType(topRes),
          },
        });
      }

      if (seen.size < maxTracks) {
        stageName = "albums";
        const albRes = await doFetch(
          `https://api.spotify.com/v1/artists/${artistId}/albums?include_groups=album,single&limit=10&market=US`,
          { headers, signal: AbortSignal.timeout(6_000) }
        );
        if (albRes.ok) {
          let parseFailed = false;
          const aj = (await albRes.json().catch(() => {
            parseFailed = true;
            return null;
          })) as {
            items?: { id?: string; images?: { url?: string }[] }[];
          } | null;
          if (parseFailed || !aj || typeof aj !== "object") {
            noteFailure("spotify_api_invalid_response");
            emit({
              stage: "albums",
              status: "invalid",
              failureReason: "spotify_api_invalid_response",
              details: { attempt: "albums_json", httpStatus: albRes.status },
            });
          } else if (!Array.isArray(aj.items)) {
            noteFailure("spotify_api_incomplete_data");
            emit({
              stage: "albums",
              status: "empty",
              failureReason: "spotify_api_incomplete_data",
              details: {
                attempt: "albums_payload",
                httpStatus: albRes.status,
                responseShape: inspectSafeJsonResponseShape(aj),
              },
            });
          } else {
            emit({
              stage: "albums",
              status: aj.items.length > 0 ? "success" : "empty",
              failureReason: aj.items.length > 0 ? null : "no_results",
              details: { httpStatus: albRes.status, albumCount: aj.items.length },
            });
            for (const album of aj.items) {
              if (seen.size >= maxTracks) break;
              if (!album?.id) continue;
              albumCount += 1;
              stageName = "album_tracks";
              const albumHash = hashMusicIdentifier(album.id);
              const trRes = await doFetch(
                `https://api.spotify.com/v1/albums/${album.id}/tracks?limit=50`,
                { headers, signal: AbortSignal.timeout(6_000) }
              );
              if (!trRes.ok) {
                albumTrackFailures += 1;
                noteFailure("spotify_api_http_error");
                emit({
                  stage: "album_tracks",
                  status: "failure",
                  failureReason: "spotify_api_http_error",
                  details: {
                    attempt: "album_tracks_http",
                    albumHash,
                    httpStatus: trRes.status,
                    contentType: responseContentType(trRes),
                  },
                });
                continue;
              }
              let parseFailed = false;
              const tj = (await trRes.json().catch(() => {
                parseFailed = true;
                return null;
              })) as { items?: unknown } | null;
              if (parseFailed || !tj || typeof tj !== "object") {
                albumTrackFailures += 1;
                noteFailure("spotify_api_invalid_response");
                emit({
                  stage: "album_tracks",
                  status: "invalid",
                  failureReason: "spotify_api_invalid_response",
                  details: { attempt: "album_tracks_json", albumHash, httpStatus: trRes.status },
                });
                continue;
              }
              if (!Array.isArray(tj.items)) {
                albumTrackFailures += 1;
                noteFailure("spotify_api_incomplete_data");
                emit({
                  stage: "album_tracks",
                  status: "empty",
                  failureReason: "spotify_api_incomplete_data",
                  details: {
                    attempt: "album_tracks_payload",
                    albumHash,
                    httpStatus: trRes.status,
                    responseShape: inspectSafeJsonResponseShape(tj),
                  },
                });
                continue;
              }
              addItems(tj.items, album.images?.[0]?.url);
            }
          }
        } else {
          noteFailure("spotify_api_http_error");
          emit({
            stage: "albums",
            status: "failure",
            failureReason: "spotify_api_http_error",
            details: {
              attempt: "albums_http",
              httpStatus: albRes.status,
              contentType: responseContentType(albRes),
            },
          });
        }
      }
    } catch (error) {
      const safe = errorFieldsOf(error, "spotify_artist_tracks_failed");
      const failureReason = safe.errorType === "timeout" || safe.errorType === "aborted"
        ? "spotify_api_timeout"
        : "spotify_api_network_error";
      emit({
        stage: stageName,
        status: seen.size > 0 ? "partial_failure" : "failure",
        failureReason,
        details: {
          attempt: `${stageName}_request`,
          ...safe,
          trackCount: seen.size,
          albumCount,
          albumTrackFailures,
        },
      });
      if (seen.size) {
        emit({
          stage: "complete",
          status: "partial_failure",
          failureReason,
          details: {
            artistHash: hashMusicIdentifier(artistId),
            trackCount: Math.min(seen.size, maxTracks),
            albumCount,
            albumTrackFailures,
          },
        });
        return { artist: artistName, tracks: [...seen.values()].slice(0, maxTracks) };
      }
      return null;
    }
    if (!seen.size) {
      emit({
        stage: "complete",
        status: "empty",
        failureReason: lastFailureReason ?? "no_results",
        details: {
          artistHash: hashMusicIdentifier(artistId),
          trackCount: 0,
          albumCount,
          albumTrackFailures,
        },
      });
      return null;
    }
    emit({
      stage: "complete",
      status: lastFailureReason ? "partial_failure" : "success",
      failureReason: lastFailureReason,
      details: {
        artistHash: hashMusicIdentifier(artistId),
        trackCount: Math.min(seen.size, maxTracks),
        albumCount,
        albumTrackFailures,
      },
    });
    return { artist: artistName, tracks: [...seen.values()].slice(0, maxTracks) };
  });
}

// ============================================================================
// ۶) Orchestrator: Multi-Provider Audio Waterfall + Direct Catalog Fallback
// ============================================================================

/** رتبهٔ منابع صدا طبق ترتیب مرجع: ساندکلاد/کاتالوگ مستقیم ← کانورتورهای یوتیوب */
function multiProviderRank(c: SourcedMp3): number {
  if (c.source === "soundcloud" && !c.preferStreamUpload) return 100;
  if (c.source === "jiosaavn" && c.qualityLabel === "320kbps") return 95;
  if (c.source === "jiosaavn") return 88;
  if (c.source === "soundcloud") return 84;
  if (c.source === "savetube") return 80;
  if (c.source === "cnvmp3") return 78;
  if (c.source === "youtube-music") return 90;
  if (c.source === "piped") return 70;
  return 50;
}

export async function resolveMultiProviderAudio(
  track: IdentifiedTrack,
  options?: { rawQuery?: string; instrumental?: boolean }
): Promise<{ primary: SourcedMp3; fallbacks: SourcedMp3[] } | null> {
  return withinMusicScope(async () => {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const emitWaterfall = (
    result: SourcedMp3 | null,
    failureReason: string | null,
    extra: Record<string, unknown> = {}
  ) => {
    emitProviderOutcome({
      provider: "multi-provider-waterfall",
      startedAt,
      attempts,
      result: result
        ? { source: result.source, qualityLabel: result.qualityLabel, fileExtension: result.fileExtension }
        : null,
      failureReason,
      aggregate: true,
      details: {
        resolver: "resolveMultiProviderAudio",
        primaryWindowMs: 8_000,
        candidateCount: candidates.length,
        succeededProviders: [...providerNamesSucceeded],
        failedProviders: [...providerNamesFailed],
        ...extra,
      },
    });
  };
  const providerNamesSucceeded = new Set<string>();
  const providerNamesFailed = new Set<string>();
  const rawQuery = options?.rawQuery;

  const primaryTasks: Array<{ name: string; task: Promise<SourcedMp3 | null> }> = [];
  const musicMediaStrict = track.identifiedBy === "shazam" || track.youtubeMusicTrack === true || Boolean(track.youtubeUrl);
  if (track.youtubeUrl) {
    const vid = extractYoutubeVideoId(track.youtubeUrl);
    if (track.youtubeMusicTrack && vid) {
      // A YouTube Music item is sourced only from the audio-stream API. Never
      // pass an ordinary Shazam/YouTube result to a video-to-audio converter.
      primaryTasks.push({ name: "youtube-music", task: fetchPipedAudio(vid, { youtubeMusic: true }) });
    } else if (!musicMediaStrict) {
      primaryTasks.push({ name: "savetube", task: fetchSaveTubeMp3(track.youtubeUrl) });
      primaryTasks.push({ name: "cnvmp3", task: fetchCnvMp3(track.youtubeUrl, track.title) });
      if (vid) primaryTasks.push({ name: "piped", task: fetchPipedAudio(vid) });
    }
  }
  primaryTasks.push({ name: "soundcloud", task: searchSoundCloudMp3(track, rawQuery) });
  if (!musicMediaStrict) primaryTasks.push({ name: "jiosaavn", task: searchJioSaavnMp3(track, rawQuery) });
  const providerOfCandidate = new Map<SourcedMp3, string>();

  // مسابقهٔ سرعت: هیت ساندکلاد مستقیم (رتبهٔ ۱۰۰) بلافاصله برمی‌گردد؛ وگرنه حداکثر
  // ۸ ثانیه برای جمع‌شدن کاندیداهای سریع صبر می‌کنیم تا fallbackها کامل باشند.
  // قبلاً allSettled یعنی انتظار برای کندترین سرویس (SaveTube تا ~۴۰ ثانیه) — علت اصلی کندی تحویل بود.
  const candidates: SourcedMp3[] = [];
  let windowTimedOut = false;
  await new Promise<void>((resolve) => {
    let remaining = primaryTasks.length;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (!done) {
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      }
    };
    if (remaining === 0) {
      finish();
      return;
    }
    timer = setTimeout(() => {
      if (candidates.length > 0) {
        windowTimedOut = true;
        finish();
      }
    }, 8_000);
    for (const { name, task } of primaryTasks) {
      task
        .then((v) => {
          if (v) {
            candidates.push(v);
            providerOfCandidate.set(v, name);
            providerNamesSucceeded.add(name);
            if (multiProviderRank(v) >= 100) finish();
          } else {
            providerNamesFailed.add(name);
          }
        })
        .catch((error: unknown) => {
          providerNamesFailed.add(name);
          const safe = classifyFetchError(error);
          attempts.push({
            attempt: `primary_${name}`,
            status: "failure",
            failureReason: safe.failureReason,
            errorName: safe.errorName,
            errorCode: safe.errorCode,
            syscall: safe.syscall,
            httpStatus: safe.httpStatus,
            optional: true,
          });
        })
        .finally(() => {
          remaining -= 1;
          if (remaining <= 0) finish();
        });
    }
  });

  candidates.sort((a, b) => multiProviderRank(b) - multiProviderRank(a));

  if (candidates.length === 0 && track.youtubeUrl && !musicMediaStrict) {
    const videoId = extractYoutubeVideoId(track.youtubeUrl);
    const secondaryProviders: Array<{ name: string; task: Promise<SourcedMp3 | null> }> = [
      { name: "oceansaver", task: fetchOceanSaverMp3(track.youtubeUrl) },
      { name: "jsonconverter", task: fetchJsonConverterMp3(track.youtubeUrl) },
      { name: "youtube-innertube", task: videoId ? fetchYoutubeInnerTubeM4a(videoId) : Promise.resolve(null) },
    ];
    const secondary = await Promise.allSettled(secondaryProviders.map((entry) => entry.task));
    secondary.forEach((r, index) => {
      const name = secondaryProviders[index].name;
      if (r.status === "fulfilled" && r.value) {
        candidates.push(r.value);
        providerOfCandidate.set(r.value, name);
        providerNamesSucceeded.add(name);
      } else if (r.status === "rejected") {
        providerNamesFailed.add(name);
        const safe = classifyFetchError(r.reason);
        attempts.push({
          attempt: `secondary_${name}`,
          status: "failure",
          failureReason: safe.failureReason,
          errorName: safe.errorName,
          errorCode: safe.errorCode,
          syscall: safe.syscall,
          httpStatus: safe.httpStatus,
          optional: true,
        });
      } else {
        providerNamesFailed.add(name);
      }
    });
  }

  if (candidates.length === 0) {
    emitWaterfall(null, "all_providers_empty", { windowTimedOut });
    return null;
  }

  emitWaterfall(candidates[0], null, {
    windowTimedOut,
    selectedProvider: providerOfCandidate.get(candidates[0]) ?? null,
    fallbackCount: candidates.length - 1,
  });
  return {
    primary: candidates[0],
    fallbacks: candidates.slice(1),
  };
  });
}

/** صدای مستقیم از کاتالوگ‌ها (ساندکلاد اول، بعد جیوساون) بدون نیاز به یوتیوب */
export async function resolveDirectCatalogAudio(
  track: IdentifiedTrack,
  rawQuery?: string
): Promise<{ primary: SourcedMp3; fallbacks: SourcedMp3[] } | null> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const attempts: DiagnosticAttempt[] = [];
    const soundcloudAndYoutubeMusicOnly = track.identifiedBy === "shazam" || track.youtubeMusicTrack === true || Boolean(track.youtubeUrl);
    const names = soundcloudAndYoutubeMusicOnly ? ["soundcloud"] : ["soundcloud", "jiosaavn"];
    const catalogTasks = soundcloudAndYoutubeMusicOnly
      ? [searchSoundCloudMp3(track, rawQuery)]
      : [searchSoundCloudMp3(track, rawQuery), searchJioSaavnMp3(track, rawQuery)];
    const settled = await Promise.allSettled(catalogTasks);
    settled.forEach((r, index) => {
      if (r.status === "rejected") {
        const safe = classifyFetchError(r.reason);
        attempts.push({
          attempt: `catalog_${names[index]}`,
          status: "failure",
          failureReason: safe.failureReason,
          errorName: safe.errorName,
          errorCode: safe.errorCode,
          syscall: safe.syscall,
          httpStatus: safe.httpStatus,
          optional: true,
        });
      } else if (!r.value) {
        attempts.push({
          attempt: `catalog_${names[index]}`,
          status: "empty",
          failureReason: "no_result",
          optional: true,
        });
      }
    });
    const hits = settled
      .filter((r): r is PromiseFulfilledResult<SourcedMp3 | null> => r.status === "fulfilled")
      .map((r) => r.value)
      .filter((v): v is SourcedMp3 => Boolean(v));
    emitProviderOutcome({
      provider: "direct-catalog",
      startedAt,
      attempts,
      result: hits[0] ?? null,
      failureReason: hits.length ? null : "catalog_providers_empty",
      aggregate: true,
      details: {
        resolver: "resolveDirectCatalogAudio",
        candidateCount: hits.length,
        rejectedProviders: settled
          .map((r, index) => (r.status === "rejected" ? names[index] : null))
          .filter(Boolean),
      },
    });
    if (!hits.length) return null;
    return { primary: hits[0], fallbacks: hits.slice(1) };
  });
}

/**
 * Fallback برای حالتی که youtube-sr موقتاً در دسترس نباشد (مثلاً محدودیت نرخ یوتیوب روی سرور)،
 * تا همچنان آهنگ از طریق SoundCloud یا JioSaavn شناسایی و ارسال شود.
 */
export async function searchDirectCatalogFallback(
  rawQuery: string
): Promise<{ track: IdentifiedTrack; mp3: SourcedMp3; fallbacks: SourcedMp3[] } | null> {
  const clean = cleanTrackQuery("", rawQuery) || normalizeMusicText(rawQuery);
  if (!clean) return null;

  const parsed = parseArtistAndTitle(normalizeMusicText(rawQuery));
  const probeTrack: IdentifiedTrack = {
    title: parsed.title,
    artist: parsed.artist,
    cacheKey: buildTrackCacheKey(parsed.artist, parsed.title),
    isPersian: isPersianText(rawQuery),
    identifiedBy: "query",
  };

  const catalogHit = await resolveDirectCatalogAudio(probeTrack, clean);
  if (!catalogHit) return null;

  const hits = [catalogHit.primary, ...catalogHit.fallbacks];
  const best = hits[0];
  const finalArtist = best.artist || parsed.artist;
  const finalTitle = best.title || parsed.title;

  return {
    track: {
      title: finalTitle,
      artist: finalArtist,
      cacheKey: buildTrackCacheKey(finalArtist, finalTitle),
      isPersian: isPersianText(`${finalArtist} ${finalTitle} ${rawQuery}`),
      durationSec: best.durationSec,
      coverUrl: best.coverUrl,
      identifiedBy: "catalog",
      confidence: "high",
    },
    mp3: best,
    fallbacks: hits.slice(1),
  };
}
