import { createHash, randomUUID } from "node:crypto";

/**
 * Diagnostic logging for the Spotify Music Video request path.
 *
 * This module deliberately knows nothing about candidate scoring or provider
 * selection. Producers send it small, structured traces; this module sanitizes
 * them, emits one JSON object per line, and aggregates a single request summary.
 * Raw errors, response bodies, media URLs, Telegram file IDs and catalog IDs are
 * never serialized.
 */

export const SPOTIFY_MUSIC_VIDEO_PROVIDERS = [
  "youtube-direct",
  "youtube-progressive",
  "oceansaver",
  "savetube",
  "cobalt",
] as const;

export type SpotifyMusicVideoProvider = (typeof SPOTIFY_MUSIC_VIDEO_PROVIDERS)[number];
export type SpotifyMusicVideoStage =
  | "spotify_metadata"
  | "cache"
  | "youtube_search"
  | "provider_resolution"
  | "video_download"
  | "mp4_validation"
  | "telegram_upload"
  | "summary";

export type SpotifyMusicVideoEventName =
  | "spotify_music_video_metadata"
  | "spotify_music_video_cache"
  | "spotify_music_video_youtube_search"
  | "spotify_music_video_provider"
  | "spotify_music_video_download"
  | "spotify_music_video_mp4_validation"
  | "spotify_music_video_telegram_upload"
  | "spotify_music_video_summary";

export type DiagnosticStatus =
  | "success"
  | "failure"
  | "empty"
  | "hit"
  | "miss"
  | "invalid"
  | "partial_failure"
  | "skipped";

export interface SafeErrorFields {
  failureReason: string;
  errorName: string | null;
  errorCode: string | number | null;
  syscall: string | null;
  httpStatus: number | null;
  telegramErrorCode: number | null;
  errorType:
    | "http"
    | "timeout"
    | "aborted"
    | "network"
    | "parse"
    | "telegram_api"
    | "size_limit"
    | "validation"
    | "provider"
    | "unknown";
}

export type SafeJsonValueType =
  | "null"
  | "string"
  | "number"
  | "boolean"
  | "array"
  | "object"
  | "undefined"
  | "unavailable";

export interface SafeJsonResponseShape {
  rootType: SafeJsonValueType;
  keyCount: number;
  keys: Array<{ key: string; type: SafeJsonValueType }>;
  redactedKeyCount: number;
  truncated: boolean;
}

export type DiagnosticResponsePhase = "before_response" | "after_response";
export type CobaltHttp400Inspection =
  | "json_code_found"
  | "json_without_safe_code"
  | "json_parse_failed"
  | "non_json_response"
  | "inspection_failed";

export interface CobaltConfigurationTrace {
  apiUrlConfigured: boolean;
  apiUrlsConfigured: boolean;
  apiKeyConfigured: boolean;
  customEndpointConfigured: boolean;
}

export interface DiagnosticAttempt {
  attempt: string;
  status: "success" | "failure" | "empty";
  elapsedMs?: number;
  httpStatus?: number | null;
  contentType?: string | null;
  failureReason?: string | null;
  errorName?: string | null;
  errorCode?: string | number | null;
  providerErrorCode?: string | number | null;
  syscall?: string | null;
  /** Whether headers had arrived for this specific HTTP attempt before it failed. */
  responsePhase?: DiagnosticResponsePhase;
  optional?: boolean;
  /** Safe YouTube InnerTube diagnostics; human-readable reasons are never copied. */
  playabilityStatus?: string | null;
  playabilityReasonCode?: string | number | null;
  playabilityReasonPresent?: boolean;
  streamingDataPresent?: boolean;
  formatsCount?: number | null;
  adaptiveFormatsCount?: number | null;
  /** Structural JSON types only; response values are never included. */
  responseShape?: SafeJsonResponseShape;
  /** Cobalt-only safe HTTP 400 inspection and endpoint source. */
  http400Inspection?: CobaltHttp400Inspection;
  endpointSource?: "configured" | "default";
  /** Direct YouTube BOT_CHECK escalation identity; present only when escalated. */
  youtubeTransport?: "direct" | "proxy";
  youtubeAuth?: "anonymous" | "cookie";
  /** Strictly classified relay metadata response; no response bodies or raw headers. */
  relayPhase?: "metadata";
  relayRound?: number;
  budgetMsAtStart?: number;
  relayServer?: "cloudflare" | "other" | "unavailable";
  relayChallenge?: "cloudflare_managed" | "not_indicated";
}

export interface RelayDiscoveryTrace {
  source: "registry" | "registry_cache" | "stale_cache" | "default" | "configured" | "test_override";
  instanceCount: number;
  failure?: "http_error" | "timeout" | "aborted" | "network_error" | "parse_error" | "invalid_registry" | "no_usable_instances" | "unknown";
  httpStatus?: number | null;
}

export interface SpotifyMetadataTrace {
  attempts: DiagnosticAttempt[];
}

export type SpotifyMetadataObserver = (trace: SpotifyMetadataTrace) => void | Promise<void>;

export interface VideoProviderTrace {
  attempts: DiagnosticAttempt[];
  /** Set when a resolver produced a URL which failed the existing URL guard. */
  sawInvalidOutputUrl?: boolean;
  /** Presence flags only; environment variable values are never retained. */
  configuration?: CobaltConfigurationTrace;
  relayDiscovery?: RelayDiscoveryTrace;
}

export type VideoProviderObserver = (trace: VideoProviderTrace) => void | Promise<void>;

export type YoutubeCandidateDisposition = "selected" | "rejected" | "not_selected";

export interface YoutubeCandidateTrace {
  index: number;
  youtubeId?: string | null;
  disposition: YoutubeCandidateDisposition;
  rejectionReason: string | null;
  score?: number;
  querySource?: string;
  candidateTitle?: string;
  titleMatchPercent?: number;
  primaryArtistMatch?: boolean | null;
  featuredArtistMatch?: boolean | null;
  channelMatch?: boolean;
  channelVerified?: boolean;
  durationResult?: string | null;
}

export interface YoutubeSearchAttemptTrace {
  source: string;
  queryHash: string;
  resultCount: number;
  elapsedMs: number;
  failureReason: string | null;
}

export interface YoutubeSearchTrace {
  resultCount: number;
  searchAttempts: number;
  candidates: YoutubeCandidateTrace[];
  rawResultCount?: number;
  uniqueCandidateCount?: number;
  duplicateResultCount?: number;
  searches?: YoutubeSearchAttemptTrace[];
  searchError?: unknown;
  failureReason?: string | null;
}

export type YoutubeSearchObserver = (trace: YoutubeSearchTrace) => void | Promise<void>;

export interface YoutubeSearchLogEvent extends Record<string, unknown> {
  event: "spotify_music_video_youtube_search";
  stage: "youtube_search";
  query: string;
  queryHash: string;
  resultCount: number;
  rejectedCount: number;
  notSelectedCount: number;
  rejectedCandidates: Array<{
    index: number;
    candidateHash: string | null;
    candidateTitle: string | null;
    querySource: string | null;
    reason: string;
    disposition: "selected" | "rejected" | "not_selected";
    score: number | null;
    titleMatchPercent: number | null;
    primaryArtistMatch: boolean | null;
    featuredArtistMatch: boolean | null;
    channelMatch: boolean | null;
    channelVerified: boolean | null;
    durationResult: string | null;
  }>;
  uniqueCandidateCount: number;
  duplicateResultCount: number;
  searches: Array<{
    source: string;
    queryHash: string;
    resultCount: number;
    elapsedMs: number;
    failureReason: string | null;
  }>;
  selected: boolean;
  selectedVideoHash: string | null;
  selectedCandidate: YoutubeSearchLogEvent["rejectedCandidates"][number] | null;
  selectionReason: string;
}

export interface CacheLayerTrace {
  layer: "redis" | "database" | "redis_warm";
  status: "success" | "failure" | "empty" | "invalid" | "expired" | "skipped";
  failureReason: string | null;
  errorName?: string | null;
  errorCode?: string | number | null;
  httpStatus?: number | null;
}

export interface YoutubeVideoCacheTrace {
  operation: "lookup" | "save" | "invalidate";
  hit?: boolean;
  source?: "redis" | "database" | null;
  missReason?: "not_found" | "expired" | "invalid_payload" | "invalid_track_id" | "unverified_entry" | "duration_mismatch" | null;
  cachePolicyVersion?: number;
  layers: CacheLayerTrace[];
}

export type YoutubeVideoCacheObserver = (trace: YoutubeVideoCacheTrace) => void | Promise<void>;

export interface MediaDownloadTrace {
  httpStatus: number | null;
  contentType: string | null;
  declaredBytes: number | null;
  receivedBytes: number;
  failureReason: string | null;
  errorType?: SafeErrorFields["errorType"] | null;
  deliveryMode?: "progressive" | "adaptive_mux";
  estimatedBytes?: number | null;
  videoItag?: number | null;
  audioItag?: number | null;
  usesSabr?: boolean;
  cause?: unknown;
}

export interface Mp4Inspection {
  /** The existing acceptance rule: at least 12 bytes and `ftyp` at offset 4. */
  valid: boolean;
  /** Diagnostic-only box walk; does not alter the existing acceptance rule. */
  structureValid: boolean;
  structureResult:
    | "mp4_structure_complete"
    | "truncated_or_malformed_boxes"
    | "missing_movie_box"
    | "missing_media_data_box"
    | "buffer_too_short"
    | "html_payload"
    | "json_payload"
    | "webm_container"
    | "mpeg_ts_container"
    | "missing_ftyp_signature";
  majorBrand: string | null;
  declaredFtypBytes: number | null;
  topLevelBoxes: string[];
  hasMoov: boolean;
  hasMdat: boolean;
  hasMoof: boolean;
  truncated: boolean;
}

