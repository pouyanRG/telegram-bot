import {
  emitProviderOutcome,
  musicErrorAttempt,
  musicHttpAttempt,
  withinMusicScope,
} from "./musicDiagnostics";
import {
  classifyFetchError,
  extractSafeProviderErrorCode,
  notifyDiagnostic,
  responseContentType,
  type CobaltHttp400Inspection,
  type DiagnosticAttempt,
  type VideoProviderObserver,
  type VideoProviderTrace,
} from "./spotifyMusicVideoDiagnostics";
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
  video?: string;
  picker?: { type?: string; url?: string }[];
  error?: { code?: string } | string;
};

/** Inspect discarded HTTP 400 responses without retaining bodies, messages or URLs. */
async function inspectCobaltHttp400(response: Response): Promise<{
  providerErrorCode: string | number | null;
  http400Inspection: CobaltHttp400Inspection;
}> {
  try {
    const mime = responseContentType(response);
    if (mime && mime !== "application/json" && !mime.endsWith("+json")) {
      return { providerErrorCode: null, http400Inspection: "non_json_response" };
    }
    const payload: unknown = await response.json();
    const providerErrorCode = extractSafeProviderErrorCode(payload);
    return {
      providerErrorCode,
      http400Inspection: providerErrorCode !== null ? "json_code_found" : "json_without_safe_code",
    };
  } catch (error) {
    return {
      providerErrorCode: null,
      http400Inspection: error instanceof SyntaxError ? "json_parse_failed" : "inspection_failed",
    };
  }
}

function extractCobaltMediaUrl(
  payload: CobaltApiResponse,
  endpoint: string,
  type: "audio" | "video",
  trace?: VideoProviderTrace
): string | null {
  let rawUrl: string | undefined;
  if (
    (payload.status === "tunnel" || payload.status === "redirect" || payload.status === "stream") &&
    typeof payload.url === "string"
  ) {
    rawUrl = payload.url;
  } else if (payload.status === "picker") {
    rawUrl = type === "audio"
      ? payload.audio || payload.picker?.find((p) => p.type === "audio")?.url || payload.picker?.[0]?.url
      : payload.video || payload.picker?.find((p) => p.type === "video")?.url;
  } else if (typeof payload.url === "string" && payload.status !== "error") {
    rawUrl = payload.url;
  }

  if (!rawUrl) return null;
  try {
    const resolved = new URL(rawUrl, endpoint).toString();
    const valid = isSafeHttpUrl(resolved);
    if (!valid && trace) trace.sawInvalidOutputUrl = true;
    return valid ? resolved : null;
  } catch {
    if (trace) trace.sawInvalidOutputUrl = true;
    return null;
  }
}

export async function fetchCobaltMp3(youtubeUrl: string): Promise<SourcedMp3 | null> {
  return withinMusicScope(async () => {
  const startedAt = Date.now();
  const attempts: DiagnosticAttempt[] = [];
  const finish = (result: SourcedMp3 | null) => {
    emitProviderOutcome({
      provider: "cobalt",
      startedAt,
      attempts,
      result,
      details: { resolver: "fetchCobaltMp3" },
    });
    return result;
  };
  if (!isSafeHttpUrl(youtubeUrl)) {
    attempts.push({ attempt: "validate", status: "empty", failureReason: "invalid_youtube_url" });
    return finish(null);
  }

  const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
  const apiKey = process.env.COBALT_API_KEY?.trim();
  const hasCustomEndpoints = getConfiguredCobaltEndpoints().length > 0;
  let endpointIndex = 0;

  for (const endpoint of getCobaltEndpoints()) {
    const attemptName = `endpoint_${++endpointIndex}`;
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
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        attempts.push(musicHttpAttempt(attemptName, res));
        console.warn(`cobalt HTTP ${res.status} from ${new URL(endpoint).hostname}`);
        continue;
      }

      let payload: CobaltApiResponse | null = null;
      let parseFailed = false;
      payload = (await res.json().catch(() => {
        parseFailed = true;
        return null;
      })) as CobaltApiResponse | null;
      if (parseFailed) {
        attempts.push({ attempt: attemptName, status: "failure", failureReason: "json_parse_error", httpStatus: res.status });
        continue;
      }
      if (!payload || typeof payload !== "object") {
        attempts.push({ attempt: attemptName, status: "empty", failureReason: "invalid_json_payload", httpStatus: res.status });
        continue;
      }

      if (payload.status === "error") {
        const code =
          typeof payload.error === "object" && payload.error !== null
            ? payload.error.code
            : payload.error;
        attempts.push({
          attempt: attemptName,
          status: "failure",
          failureReason: "provider_api_error",
          httpStatus: res.status,
          providerErrorCode: extractSafeProviderErrorCode(payload),
        });
        console.warn("cobalt API error:", code ?? "unknown");
        continue;
      }

      const resolved = extractCobaltMediaUrl(payload, endpoint, "audio");
      if (!resolved) {
        attempts.push({ attempt: attemptName, status: "empty", failureReason: "missing_media_url", httpStatus: res.status });
        continue;
      }

      attempts.push({ attempt: attemptName, status: "success", httpStatus: res.status });
      return finish({
        mp3Url: resolved,
        source: "cobalt",
        qualityLabel: "320kbps",
        fileExtension: "mp3",
      });
    } catch (err) {
      attempts.push(musicErrorAttempt(attemptName, err));
      console.warn("cobalt request error:", err instanceof Error ? err.message : "unknown");
    }
  }

  return finish(null);
  });
}