export interface MusicVideoMediaVerificationTrace {
  valid: boolean;
  failureReason: string | null;
  youtubeDurationSec: number | null;
  expectedDurationSec: number | null;
  actualDurationSec: number | null;
  packetStreamVerified: boolean;
  videoDurationSec: number | null;
  audioDurationSec: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  probeSource: "ffprobe" | "ffmpeg-demux" | "ffmpeg-header" | null;
  probeFailure?: "unavailable" | "timeout" | "process_exit" | "packet_read" | "invalid_output" | "io" | "unknown" | null;
  probeFailureDetail?: import("../ffmpeg").FfprobeUnavailableDetail | null;
}

export type SpotifyMusicVideoDiagnosticSink = (
  jsonLine: string,
  level: "info" | "warn"
) => void | Promise<void>;

export interface SpotifyMusicVideoLogEvent {
  event: SpotifyMusicVideoEventName;
  correlationId: string;
  trackHash: string;
  stage: SpotifyMusicVideoStage;
  status: DiagnosticStatus;
  timestamp: string;
  elapsedMs: number;
  failureReason: string | null;
  [key: string]: unknown;
}

const SAFE_REASON_RE = /^[a-z][a-z0-9_.-]{0,95}$/;
const SAFE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;
const SAFE_ATTEMPT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_JSON_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_$-]{0,39}$/;
const MAX_JSON_SHAPE_KEYS = 32;
const SAFE_JSON_TYPES = new Set<SafeJsonValueType>([
  "null", "string", "number", "boolean", "array", "object", "undefined", "unavailable",
]);
const VALID_HTTP400_INSPECTIONS = new Set<CobaltHttp400Inspection>([
  "json_code_found", "json_without_safe_code", "json_parse_failed", "non_json_response", "inspection_failed",
]);
const VALID_PROVIDERS = new Set<string>(SPOTIFY_MUSIC_VIDEO_PROVIDERS);
/** Only the sources that actually prove how far the media was read are logged. */
const PROBE_SOURCES = ["ffprobe", "ffmpeg-demux", "ffmpeg-header"];

function nowMs(): number {
  return Date.now();
}

export function diagnosticElapsedMs(startedAt: number): number {
  const value = Math.round(nowMs() - startedAt);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function hashDiagnosticId(value: string | null | undefined): string | null {
  if (!value || typeof value !== "string") return null;
  return createHash("sha256").update(value).digest("hex");
}

export function safeHttpStatus(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : null;
}

export function safeByteCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function safeDurationSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 86_400
    ? Number(value.toFixed(3))
    : null;
}

export function safeContentTypeValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const essence = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return essence.length <= 80 && SAFE_MIME_RE.test(essence) ? essence : null;
}

export function responseContentType(response: Response): string | null {
  try {
    return safeContentTypeValue(response.headers.get("content-type"));
  } catch {
    return null;
  }
}

function safeReason(value: unknown, fallback: string | null = null): string | null {
  return typeof value === "string" && SAFE_REASON_RE.test(value) ? value : fallback;
}

function safeErrorName(value: unknown): string | null {
  return typeof value === "string" && SAFE_NAME_RE.test(value) ? value : null;
}

function containsConfiguredSecret(value: string): boolean {
  return configuredSecretValues().some((secret) => value.includes(secret));
}

function hasCredentialShape(value: string): boolean {
  return /^(?:sk-|xox[baprs]-|gh[pousr]_|github_pat_|AIza|ya29\.)/i.test(value) ||
    /^\d{5,12}:[A-Za-z0-9_-]{20,}$/.test(value) ||
    /^[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}$/.test(value) ||
    /^[A-Za-z0-9]{24,}$/.test(value) || /^[A-Za-z0-9_-]{32,}$/.test(value);
}

function safeErrorCode(value: unknown): string | number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value !== "string" || !SAFE_CODE_RE.test(value)) return null;
  if (containsConfiguredSecret(value) || hasCredentialShape(value)) return null;
  return value;
}

function safeSyscall(value: unknown): string | null {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(value)) return null;
  return containsConfiguredSecret(value) ? null : value;
}

/** Machine-readable YouTube status only; free-form player messages are rejected. */
export function sanitizePlayabilityStatus(value: unknown): string | null {
  if (typeof value !== "string" || containsConfiguredSecret(value)) return null;
  const normalized = value.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,47}$/.test(normalized) || hasCredentialShape(normalized)) return null;
  return normalized;
}

/** Read only a machine-safe error.code/code field from an already-parsed JSON value. */
export function extractSafeProviderErrorCode(payload: unknown): string | number | null {
  const nestedError = objectField(payload, "error");
  return safeErrorCode(objectField(nestedError, "code")) ??
    safeErrorCode(objectField(payload, "code")) ??
    (typeof nestedError === "string" ? safeErrorCode(nestedError) : null);
}

function safeJsonKeyName(value: unknown): string | null {
  if (typeof value !== "string" || !SAFE_JSON_KEY_RE.test(value)) return null;
  if (containsConfiguredSecret(value) || hasCredentialShape(value)) return null;
  if (/(?:token|secret|password|passwd|api[-_]?key|private[-_]?key|cookie|authorization|credential|signature|session[-_]?id)/i.test(value)) {
    return null;
  }
  // Long opaque keys are commonly credentials echoed back by broken upstreams;
  // redact the key name as well as its value (including _/- separated tokens).
  if (/^[A-Za-z0-9_$-]{24,}$/.test(value)) return null;
  return value;
}

function jsonValueType(value: unknown): SafeJsonValueType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean" || type === "object" || type === "undefined") {
    return type;
  }
  return "unavailable";
}

/** Top-level JSON key names and types only; nested/scalar values are never copied. */
export function inspectSafeJsonResponseShape(payload: unknown): SafeJsonResponseShape {
  const rootType = jsonValueType(payload);
  if (rootType !== "object") {
    return { rootType, keyCount: 0, keys: [], redactedKeyCount: 0, truncated: false };
  }
  try {
    const rawKeys = Object.keys(payload as Record<string, unknown>);
    const inspected = rawKeys.slice(0, MAX_JSON_SHAPE_KEYS);
    const keys: SafeJsonResponseShape["keys"] = [];
    let redactedKeyCount = 0;
    for (const rawKey of inspected) {
      const key = safeJsonKeyName(rawKey);
      if (!key) {
        redactedKeyCount++;
        continue;
      }
      let type: SafeJsonValueType = "unavailable";
      try { type = jsonValueType((payload as Record<string, unknown>)[rawKey]); } catch { /* keep unavailable */ }
      keys.push({ key, type });
    }
    return {
      rootType,
      keyCount: rawKeys.length,
      keys,
      redactedKeyCount,
      truncated: rawKeys.length > inspected.length,
    };
  } catch {
    return { rootType: "unavailable", keyCount: 0, keys: [], redactedKeyCount: 0, truncated: false };
  }
}

function sanitizeJsonResponseShape(shape: SafeJsonResponseShape): SafeJsonResponseShape {
  const rawKeys = Array.isArray(shape.keys) ? shape.keys.slice(0, MAX_JSON_SHAPE_KEYS) : [];
  const keys: SafeJsonResponseShape["keys"] = [];
  let redactedKeyCount = safeByteCount(shape.redactedKeyCount) ?? 0;
  for (const entry of rawKeys) {
    const key = safeJsonKeyName(entry?.key);
    if (!key) {
      redactedKeyCount++;
      continue;
    }
    keys.push({
      key,
      type: SAFE_JSON_TYPES.has(entry?.type) ? entry.type : "unavailable",
    });
  }
  return {
    rootType: SAFE_JSON_TYPES.has(shape.rootType) ? shape.rootType : "unavailable",
    keyCount: safeByteCount(shape.keyCount) ?? rawKeys.length,
    keys,
    redactedKeyCount,
    truncated: Boolean(shape.truncated) || (Array.isArray(shape.keys) && shape.keys.length > MAX_JSON_SHAPE_KEYS),
  };
}

function sanitizeCobaltConfiguration(configuration: CobaltConfigurationTrace): CobaltConfigurationTrace {
  return {
    apiUrlConfigured: Boolean(configuration.apiUrlConfigured),
    apiUrlsConfigured: Boolean(configuration.apiUrlsConfigured),
    apiKeyConfigured: Boolean(configuration.apiKeyConfigured),
    customEndpointConfigured: Boolean(configuration.customEndpointConfigured),
  };
}

function objectField(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function telegramErrorCodeOf(error: unknown): number | null {
  const code = objectField(error, "error_code");
  return typeof code === "number" && Number.isInteger(code) && code >= 100 && code <= 599
    ? code
    : null;
}

/** Extract only allowlisted scalar error metadata; never inspect/log message or stack. */
export function extractSafeError(
  error: unknown,
  fallbackReason = "unexpected_error"
): SafeErrorFields {
  const nestedError = objectField(error, "error");
  const cause = objectField(error, "cause") ?? objectField(nestedError, "cause");
  const errorName =
    safeErrorName(objectField(error, "name")) ??
    safeErrorName(objectField(nestedError, "name"));
  const causeName = safeErrorName(objectField(cause, "name"));
  const errorCode =
    safeErrorCode(objectField(error, "code")) ??
    safeErrorCode(objectField(error, "errno")) ??
    safeErrorCode(objectField(cause, "code")) ??
    safeErrorCode(objectField(nestedError, "code")) ??
    safeErrorCode(objectField(error, "error_code"));
  const syscall =
    safeSyscall(objectField(error, "syscall")) ??
    safeSyscall(objectField(cause, "syscall")) ??
    safeSyscall(objectField(nestedError, "syscall"));
  const httpStatus =
    safeHttpStatus(objectField(error, "httpStatus")) ??
    safeHttpStatus(objectField(error, "statusCode")) ??
    safeHttpStatus(objectField(error, "status")) ??
    safeHttpStatus(objectField(nestedError, "httpStatus")) ??
    safeHttpStatus(objectField(nestedError, "status"));
  const telegramErrorCode = telegramErrorCodeOf(error);
  const codeText = typeof errorCode === "string" ? errorCode.toUpperCase() : "";

  let failureReason = safeReason(fallbackReason, "unexpected_error")!;
  let errorType: SafeErrorFields["errorType"] = "unknown";

  if (telegramErrorCode !== null || errorName === "GrammyError") {
    errorType = "telegram_api";
    failureReason = telegramFailureReason(telegramErrorCode);
  } else if (
    errorName === "TimeoutError" ||
    causeName === "TimeoutError" ||
    codeText === "ETIMEDOUT" ||
    codeText.includes("TIMEOUT")
  ) {
    errorType = "timeout";
    failureReason = "timeout";
  } else if (errorName === "AbortError" || causeName === "AbortError") {
    errorType = "aborted";
    failureReason = "aborted";
  } else if (errorName === "SyntaxError") {
    errorType = "parse";
    failureReason = fallbackReason.includes("json") ? "json_parse_error" : "parse_error";
  } else if (errorName === "UserError") {
    errorType = "size_limit";
    failureReason = "file_too_large";
  } else if (httpStatus !== null || fallbackReason === "http_error") {
    errorType = "http";
    failureReason = "http_error";
  } else if (
    errorName === "TypeError" ||
    errorName === "HttpError" ||
    errorName === "FetchError" ||
    codeText.length > 0 ||
    fallbackReason === "network_error"
  ) {
    errorType = "network";
    failureReason = "network_error";
  } else if (fallbackReason !== "unexpected_error") {
    errorType = fallbackReason.includes("url") || fallbackReason.includes("invalid")
      ? "validation"
      : "provider";
  }

  return { failureReason, errorName, errorCode, syscall, httpStatus, telegramErrorCode, errorType };
}

export function classifyFetchError(error: unknown, signal?: AbortSignal): SafeErrorFields {
  const fields = extractSafeError(error, "network_error");
  const signalReason = signal?.aborted ? objectField(signal.reason, "name") : undefined;
  if (fields.errorName === "TimeoutError" || signalReason === "TimeoutError") {
    return { ...fields, errorType: "timeout", failureReason: "timeout" };
  }
  if (signal?.aborted || fields.errorName === "AbortError") {
    return { ...fields, errorType: "aborted", failureReason: "aborted" };
  }
  return fields;
}

export function telegramFailureReason(code: number | null): string {
  switch (code) {
    case 400: return "telegram_bad_request";
    case 401: return "telegram_unauthorized";
    case 403: return "telegram_forbidden";
    case 404: return "telegram_not_found";
    case 409: return "telegram_conflict";
    case 413: return "telegram_payload_too_large";
    case 429: return "telegram_rate_limited";
    default:
      return code !== null && code >= 500 ? "telegram_server_error" : "telegram_api_error";
  }
}

/** Allow only a human-safe search phrase, never URLs, credentials or long opaque IDs. */
function configuredSecretValues(): string[] {
  const values: string[] = [];
  for (const [key, raw] of Object.entries(process.env)) {
    if (!/(?:TOKEN|SECRET|PASSWORD|API[-_]?KEY|PRIVATE[-_]?KEY|COOKIE|AUTHORIZATION)/i.test(key)) continue;
    if (typeof raw === "string" && raw.trim().length >= 8 && raw.trim().length <= 512) values.push(raw.trim());
  }
  return values.sort((a, b) => b.length - a.length);
}

export function sanitizeMusicVideoSearchQuery(raw: string, opaqueValues: string[] = []): string {
  let value = String(raw ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ");
  for (const opaque of [...opaqueValues, ...configuredSecretValues()]) {
    if (opaque && opaque.length >= 6) value = value.split(opaque).join("[redacted]");
  }
  return value
    .replace(/(?:https?:\/\/|www\.)\S+/gi, "[url]")
    .replace(/\b(?:bearer\s+[A-Za-z0-9._~+/-]+|(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token|secret|password|authorization|signature|sig)\s*[:=]\s*[^\s,;&]+)/gi, "[redacted]")
    .replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function notifyDiagnostic<T>(
  observer: ((trace: T) => void | Promise<void>) | undefined,
  trace: T
): void {
  if (!observer) return;
  try {
    const pending = observer(trace);
    if (pending && typeof pending.then === "function") void Promise.resolve(pending).catch(() => {});
  } catch {
    // Observability hooks must never change provider/cache/search behavior.
  }
}

export function sanitizeDiagnosticAttempt(attempt: DiagnosticAttempt): Record<string, unknown> {
  return {
    attempt: SAFE_ATTEMPT_RE.test(attempt.attempt) ? attempt.attempt : "unknown",
    status: attempt.status,
    ...(attempt.elapsedMs !== undefined
      ? { elapsedMs: Number.isFinite(attempt.elapsedMs) ? Math.max(0, Math.round(attempt.elapsedMs)) : 0 }
      : {}),
    httpStatus: safeHttpStatus(attempt.httpStatus),
    contentType: safeContentTypeValue(attempt.contentType),
    failureReason: safeReason(attempt.failureReason),
    errorName: safeErrorName(attempt.errorName),
    errorCode: safeErrorCode(attempt.errorCode),
    providerErrorCode: safeErrorCode(attempt.providerErrorCode),
    optional: Boolean(attempt.optional),
    ...(attempt.syscall !== undefined ? { syscall: safeSyscall(attempt.syscall) } : {}),
    ...(attempt.responsePhase !== undefined && (attempt.responsePhase === "before_response" || attempt.responsePhase === "after_response")
      ? { responsePhase: attempt.responsePhase }
      : {}),
    ...(attempt.relayPhase === "metadata" ? { relayPhase: "metadata" } : {}),
    ...(attempt.relayRound !== undefined ? { relayRound: safeByteCount(attempt.relayRound) } : {}),
    ...(attempt.budgetMsAtStart !== undefined ? { budgetMsAtStart: safeByteCount(attempt.budgetMsAtStart) } : {}),
    ...(["cloudflare", "other", "unavailable"].includes(attempt.relayServer ?? "") ? { relayServer: attempt.relayServer } : {}),
    ...(["cloudflare_managed", "not_indicated"].includes(attempt.relayChallenge ?? "") ? { relayChallenge: attempt.relayChallenge } : {}),
    ...(attempt.playabilityStatus !== undefined
      ? { playabilityStatus: sanitizePlayabilityStatus(attempt.playabilityStatus) }
      : {}),
    ...(attempt.playabilityReasonCode !== undefined
      ? { playabilityReasonCode: safeErrorCode(attempt.playabilityReasonCode) }
      : {}),
    ...(attempt.playabilityReasonPresent !== undefined
      ? { playabilityReasonPresent: Boolean(attempt.playabilityReasonPresent) }
      : {}),
    ...(attempt.streamingDataPresent !== undefined
      ? { streamingDataPresent: Boolean(attempt.streamingDataPresent) }
      : {}),
    ...(attempt.formatsCount !== undefined ? { formatsCount: safeByteCount(attempt.formatsCount) } : {}),
    ...(attempt.adaptiveFormatsCount !== undefined
      ? { adaptiveFormatsCount: safeByteCount(attempt.adaptiveFormatsCount) }
      : {}),
    ...(attempt.responseShape !== undefined
      ? { responseShape: sanitizeJsonResponseShape(attempt.responseShape) }
      : {}),
    ...(attempt.http400Inspection !== undefined && VALID_HTTP400_INSPECTIONS.has(attempt.http400Inspection)
      ? { http400Inspection: attempt.http400Inspection }
      : {}),
    ...(attempt.endpointSource !== undefined && (attempt.endpointSource === "configured" || attempt.endpointSource === "default")
      ? { endpointSource: attempt.endpointSource }
      : {}),
    ...(attempt.youtubeTransport === "direct" || attempt.youtubeTransport === "proxy"
      ? { youtubeTransport: attempt.youtubeTransport }
      : {}),
    ...(attempt.youtubeAuth === "anonymous" || attempt.youtubeAuth === "cookie"
      ? { youtubeAuth: attempt.youtubeAuth }
      : {}),
  };
}

function directDeliveryDetails(trace?: MediaDownloadTrace): Record<string, unknown> {
  return {
    ...(trace?.deliveryMode === "progressive" || trace?.deliveryMode === "adaptive_mux"
      ? { deliveryMode: trace.deliveryMode }
      : {}),
    ...(trace?.estimatedBytes !== undefined ? { estimatedBytes: safeByteCount(trace.estimatedBytes) } : {}),
    ...(trace?.videoItag !== undefined ? { videoItag: safeByteCount(trace.videoItag) } : {}),
    ...(trace?.audioItag !== undefined ? { audioItag: safeByteCount(trace.audioItag) } : {}),
    ...(trace?.usesSabr !== undefined ? { usesSabr: Boolean(trace.usesSabr) } : {}),
  };
}

/** Preserve the existing MP4 gate while adding a non-authoritative ISO-BMFF box inspection. */
export function inspectMp4VideoBuffer(buffer: Buffer): Mp4Inspection {
  const base: Mp4Inspection = {
    valid: false,
    structureValid: false,
    structureResult: "missing_ftyp_signature",
    majorBrand: null,
    declaredFtypBytes: null,
    topLevelBoxes: [],
    hasMoov: false,
    hasMdat: false,
    hasMoof: false,
    truncated: false,
  };

  if (buffer.length < 12) return { ...base, structureResult: "buffer_too_short" };
  const head = buffer.subarray(0, Math.min(buffer.length, 256)).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<!doctype") || head.startsWith("<html")) {
    return { ...base, structureResult: "html_payload" };
  }
  if (head.startsWith("{") || head.startsWith("[")) {
    return { ...base, structureResult: "json_payload" };
  }
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return { ...base, structureResult: "webm_container" };
  }
  if (buffer[0] === 0x47 && (buffer.length < 189 || buffer[188] === 0x47)) {
    return { ...base, structureResult: "mpeg_ts_container" };
  }
  if (buffer.toString("ascii", 4, 8) !== "ftyp") return base;

  const declared = buffer.readUInt32BE(0);
  const rawBrand = buffer.toString("ascii", 8, 12).trim();
  const boxes: string[] = [];
  let offset = 0;
  let truncated = false;
  let malformed = declared !== 1 && declared !== 0 && declared < 8;
  let hasMoov = false;
  let hasMdat = false;
  let hasMoof = false;

  while (offset < buffer.length && boxes.length < 64) {
    if (buffer.length - offset < 8) {
      truncated = true;
      break;
    }
    const smallSize = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    if (!/^[A-Za-z0-9]{4}$/.test(type)) {
      malformed = true;
      break;
    }
    let headerSize = 8;
    let boxSize: number = smallSize;
    if (smallSize === 1) {
      if (buffer.length - offset < 16) {
        truncated = true;
        break;
      }
      const large = buffer.readBigUInt64BE(offset + 8);
      if (large > BigInt(Number.MAX_SAFE_INTEGER)) {
        malformed = true;
        break;
      }
      boxSize = Number(large);
      headerSize = 16;
    } else if (smallSize === 0) {
      boxSize = buffer.length - offset;
    }
    if (boxSize < headerSize) {
      malformed = true;
      break;
    }
    boxes.push(type.toLowerCase());
    if (type === "moov") hasMoov = true;
    if (type === "mdat") hasMdat = true;
    if (type === "moof") hasMoof = true;
    if (boxSize > buffer.length - offset) {
      truncated = true;
      break;
    }
    offset += boxSize;
    if (smallSize === 0) break;
  }

  let structureResult: Mp4Inspection["structureResult"] = "mp4_structure_complete";
  if (truncated || malformed) structureResult = "truncated_or_malformed_boxes";
  else if (!hasMoov) structureResult = "missing_movie_box";
  else if (!hasMdat && !hasMoof) structureResult = "missing_media_data_box";

  return {
    valid: true,
    structureValid: structureResult === "mp4_structure_complete",
    structureResult,
    majorBrand: /^[A-Za-z0-9_-]{1,8}$/.test(rawBrand) ? rawBrand : null,
    declaredFtypBytes: safeByteCount(declared),
    topLevelBoxes: boxes,
    hasMoov,
    hasMdat,
    hasMoof,
    truncated,
  };
}

function defaultSink(line: string, level: "info" | "warn"): void {
  if (level === "warn") console.warn(line);
  else console.info(line);
}

function firstFailedAttempt(attempts: DiagnosticAttempt[]): DiagnosticAttempt | undefined {
  return [...attempts].reverse().find((attempt) => attempt.status === "failure");
}

function summarizeAttempts(attempts: DiagnosticAttempt[]): {
  status: "success" | "failure" | "empty";
  failureReason: string | null;
  error: SafeErrorFields | null;
} {
  const meaningful = attempts.filter((attempt) => !attempt.optional);
  const failed = firstFailedAttempt(meaningful);
  if (failed) {
    return {
      status: "failure",
      failureReason: safeReason(failed.failureReason, "provider_request_failed"),
      error: {
        failureReason: safeReason(failed.failureReason, "provider_request_failed")!,
        errorName: safeErrorName(failed.errorName),
        errorCode: safeErrorCode(failed.errorCode),
        syscall: safeSyscall(failed.syscall),
        httpStatus: safeHttpStatus(failed.httpStatus),
        telegramErrorCode: null,
        // A 2xx status only proves that headers arrived; classify body/JSON
        // failures by the actual error and use responsePhase for HTTP timing.
        errorType: failed.failureReason === "http_error"
          ? "http"
          : failed.failureReason === "network_error"
            ? "network"
            : failed.failureReason === "timeout"
              ? "timeout"
              : failed.failureReason === "aborted"
                ? "aborted"
                : failed.failureReason === "json_parse_error"
                  ? "parse"
                  : failed.httpStatus && failed.httpStatus >= 400
                    ? "http"
                    : "provider",
      },
    };
  }
  const last = meaningful[meaningful.length - 1];
  return {
    status: "empty",
    failureReason: safeReason(last?.failureReason, "empty_response"),
    error: null,
  };
}

export function summarizeVideoProviderTrace(
  result: string | null,
  trace: VideoProviderTrace | undefined,
  thrown?: unknown
): {
  status: "success" | "failure" | "empty";
  urlStatus: "valid" | "invalid" | "missing";
  failureReason: string | null;
  error: SafeErrorFields | null;
  attempts: Record<string, unknown>[];
  providerErrorCode: string | number | null;
  syscall: string | null;
  responsePhase: DiagnosticResponsePhase | null;
  failedAttemptElapsedMs: number | null;
} {
  const rawAttempts = trace?.attempts ?? [];
  const attempts = rawAttempts.map(sanitizeDiagnosticAttempt);
  const emptyExtra = {
    providerErrorCode: null,
    syscall: null,
    responsePhase: null,
    failedAttemptElapsedMs: null,
  } as const;
  if (thrown !== undefined) {
    const error = extractSafeError(thrown, "provider_resolution_failed");
    return {
      status: "failure",
      urlStatus: "missing",
      failureReason: error.failureReason,
      error,
      attempts,
      ...emptyExtra,
      syscall: error.syscall,
    };
  }
  if (result) {
    return { status: "success", urlStatus: "valid", failureReason: null, error: null, attempts, ...emptyExtra };
  }

  const meaningful = rawAttempts.filter((attempt) => !attempt.optional);
  const failed = firstFailedAttempt(meaningful);
  const diagnosticAttempt = failed ?? meaningful[meaningful.length - 1];
  const responsePhase = diagnosticAttempt?.responsePhase === "before_response" || diagnosticAttempt?.responsePhase === "after_response"
    ? diagnosticAttempt.responsePhase
    : null;
  const extra = {
    providerErrorCode: safeErrorCode(diagnosticAttempt?.providerErrorCode),
    syscall: safeSyscall(diagnosticAttempt?.syscall),
    responsePhase,
    failedAttemptElapsedMs: failed && Number.isFinite(failed.elapsedMs)
      ? Math.max(0, Math.round(failed.elapsedMs!))
      : null,
  };
  if (trace?.sawInvalidOutputUrl) {
    return {
      status: "failure",
      urlStatus: "invalid",
      failureReason: "invalid_output_url",
      error: null,
      attempts,
      ...extra,
    };
  }
  const summary = summarizeAttempts(rawAttempts);
  return { ...summary, urlStatus: "missing", attempts, ...extra };
}

interface ProviderRecord {
  provider: SpotifyMusicVideoProvider;
  status: "success" | "failure" | "empty";
  failureReason: string | null;
}

interface CacheSummaryState {
  lookup: "not_attempted" | "hit" | "miss" | "invalid" | "failed";
  read: "not_attempted" | "success" | "degraded" | "failed";
  fileId: "not_checked" | "valid" | "stale";
  invalidation: "not_needed" | "success" | "partial_failure" | "failure";
  save: "not_attempted" | "success" | "partial_failure" | "failure" | "skipped";
}

export class SpotifyMusicVideoDiagnostics {
  readonly correlationId: string;
  readonly trackHash: string;
  readonly startedAt: number;
  private readonly rawTrackId: string;
  private readonly sink: SpotifyMusicVideoDiagnosticSink;
  private summaryEmitted = false;
  private currentStage: Exclude<SpotifyMusicVideoStage, "summary"> = "spotify_metadata";
  private readonly providers = new Map<SpotifyMusicVideoProvider, ProviderRecord>();
  private providerCandidateCount = 0;
  private readonly downloads: Array<{ ok: boolean; reason: string | null }> = [];
  private readonly validations: Array<{ valid: boolean; reason: string | null; probeFailure: MusicVideoMediaVerificationTrace["probeFailure"] }> = [];
  private winningProvider: SpotifyMusicVideoProvider | null = null;
  private telegramAttempts = 0;
  private telegramStatus: "not_attempted" | "success" | "failure" = "not_attempted";
  private cachedFileIdRejected = false;
  private lastFailureReason: string | null = null;
  private readonly cacheState: CacheSummaryState = {
    lookup: "not_attempted",
    read: "not_attempted",
    fileId: "not_checked",
    invalidation: "not_needed",
    save: "not_attempted",
  };

  constructor(options: {
    trackId: string;
    sink?: SpotifyMusicVideoDiagnosticSink;
    correlationId?: string;
    startedAt?: number;
  }) {
    this.rawTrackId = options.trackId;
    this.trackHash = hashDiagnosticId(options.trackId)!;
    this.correlationId = options.correlationId ?? randomUUID();
    this.startedAt = options.startedAt ?? nowMs();
    this.sink = options.sink ?? defaultSink;
  }

  private guard(work: () => void): void {
    try {
      work();
    } catch {
      // Diagnostic computation itself is also isolated from delivery.
    }
  }

  private emit(
    event: SpotifyMusicVideoEventName,
    stage: SpotifyMusicVideoStage,
    status: DiagnosticStatus,
    elapsedMs: number,
    failureReason: string | null,
    details: Record<string, unknown> = {}
  ): void {
    try {
      const payload: SpotifyMusicVideoLogEvent = {
        event,
        correlationId: this.correlationId,
        trackHash: this.trackHash,
        stage,
        status,
        timestamp: new Date(nowMs()).toISOString(),
        elapsedMs: Math.max(0, Math.round(elapsedMs)),
        failureReason: safeReason(failureReason),
        ...details,
      };
      const line = JSON.stringify(payload);
      const pending = this.sink(line, status === "failure" || status === "invalid" || status === "partial_failure" ? "warn" : "info");
      if (pending && typeof pending.then === "function") void Promise.resolve(pending).catch(() => {});
    } catch {
      // JSON serialization and log sinks are strictly fail-open.
    }
  }

  enterStage(stage: Exclude<SpotifyMusicVideoStage, "summary">): void {
    this.guard(() => {
      this.currentStage = stage;
    });
  }

  recordSpotifyMetadata(input: {
    startedAt: number;
    track: { title?: string; artist?: string } | null;
    trace?: SpotifyMetadataTrace;
    thrown?: unknown;
  }): void {
    this.guard(() => {
      const attempts = (input.trace?.attempts ?? []).map(sanitizeDiagnosticAttempt);
      let status: DiagnosticStatus = input.track?.title && input.track?.artist ? "success" : "failure";
      let reason: string | null = null;
      let errorFields: Partial<SafeErrorFields> = {};

      if (status === "success" && input.track) {
        // A syntactically valid response with no usable track is an empty lookup.
        status = "success";
      } else if (input.thrown !== undefined) {
        const safe = extractSafeError(input.thrown, "spotify_metadata_failed");
        reason = safe.failureReason;
        errorFields = safe;
      } else if (input.track && !input.track.title) {
        status = "empty";
        reason = "missing_track_title";
      } else if (input.track && !input.track.artist) {
        status = "empty";
        reason = "missing_track_artist";
      } else {
        const summary = summarizeAttempts(input.trace?.attempts ?? []);
        const requestAttempts = (input.trace?.attempts ?? []).filter((a) => !a.optional && a.attempt !== "identity");
        const failed = firstFailedAttempt(requestAttempts);
        const allHttp = failed && requestAttempts.every((a) => a.status === "failure" && a.failureReason === "http_error");
        const allTimeout = failed && requestAttempts.every((a) => a.status === "failure" && a.failureReason === "timeout");
        reason = allHttp
          ? "metadata_http_error"
          : allTimeout
            ? "metadata_timeout"
            : summary.status === "empty"
              ? "metadata_missing_title"
              : summary.failureReason ?? "metadata_unavailable";
        if (failed) {
          errorFields = {
            errorName: safeErrorName(failed.errorName),
            errorCode: safeErrorCode(failed.errorCode),
            httpStatus: safeHttpStatus(failed.httpStatus),
          };
        }
        if (summary.status === "empty") status = "empty";
      }

      if (status !== "success") this.lastFailureReason = reason;
      this.emit("spotify_music_video_metadata", "spotify_metadata", status, diagnosticElapsedMs(input.startedAt), reason, {
        hasTitle: Boolean(input.track?.title),
        hasArtist: Boolean(input.track?.artist),
        hasDuration: Boolean((input.track as { durationSec?: number } | null)?.durationSec),
        attempts,
        errorName: errorFields.errorName ?? null,
        errorCode: errorFields.errorCode ?? null,
        httpStatus: errorFields.httpStatus ?? null,
      });
    });
  }

  recordYoutubeSearch(input: {
    startedAt: number;
    query: string;
    track: { youtubeId?: string } | null;
    trace?: YoutubeSearchTrace;
    thrown?: unknown;
  }): void {
    this.guard(() => {
      const trace = input.trace;
      const selectedId = input.track?.youtubeId ?? null;
      const validSelectedId = Boolean(selectedId && /^[A-Za-z0-9_-]{11}$/.test(selectedId));
      const rawCandidates = (trace?.candidates ?? []).map((candidate) =>
        selectedId && !validSelectedId && candidate.disposition === "selected"
          ? { ...candidate, disposition: "rejected" as const, rejectionReason: "invalid_selected_youtube_id" }
          : candidate
      );
      const rejectedCandidates = rawCandidates
        .filter((candidate) => candidate.disposition !== "selected")
        .map((candidate) => ({
          index: Math.max(0, Math.floor(candidate.index)),
          candidateHash: hashDiagnosticId(candidate.youtubeId),
          candidateTitle: candidate.candidateTitle
            ? sanitizeMusicVideoSearchQuery(candidate.candidateTitle, [this.rawTrackId, selectedId ?? ""])
            : null,
          querySource: typeof candidate.querySource === "string" && /^[a-z0-9_]{1,40}$/i.test(candidate.querySource)
            ? candidate.querySource
            : null,
          reason: safeReason(candidate.rejectionReason, "not_selected")!,
          disposition: candidate.disposition === "rejected" ? "rejected" as const : "not_selected" as const,
          score: typeof candidate.score === "number" && Number.isFinite(candidate.score)
            ? Math.max(-10_000, Math.min(10_000, candidate.score))
            : null,
          titleMatchPercent: typeof candidate.titleMatchPercent === "number" && Number.isFinite(candidate.titleMatchPercent)
            ? Math.max(0, Math.min(100, Math.round(candidate.titleMatchPercent)))
            : null,
          primaryArtistMatch: typeof candidate.primaryArtistMatch === "boolean" ? candidate.primaryArtistMatch : null,
          featuredArtistMatch: typeof candidate.featuredArtistMatch === "boolean" ? candidate.featuredArtistMatch : null,
          channelMatch: typeof candidate.channelMatch === "boolean" ? candidate.channelMatch : null,
          channelVerified: typeof candidate.channelVerified === "boolean" ? candidate.channelVerified : null,
          durationResult: safeReason(candidate.durationResult),
        }));
      const selectedTrace = rawCandidates.find((candidate) => candidate.disposition === "selected");
      const selectedCandidate = validSelectedId && selectedTrace
        ? {
            index: Math.max(0, Math.floor(selectedTrace.index)),
            candidateHash: hashDiagnosticId(selectedTrace.youtubeId),
            candidateTitle: selectedTrace.candidateTitle
              ? sanitizeMusicVideoSearchQuery(selectedTrace.candidateTitle, [this.rawTrackId, selectedId ?? ""])
              : null,
            querySource: typeof selectedTrace.querySource === "string" && /^[a-z0-9_]{1,40}$/i.test(selectedTrace.querySource)
              ? selectedTrace.querySource
              : null,
            reason: "selected",
            disposition: "selected" as const,
            score: typeof selectedTrace.score === "number" && Number.isFinite(selectedTrace.score)
              ? Math.max(-10_000, Math.min(10_000, selectedTrace.score))
              : null,
            titleMatchPercent: typeof selectedTrace.titleMatchPercent === "number" && Number.isFinite(selectedTrace.titleMatchPercent)
              ? Math.max(0, Math.min(100, Math.round(selectedTrace.titleMatchPercent)))
              : null,
            primaryArtistMatch: typeof selectedTrace.primaryArtistMatch === "boolean" ? selectedTrace.primaryArtistMatch : null,
            featuredArtistMatch: typeof selectedTrace.featuredArtistMatch === "boolean" ? selectedTrace.featuredArtistMatch : null,
            channelMatch: typeof selectedTrace.channelMatch === "boolean" ? selectedTrace.channelMatch : null,
            channelVerified: typeof selectedTrace.channelVerified === "boolean" ? selectedTrace.channelVerified : null,
            durationResult: safeReason(selectedTrace.durationResult),
          }
        : null;
      const rejectedCount = rawCandidates.filter((candidate) => candidate.disposition === "rejected").length;
      const notSelectedCount = rawCandidates.filter((candidate) => candidate.disposition === "not_selected").length;
      const safeQuery = sanitizeMusicVideoSearchQuery(input.query, [this.rawTrackId, selectedId ?? ""]);
      let status: DiagnosticStatus = validSelectedId ? "success" : "failure";
      let reason: string | null = null;
      let selectionReason = validSelectedId ? "best_scoring_music_video" : "no_selection";
      let errorFields: SafeErrorFields | null = null;

      if (!validSelectedId && (input.thrown !== undefined || trace?.searchError !== undefined)) {
        errorFields = classifyFetchError(input.thrown ?? trace?.searchError);
        reason = errorFields.failureReason;
        selectionReason = "search_request_failed";
      } else if (selectedId && !validSelectedId) {
        reason = "invalid_selected_youtube_id";
        selectionReason = reason;
      } else if (!validSelectedId) {
        if ((trace?.resultCount ?? 0) === 0) {
          status = "empty";
          reason = safeReason(trace?.failureReason, "no_results");
          selectionReason = "no_results";
        } else {
          status = "empty";
          reason = safeReason(trace?.failureReason, "all_candidates_rejected");
          selectionReason = "all_candidates_rejected";
        }
      }

      if (!validSelectedId) this.lastFailureReason = reason;
      const event: YoutubeSearchLogEvent & SpotifyMusicVideoLogEvent = {
        event: "spotify_music_video_youtube_search",
        correlationId: this.correlationId,
        trackHash: this.trackHash,
        stage: "youtube_search",
        status,
        timestamp: new Date(nowMs()).toISOString(),
        elapsedMs: diagnosticElapsedMs(input.startedAt),
        failureReason: reason,
        query: safeQuery,
        queryHash: hashDiagnosticId(safeQuery)!,
        resultCount: Math.max(0, trace?.resultCount ?? 0),
        rejectedCount,
        notSelectedCount,
        rejectedCandidates,
        uniqueCandidateCount: Math.max(0, trace?.uniqueCandidateCount ?? trace?.candidates.length ?? 0),
        duplicateResultCount: Math.max(0, trace?.duplicateResultCount ?? 0),
        searches: (trace?.searches ?? []).slice(0, 3).map((search) => ({
          source: /^[a-z0-9_]{1,40}$/i.test(search.source) ? search.source : "unknown",
          queryHash: /^[a-f0-9]{64}$/i.test(search.queryHash) ? search.queryHash : hashDiagnosticId(search.queryHash)!,
          resultCount: Math.max(0, search.resultCount),
          elapsedMs: Math.max(0, Math.round(search.elapsedMs)),
          failureReason: safeReason(search.failureReason),
        })),
        selected: validSelectedId,
        selectedVideoHash: validSelectedId ? hashDiagnosticId(selectedId) : null,
        selectedCandidate,
        selectionReason,
        searchAttempts: Math.max(0, trace?.searchAttempts ?? 0),
        errorName: errorFields?.errorName ?? null,
        errorCode: errorFields?.errorCode ?? null,
        httpStatus: errorFields?.httpStatus ?? null,
      };
      this.emit("spotify_music_video_youtube_search", "youtube_search", status, event.elapsedMs, reason, {
        query: event.query,
        queryHash: event.queryHash,
        resultCount: event.resultCount,
        rejectedCount: event.rejectedCount,
        notSelectedCount: event.notSelectedCount,
        rejectedCandidates: event.rejectedCandidates,
        selected: event.selected,
        selectedVideoHash: event.selectedVideoHash,
        selectedCandidate: event.selectedCandidate,
        uniqueCandidateCount: event.uniqueCandidateCount,
        duplicateResultCount: event.duplicateResultCount,
        searches: event.searches,
        selectionReason: event.selectionReason,
        searchAttempts: event.searchAttempts,
        errorName: event.errorName,
        errorCode: event.errorCode,
        httpStatus: event.httpStatus,
      });
    });
  }

  recordProviderResolutions(records: Array<{
    provider: SpotifyMusicVideoProvider;
    result: string | null;
    elapsedMs: number;
    trace?: VideoProviderTrace;
    thrown?: unknown;
    selectedForDownload: boolean;
    candidateRank: number | null;
    duplicateUrl: boolean;
  }>): void {
    this.guard(() => {
      this.providerCandidateCount = records.filter((record) => record.selectedForDownload).length;
      for (const record of records) {
        if (!VALID_PROVIDERS.has(record.provider)) continue;
        const summary = summarizeVideoProviderTrace(record.result, record.trace, record.thrown);
        this.providers.set(record.provider, {
          provider: record.provider,
          status: summary.status,
          failureReason: summary.failureReason,
        });
        if (summary.status !== "success") this.lastFailureReason = summary.failureReason;
        this.emit("spotify_music_video_provider", "provider_resolution", summary.status, record.elapsedMs, summary.failureReason, {
          provider: record.provider,
          urlStatus: summary.urlStatus,
          urlValid: summary.urlStatus === "valid",
          selectedForDownload: Boolean(record.selectedForDownload && summary.urlStatus === "valid"),
          candidateRank: record.candidateRank,
          duplicateUrl: Boolean(record.duplicateUrl),
          attempts: summary.attempts,
          errorName: summary.error?.errorName ?? null,
          errorCode: summary.error?.errorCode ?? null,
          errorType: summary.error?.errorType ?? null,
          httpStatus: summary.error?.httpStatus ?? null,
          ...(summary.providerErrorCode !== null ? { providerErrorCode: summary.providerErrorCode } : {}),
          ...(summary.syscall !== null ? { syscall: summary.syscall } : {}),
          ...(summary.responsePhase !== null ? { responsePhase: summary.responsePhase } : {}),
          ...(summary.failedAttemptElapsedMs !== null ? { failedAttemptElapsedMs: summary.failedAttemptElapsedMs } : {}),
          ...(record.provider === "cobalt" && record.trace?.configuration
            ? { configuration: sanitizeCobaltConfiguration(record.trace.configuration) }
            : {}),
        });
      }
    });
  }

  /** Record a local YouTube stream/mux plan without pretending a direct URL exists. */
  recordDirectYoutubeResolution(input: {
    ready: boolean;
    deliveryMode: "progressive" | "adaptive_mux" | null;
    planCount: number;
    elapsedMs: number;
    trace?: VideoProviderTrace;
    thrown?: unknown;
  }): void {
    this.guard(() => {
      const provider: SpotifyMusicVideoProvider = "youtube-direct";
      const summary = summarizeVideoProviderTrace(input.ready ? "local-stream" : null, input.trace, input.thrown);
      this.providerCandidateCount = input.ready && summary.status === "success" ? 1 : 0;
      this.providers.set(provider, {
        provider,
        status: summary.status,
        failureReason: summary.failureReason,
      });
      if (summary.status !== "success") this.lastFailureReason = summary.failureReason;
      this.emit("spotify_music_video_provider", "provider_resolution", summary.status, input.elapsedMs, summary.failureReason, {
        provider,
        deliveryMode: input.deliveryMode,
        planCount: safeByteCount(input.planCount) ?? 0,
        // SABR formats deliberately have no media URL; ytdl-core streams them directly.
        urlStatus: "not_applicable",
        urlValid: null,
        selectedForDownload: this.providerCandidateCount === 1,
        candidateRank: this.providerCandidateCount === 1 ? 0 : null,
        duplicateUrl: false,
        attempts: summary.attempts,
        ...(input.trace?.relayDiscovery && ["registry", "registry_cache", "stale_cache", "default", "configured", "test_override"].includes(input.trace.relayDiscovery.source)
          ? { relayDiscovery: {
              source: input.trace.relayDiscovery.source,
              instanceCount: safeByteCount(input.trace.relayDiscovery.instanceCount),
              ...(["http_error", "timeout", "aborted", "network_error", "parse_error", "invalid_registry", "no_usable_instances", "unknown"].includes(input.trace.relayDiscovery.failure ?? "")
                ? { failure: input.trace.relayDiscovery.failure, httpStatus: safeHttpStatus(input.trace.relayDiscovery.httpStatus) } : {}),
            } }
          : {}),
        errorName: summary.error?.errorName ?? null,
        errorCode: summary.error?.errorCode ?? null,
        errorType: summary.error?.errorType ?? null,
        httpStatus: summary.error?.httpStatus ?? null,
        ...(summary.providerErrorCode !== null ? { providerErrorCode: summary.providerErrorCode } : {}),
        ...(summary.syscall !== null ? { syscall: summary.syscall } : {}),
        ...(summary.responsePhase !== null ? { responsePhase: summary.responsePhase } : {}),
      });
    });
  }

  recordVideoDownload(input: {
    provider: SpotifyMusicVideoProvider;
    attempt: number;
    startedAt: number;
    media?: { size: number; contentType: string; httpStatus?: number };
    trace?: MediaDownloadTrace;
    thrown?: unknown;
  }): void {
    this.guard(() => {
      const trace = input.trace;
      if (input.media) {
        this.downloads.push({ ok: true, reason: null });
        this.emit("spotify_music_video_download", "video_download", "success", diagnosticElapsedMs(input.startedAt), null, {
          provider: input.provider,
          attempt: input.attempt,
          httpStatus: safeHttpStatus(input.media.httpStatus ?? trace?.httpStatus),
          contentType: safeContentTypeValue(input.media.contentType) ?? trace?.contentType ?? null,
          fileSizeBytes: safeByteCount(input.media.size),
          receivedBytes: safeByteCount(trace?.receivedBytes ?? input.media.size),
          declaredBytes: trace?.declaredBytes ?? null,
          ...directDeliveryDetails(trace),
          errorName: null,
          errorCode: null,
          errorType: null,
        });
        return;
      }

      const explicitReason = safeReason(trace?.failureReason);
      const originalError = trace?.cause ?? input.thrown;
      const safe = originalError !== undefined
        ? classifyFetchError(originalError)
        : null;
      // Direct delivery already classifies stream aborts against its shared
      // deadline (Node emits AbortError even for AbortSignal.timeout). Preserve
      // that explicit type; legacy downloader traces still use transport inference.
      const transportOverridesReason = trace?.errorType === undefined
        && (safe?.errorType === "timeout" || safe?.errorType === "aborted");
      const finalReason = transportOverridesReason
        ? safe.failureReason
        : explicitReason ?? safe?.failureReason ?? "download_failed";
      const errorType = transportOverridesReason
        ? safe.errorType
        : trace?.errorType ?? (finalReason === "file_too_large"
          ? "size_limit"
          : finalReason === "http_error"
            ? "http"
            : finalReason === "unsafe_url" || finalReason === "non_media_payload"
              ? "validation"
              : safe?.errorType ?? (trace?.httpStatus && trace.httpStatus >= 400 ? "http" : "unknown"));
      this.downloads.push({ ok: false, reason: finalReason });
      this.lastFailureReason = finalReason;
      this.emit("spotify_music_video_download", "video_download", "failure", diagnosticElapsedMs(input.startedAt), finalReason, {
        provider: input.provider,
        attempt: input.attempt,
        httpStatus: trace?.httpStatus ?? safe?.httpStatus ?? null,
        contentType: trace?.contentType ?? null,
        fileSizeBytes: safeByteCount(trace?.receivedBytes) ?? 0,
        receivedBytes: safeByteCount(trace?.receivedBytes) ?? 0,
        declaredBytes: trace?.declaredBytes ?? null,
        ...directDeliveryDetails(trace),
        errorName: safe?.errorName ?? null,
        errorCode: safe?.errorCode ?? null,
        errorType,
      });
    });
  }

  recordMp4Validation(input: {
    provider: SpotifyMusicVideoProvider;
    attempt: number;
    startedAt: number;
    fileSizeBytes: number;
    inspection: Mp4Inspection;
    mediaVerification?: MusicVideoMediaVerificationTrace;
  }): void {
    this.guard(() => {
      const inspection = input.inspection;
      const media = input.mediaVerification;
      const valid = media
        ? inspection.valid && inspection.structureValid && media.valid
        : inspection.valid;
      const reason = !inspection.valid || (media && !inspection.structureValid)
        ? inspection.structureResult
        : safeReason(media?.failureReason);
      this.validations.push({ valid, reason, probeFailure: media?.probeFailure ?? null });
      if (valid) this.winningProvider = input.provider;
      else this.lastFailureReason = reason;
      this.emit("spotify_music_video_mp4_validation", "mp4_validation", valid ? "success" : "failure", diagnosticElapsedMs(input.startedAt), reason, {
        provider: input.provider,
        attempt: input.attempt,
        valid,
        structureValid: inspection.structureValid,
        structureResult: inspection.structureResult,
        majorBrand: inspection.majorBrand,
        declaredFtypBytes: inspection.declaredFtypBytes,
        topLevelBoxes: inspection.topLevelBoxes.slice(0, 64),
        hasMoov: inspection.hasMoov,
        hasMdat: inspection.hasMdat,
        hasMoof: inspection.hasMoof,
        truncated: inspection.truncated,
        fileSizeBytes: safeByteCount(input.fileSizeBytes),
        mediaVerified: media ? media.valid : null,
        youtubeDurationSec: safeDurationSeconds(media?.youtubeDurationSec),
        expectedDurationSec: safeDurationSeconds(media?.expectedDurationSec),
        actualDurationSec: safeDurationSeconds(media?.actualDurationSec),
        packetStreamVerified: media ? media.packetStreamVerified : null,
        videoDurationSec: safeDurationSeconds(media?.videoDurationSec),
        audioDurationSec: safeDurationSeconds(media?.audioDurationSec),
        videoCodec: safeErrorName(media?.videoCodec),
        audioCodec: safeErrorName(media?.audioCodec),
        probeSource: PROBE_SOURCES.includes(media?.probeSource ?? "")
          ? media!.probeSource : null,
        probeFailure: ["unavailable", "timeout", "process_exit", "packet_read", "invalid_output", "io", "unknown"].includes(media?.probeFailure ?? "")
          ? media!.probeFailure : null,
        probeFailureDetail: ["binary_not_found", "package_load_failed", "platform_manifest_missing", "platform_binary_missing", "copy_failed", "copy_no_space", "copy_permission_denied", "materialized_not_executable", "binary_not_executable", "spawn_not_found", "spawn_permission_denied", "binary_runtime_failed"].includes(media?.probeFailureDetail ?? "")
          ? media!.probeFailureDetail : null,
      });
    });
  }

  recordTelegramUpload(input: {
    source: "cache" | "buffer";
    startedAt: number;
    attemptedBytes: number | null;
    uploadedBytes?: number | null;
    /** Telegram-reported size when reusing a cached file_id (no bytes uploaded). */
    remoteFileSizeBytes?: number | null;
    sent: boolean;
    thrown?: unknown;
  }): void {
    this.guard(() => {
      this.telegramAttempts += 1;
      const safe = input.thrown !== undefined ? extractSafeError(input.thrown, "telegram_upload_failed") : null;
      const reason = input.sent ? null : safe?.failureReason ?? "telegram_upload_failed";
      this.telegramStatus = input.sent ? "success" : "failure";
      if (!input.sent) this.lastFailureReason = reason;
      this.emit("spotify_music_video_telegram_upload", "telegram_upload", input.sent ? "success" : "failure", diagnosticElapsedMs(input.startedAt), reason, {
        source: input.source,
        attempt: this.telegramAttempts,
        fileSizeBytes: input.source === "cache"
          ? safeByteCount(input.remoteFileSizeBytes)
          : safeByteCount(input.sent ? (input.uploadedBytes ?? input.attemptedBytes) : input.attemptedBytes),
        attemptedBytes: safeByteCount(input.attemptedBytes),
        uploadedFileSizeBytes: safeByteCount(input.uploadedBytes),
        remoteFileSizeBytes: safeByteCount(input.remoteFileSizeBytes),
        telegramErrorCode: safe?.telegramErrorCode ?? null,
        errorName: safe?.errorName ?? null,
        errorCode: safe?.errorCode ?? safe?.telegramErrorCode ?? null,
        errorType: safe?.errorType ?? null,
        httpStatus: safe?.httpStatus ?? null,
      });
    });
  }

  recordStaleCachedFileId(error: unknown): void {
    this.guard(() => {
      const safe = extractSafeError(error, "stale_telegram_file_id");
      this.cachedFileIdRejected = true;
      this.cacheState.fileId = "stale";
      this.cacheState.invalidation = "not_needed";
      this.lastFailureReason = "stale_telegram_file_id";
      this.emit("spotify_music_video_cache", "cache", "invalid", 0, "stale_telegram_file_id", {
        operation: "file_id_validation",
        cacheHit: true,
        telegramErrorCode: safe.telegramErrorCode,
        errorName: safe.errorName,
        errorCode: safe.errorCode ?? safe.telegramErrorCode,
        errorType: "telegram_api",
      });
    });
  }

  recordCacheSaveSkipped(reason: "missing_telegram_file_id" | "upload_not_completed"): void {
    this.guard(() => {
      this.cacheState.save = "skipped";
      this.emit("spotify_music_video_cache", "cache", "skipped", 0, reason, {
        operation: "save",
        layers: [],
      });
    });
  }

  recordCache(startedAt: number, trace: YoutubeVideoCacheTrace): void {
    this.guard(() => {
      const layers = trace.layers.map((layer) => ({
        layer: layer.layer,
        status: layer.status,
        failureReason: safeReason(layer.failureReason),
        errorName: safeErrorName(layer.errorName),
        errorCode: safeErrorCode(layer.errorCode),
        httpStatus: safeHttpStatus(layer.httpStatus),
      }));
      const failures = trace.layers.filter((layer) => layer.status === "failure");
      const firstFailure = failures[0];
      const baseDetails = {
        operation: trace.operation,
        ...(trace.cachePolicyVersion !== undefined ? { cachePolicyVersion: safeByteCount(trace.cachePolicyVersion) } : {}),
        layers,
        errorName: safeErrorName(firstFailure?.errorName),
        errorCode: safeErrorCode(firstFailure?.errorCode),
        httpStatus: safeHttpStatus(firstFailure?.httpStatus),
      };

      if (trace.operation === "lookup") {
        const expired = trace.layers.some((layer) => layer.status === "expired");
        const invalid = trace.layers.some((layer) => layer.status === "invalid");
        const dbFailed = trace.layers.some((layer) => layer.layer === "database" && layer.status === "failure");
        const degraded = failures.length > 0;
        let status: DiagnosticStatus;
        let reason: string | null = null;
        if (trace.hit) {
          status = "hit";
          this.cacheState.lookup = "hit";
          this.cacheState.fileId = "valid";
          this.cacheState.read = degraded ? "degraded" : "success";
          if (degraded) reason = safeReason(firstFailure?.failureReason, "cache_read_degraded");
        } else if (dbFailed) {
          status = "failure";
          reason = safeReason(firstFailure?.failureReason, "cache_read_failed");
          this.cacheState.lookup = "failed";
          this.cacheState.read = "failed";
        } else if (trace.missReason === "invalid_track_id") {
          status = "invalid";
          reason = "invalid_track_id";
          this.cacheState.lookup = "invalid";
        } else if (expired || invalid) {
          status = "invalid";
          const invalidLayer = trace.layers.find((layer) => layer.status === "invalid");
          reason = expired
            ? "expired_cache_entry"
            : safeReason(invalidLayer?.failureReason, "invalid_cache_payload");
          this.cacheState.lookup = "invalid";
          this.cacheState.read = degraded ? "degraded" : "success";
        } else {
          status = "miss";
          reason = degraded ? safeReason(firstFailure?.failureReason, "cache_read_degraded") : null;
          this.cacheState.lookup = "miss";
          this.cacheState.read = degraded ? "degraded" : "success";
        }
        if (status === "failure" || status === "invalid" || degraded) this.lastFailureReason = reason;
        this.emit("spotify_music_video_cache", "cache", status, diagnosticElapsedMs(startedAt), reason, {
          ...baseDetails,
          cacheHit: dbFailed && !trace.hit ? null : Boolean(trace.hit),
          cacheSource: trace.source ?? null,
          readStatus: this.cacheState.read,
          degraded,
          missReason: trace.hit ? null : trace.missReason ?? (dbFailed ? null : "not_found"),
        });
        return;
      }

      const db = trace.layers.find((layer) => layer.layer === "database");
      const redis = trace.layers.find((layer) => layer.layer === "redis");
      const writeFailed = db?.status === "failure" && (!redis || redis.status === "failure" || redis.status === "skipped");
      const partial = failures.length > 0 && !writeFailed;
      const status: DiagnosticStatus = writeFailed ? "failure" : partial ? "partial_failure" : "success";
      const reason = status === "success" ? null : safeReason(firstFailure?.failureReason, trace.operation === "save" ? "cache_write_failed" : "cache_invalidate_failed");
      if (trace.operation === "save") this.cacheState.save = status;
      else this.cacheState.invalidation = status;
      if (status !== "success") this.lastFailureReason = reason;
      this.emit("spotify_music_video_cache", "cache", status, diagnosticElapsedMs(startedAt), reason, {
        ...baseDetails,
        writeStatus: status,
      });
    });
  }

  deriveDownloadFailure(): { stage: "provider_resolution" | "video_download" | "mp4_validation"; reason: string } {
    if (this.providerCandidateCount === 0) {
      const values = [...this.providers.values()];
      const direct = values.length === 1 && values[0].provider === "youtube-direct" ? values[0] : null;
      const playerMetadataFailure = direct?.failureReason && (
        direct.failureReason === "youtube_id_mismatch" ||
        direct.failureReason === "player_duration_mismatch" ||
        direct.failureReason === "player_title_mismatch" ||
        direct.failureReason === "missing_id_or_title" ||
        direct.failureReason === "missing_candidate_identity" ||
        direct.failureReason === "identity_mismatch" ||
        direct.failureReason === "expected_title_mismatch" ||
        direct.failureReason === "audio_only_upload" ||
        direct.failureReason === "live_upload" ||
        direct.failureReason.startsWith("variant_") ||
        direct.failureReason === "missing_duration" ||
        direct.failureReason === "duration_too_short" ||
        direct.failureReason === "duration_too_long"
      );
      if (direct?.failureReason && (direct.status === "failure" || playerMetadataFailure)) {
        // A single direct source has no provider race to aggregate; preserve the
        // exact playability or player-metadata rejection.
        return { stage: "provider_resolution", reason: direct.failureReason };
      }
      if (values.length > 0 && values.every((p) => p.status === "empty")) {
        return { stage: "provider_resolution", reason: "all_providers_empty" };
      }
      if (values.length > 0 && values.every((p) => p.failureReason === "invalid_output_url")) {
        return { stage: "provider_resolution", reason: "all_providers_invalid_url" };
      }
      if (values.length > 0 && values.every((p) => p.failureReason === "timeout")) {
        return { stage: "provider_resolution", reason: "all_providers_timeout" };
      }
      if (values.length > 0 && values.every((p) => p.failureReason === "http_error")) {
        return { stage: "provider_resolution", reason: "all_providers_http_error" };
      }
      if (values.length > 0 && values.every((p) => p.failureReason === "network_error")) {
        return { stage: "provider_resolution", reason: "all_providers_network_error" };
      }
      return { stage: "provider_resolution", reason: "no_download_candidates" };
    }
    const transportSuccesses = this.downloads.filter((download) => download.ok).length;
    if (transportSuccesses > 0 && this.validations.length === transportSuccesses && this.validations.every((v) => !v.valid)) {
      // Infrastructure failure terminates the retry loop; report it even when
      // an earlier candidate failed validation for an unrelated file reason.
      const terminalProbeFailure = [...this.validations].reverse().find((v) =>
        v.reason === "probe_unavailable" || v.reason === "media_probe_timeout" || v.probeFailure === "io"
      );
      const mediaReason = terminalProbeFailure?.reason ?? this.validations[0]?.reason;
      const exactMediaFailure = mediaReason && [
        "duration_too_short",
        "duration_too_long",
        "media_probe_failed",
        "probe_unavailable",
        "media_probe_timeout",
        "unverified_media_packet_stream",
        "unsupported_video_codec",
        "missing_audio_stream",
        "unsupported_audio_codec",
        "missing_media_duration",
        "estimated_media_duration",
        "incomplete_video_duration",
        "video_duration_mismatch",
        "incomplete_video_stream",
        "video_stream_duration_mismatch",
        "incomplete_audio_stream",
        "audio_stream_duration_mismatch",
      ].includes(mediaReason);
      return {
        stage: "mp4_validation",
        reason: exactMediaFailure
          ? mediaReason
          : this.downloads.every((download) => download.ok)
            ? "all_candidates_invalid_mp4"
            : "all_candidates_failed_download_or_mp4_validation",
      };
    }
    const failedDownloads = this.downloads.filter((download) => !download.ok);
    if (failedDownloads.length > 0 && failedDownloads.every((download) => download.reason === failedDownloads[0].reason)) {
      const only = failedDownloads[0].reason;
      if (only === "http_error") return { stage: "video_download", reason: "all_downloads_http_error" };
      if (only === "timeout") return { stage: "video_download", reason: "all_downloads_timeout" };
      if (only === "network_error") return { stage: "video_download", reason: "all_downloads_network_error" };
      if (only === "incomplete_download") return { stage: "video_download", reason: "incomplete_download" };
    }
    return { stage: "video_download", reason: "all_download_candidates_failed" };
  }

  private cacheStatus(): string {
    const state = this.cacheState;
    if (state.fileId === "stale") {
      if (state.invalidation === "failure") return "stale_invalidation_failed";
      if (state.invalidation === "partial_failure") {
        return state.save === "success" ? "stale_invalidate_partial_saved" : "stale_invalidation_partial";
      }
      if (state.save === "success") return "stale_invalidated_saved";
      if (state.save === "partial_failure") return "stale_invalidated_saved_partial";
      if (state.save === "failure") return "stale_invalidated_save_failed";
      return "stale_invalidated";
    }
    if (state.lookup === "hit") return "hit";
    if (state.lookup === "failed") return "read_failed";
    if (state.save === "success") return state.read === "degraded" ? "read_degraded_saved" : "miss_saved";
    if (state.save === "partial_failure") return "miss_saved_partial";
    if (state.save === "failure") return "miss_save_failed";
    if (state.lookup === "invalid") return "invalid_entry_ignored";
    if (state.lookup === "miss") return "miss";
    return "not_attempted";
  }

  succeed(outcome: "delivered" | "cache_hit"): void {
    this.finish("success", "telegram_upload", null, outcome);
  }

  fail(stage: Exclude<SpotifyMusicVideoStage, "summary">, reason: string): void {
    this.finish("failure", stage, safeReason(reason, "request_failed")!, "failed");
  }

  failFromError(error: unknown): void {
    this.guard(() => {
      const safe = extractSafeError(error, "unexpected_error");
      this.fail(this.currentStage, safe.failureReason);
    });
  }

  private finish(
    status: "success" | "failure",
    finalStage: Exclude<SpotifyMusicVideoStage, "summary">,
    failureReason: string | null,
    outcome: "delivered" | "cache_hit" | "failed"
  ): void {
    this.guard(() => {
      if (this.summaryEmitted) return;
      this.summaryEmitted = true;
      const providerValues = [...this.providers.values()];
      const successfulProviders = providerValues.filter((provider) => provider.status === "success").length;
      const failedProviders = providerValues.filter((provider) => provider.status === "failure").length;
      const emptyProviders = providerValues.filter((provider) => provider.status === "empty").length;
      const totalElapsedMs = diagnosticElapsedMs(this.startedAt);
      if (status === "failure") this.lastFailureReason = failureReason;
      this.emit("spotify_music_video_summary", "summary", status, totalElapsedMs, failureReason, {
        outcome,
        finalStage,
        totalElapsedMs,
        finalFailureReason: failureReason,
        lastObservedFailureReason: this.lastFailureReason,
        winningProvider: this.winningProvider,
        providersAttempted: providerValues.length,
        successfulProviders,
        failedProviders,
        emptyProviders,
        unsuccessfulProviders: failedProviders + emptyProviders,
        downloadAttempts: this.downloads.length,
        mp4ValidationAttempts: this.validations.length,
        telegramUpload: {
          status: this.telegramStatus,
          attempts: this.telegramAttempts,
          cachedFileIdRejected: this.cachedFileIdRejected,
        },
        cacheStatus: this.cacheStatus(),
        cache: { ...this.cacheState },
      });
    });
  }
}

export function createSpotifyMusicVideoDiagnostics(options: {
  trackId: string;
  sink?: SpotifyMusicVideoDiagnosticSink;
}): SpotifyMusicVideoDiagnostics {
  return new SpotifyMusicVideoDiagnostics(options);
}