/** Resolve a YouTube video to a direct downloadable video URL (targeting 480p for Telegram upload). */
export async function fetchCobaltVideoUrl(
  youtubeUrl: string,
  observer?: VideoProviderObserver
): Promise<string | null> {
  const trace: VideoProviderTrace = { attempts: [] };
  try {
    if (!isSafeHttpUrl(youtubeUrl)) {
      trace.attempts.push({ attempt: "validate", status: "empty", failureReason: "invalid_youtube_url" });
      return null;
    }

    const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
    const apiKey = process.env.COBALT_API_KEY?.trim();
    const configuredEndpoints = getConfiguredCobaltEndpoints();
    const hasCustomEndpoints = configuredEndpoints.length > 0;
    trace.configuration = {
      apiUrlConfigured: Boolean(process.env.COBALT_API_URL?.trim()),
      apiUrlsConfigured: Boolean(process.env.COBALT_API_URLS?.split(",").some((value) => value.trim().length > 0)),
      apiKeyConfigured: Boolean(apiKey),
      customEndpointConfigured: hasCustomEndpoints,
    };
    const endpoints = getCobaltEndpoints();

    for (let index = 0; index < endpoints.length; index++) {
      const endpoint = endpoints[index];
      const attempt = `endpoint_${index + 1}`;
      const endpointDiagnostics: Pick<DiagnosticAttempt, "endpointSource"> = {
        endpointSource: configuredEndpoints.includes(endpoint) ? "configured" : "default",
      };
      const isUnauthDefault =
        !_fetchOverride && !apiKey && !hasCustomEndpoints && endpoint === "https://api.cobalt.tools/";
      try {
        const headers: Record<string, string> = {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "TelegramMusicBot/1.0 (+https://cobalt.tools)",
        };
        if (apiKey) headers.Authorization = `Api-Key ${apiKey}`;
        const isLegacyApiJson = /\/api\/json\/?$/i.test(new URL(endpoint).pathname);
        const bodyPayload = isLegacyApiJson
          ? { url: youtubeUrl, isAudioOnly: false, vQuality: "480" }
          : { url: youtubeUrl, downloadMode: "auto", videoQuality: "480", filenameStyle: "basic" };
        const res = await doFetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(bodyPayload),
          signal: AbortSignal.timeout(isUnauthDefault ? COBALT_UNAUTH_DEFAULT_TIMEOUT_MS : COBALT_TIMEOUT_MS),
        });
        if (!res.ok) {
          const http400Diagnostics = res.status === 400
            ? await inspectCobaltHttp400(res)
            : null;
          trace.attempts.push({
            attempt,
            status: "failure",
            failureReason: "http_error",
            httpStatus: res.status,
            contentType: responseContentType(res),
            ...endpointDiagnostics,
            ...(http400Diagnostics ?? {}),
          });
          if (!observer) console.warn(`cobalt video HTTP ${res.status} from ${new URL(endpoint).hostname}`);
          continue;
        }
        let payload: CobaltApiResponse | null;
        try {
          payload = (await res.json()) as CobaltApiResponse | null;
        } catch (error) {
          const safe = classifyFetchError(error);
          trace.attempts.push({ attempt: `${attempt}_json`, status: "failure", failureReason: "json_parse_error", httpStatus: res.status, errorName: safe.errorName, errorCode: safe.errorCode, ...endpointDiagnostics });
          continue;
        }
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          trace.attempts.push({ attempt, status: "empty", failureReason: "invalid_json_payload", httpStatus: res.status, ...endpointDiagnostics });
          continue;
        }
        if (payload.status === "error") {
          const code = typeof payload.error === "object" && payload.error !== null ? payload.error.code : payload.error;
          trace.attempts.push({
            attempt,
            status: "failure",
            failureReason: "provider_api_error",
            httpStatus: res.status,
            providerErrorCode: extractSafeProviderErrorCode(payload),
            ...endpointDiagnostics,
          });
          if (!observer) console.warn("cobalt video API error:", code ?? "unknown");
          continue;
        }
        const resolved = extractCobaltMediaUrl(payload, endpoint, "video", trace);
        if (resolved) {
          trace.attempts.push({ attempt, status: "success", httpStatus: res.status, ...endpointDiagnostics });
          return resolved;
        }
        trace.attempts.push({
          attempt,
          status: trace.sawInvalidOutputUrl ? "failure" : "empty",
          failureReason: trace.sawInvalidOutputUrl ? "invalid_output_url" : "missing_media_url",
          httpStatus: res.status,
          ...endpointDiagnostics,
        });
      } catch (err) {
        const safe = classifyFetchError(err);
        trace.attempts.push({ attempt, status: "failure", failureReason: safe.failureReason, errorName: safe.errorName, errorCode: safe.errorCode, syscall: safe.syscall, httpStatus: safe.httpStatus, ...endpointDiagnostics });
        if (!observer) console.warn("cobalt video request error:", err instanceof Error ? err.message : "unknown");
      }
    }
    return null;
  } catch (error) {
    const safe = classifyFetchError(error);
    trace.attempts.push({ attempt: "resolver", status: "failure", failureReason: safe.failureReason, errorName: safe.errorName, errorCode: safe.errorCode });
    throw error;
  } finally {
    notifyDiagnostic(observer, trace);
  }
}
