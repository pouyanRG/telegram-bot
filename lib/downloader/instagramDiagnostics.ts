import { createHash, randomUUID } from "node:crypto";
import { isSafeHttpUrl } from "@/lib/music/types";

/**
 * لاگ تشخیصی ساختاریافته (یک خط JSON در هر رویداد) برای ردیابی علت شکست
 * دانلودر اینستاگرام (GraphQL، Embed و Mirror) بدون تغییر رفتار دانلود.
 *
 * اصل ایمنی: هرگز Cookie، Token، هدر احراز هویت، لینک کامل کاربر،
 * shortcode خام، آدرس CDN، هدر Location، بدنهٔ HTML/JSON یا پیام خام خطا
 * ثبت نمی‌شود. همهٔ فیلدها از نوع عددی، بولی، یا enumهای بسته هستند.
 */

export const INSTAGRAM_PROVIDERS = ["ig-graphql", "ig-embed", "ig-mirror"] as const;
export type InstagramProviderName = (typeof INSTAGRAM_PROVIDERS)[number];
export const INSTAGRAM_FALLBACK_PROVIDERS = ["ig-web-fallback"] as const;
export type InstagramFallbackProviderName = (typeof INSTAGRAM_FALLBACK_PROVIDERS)[number];
const ALLOWED_WINNER_PROVIDERS: readonly string[] = [
  ...INSTAGRAM_PROVIDERS,
  ...INSTAGRAM_FALLBACK_PROVIDERS,
];

export type InstagramMediaTypeHint = "reel" | "post" | "tv" | "share" | "unknown";

export type InstagramAttemptLabel =
  | "graphql"
  | "browser"
  | "facebook_preview"
  | "head_probe"
  | "ddinstagram_api";

export type InstagramAbortSource =
  | "provider_timeout"
  | "request_deadline"
  | "caller_signal"
  | "unknown";

export type InstagramLocationKind = "mp4" | "non_mp4" | "unsafe" | "missing";

export type InstagramFailureReason =
  | "http_error"
  | "empty_response"
  | "json_parse_error"
  | "unterminated_json"
  | "unexpected_json_type"
  | "json_unescape_depth_exceeded"
  | "missing_context_json"
  | "missing_data"
  | "missing_media_node"
  | "missing_video_url"
  | "missing_display_url"
  | "no_valid_media_items"
  | "login_required"
  | "checkpoint_required"
  | "graphql_error"
  | "no_redirect_location"
  | "non_mp4_redirect"
  | "unsafe_redirect_url"
  | "timeout"
  | "request_deadline_timeout"
  | "aborted"
  | "network_error"
  | "still_pending_at_race_end"
  | "unexpected_error";

export type InstagramShortUrlFailureReason =
  | "timeout"
  | "request_deadline_timeout"
  | "aborted"
  | "network_error"
  | "unsafe_url"
  | "unsafe_redirect"
  | "invalid_redirect_url"
  | "missing_redirect_location"
  | "no_shortcode_in_target"
  | "max_hops_exceeded"
  | "http_error"
  | "unsupported_target";

export type InstagramProviderRaceStatus =
  | "succeeded_winner"
  | "succeeded_fallback"
  | "succeeded_not_selected"
  | "succeeded_discarded"
  | "failed"
  | "timed_out"
  | "aborted"
  | "pending"
  | "not_in_race";

export type InstagramRaceEndReason =
  | "early_win"
  | "all_settled"
  | "all_settled_last_null"
  | "all_settled_after_error"
  | "race_window_timeout"
  | "request_deadline_timeout";

export type InstagramFinalFailureReason =
  | "short_url_resolve_failed"
  | "request_deadline_timeout"
  | "race_window_timeout_all_pending"
  | "race_window_timeout_partial_pending"
  | "race_window_timeout"
  | "discarded_lower_rank_result_on_last_null"
  | "all_providers_aborted"
  | "all_providers_timed_out"
  | "all_providers_timed_out_or_aborted"
  | "all_providers_http_error"
  | "all_providers_network_error"
  | "all_providers_failed";

export type InstagramRequestStage =
  | "init"
  | "short_url_resolve"
  | "cache_lookup"
  | "provider_race"
  | "fallback_resolve"
  | "completed";

export type InstagramResolutionReason =
  | "resolved"
  | "cache_hit"
  | "media_not_found"
  | "timeout"
  | "invalid_link";

export type InstagramVideoUrlType =
  | "undefined"
  | "null"
  | "empty_string"
  | "string"
  | "number"
  | "boolean"
  | "array"
  | "object"
  | "other";

export type InstagramEmbedFailedStage =
  | "extract_gql_data"
  | "select_media_node"
  | "map_sidecar_items"
  | "map_photo_url"
  | "video_url_missing"
  | "video_url_not_string"
  | "video_url_empty_string"
  | "video_url_rejected_by_isSafeHttpUrl";

export interface InstagramEmbedInspection {
  hasShortcodeMedia: boolean;
  mediaNodeKey: "shortcode_media" | "xdt_shortcode_media" | "none";
  isVideo: boolean;
  hasVideoUrl: boolean;
  videoUrlType: InstagramVideoUrlType;
  hasVideoVersions: boolean;
  hasDashInfo: boolean;
  hasDashManifest: boolean;
  hasOgVideo: boolean;
  hasTwitterPlayerStream: boolean;
  hasMp4ReferenceInHtml: boolean;
  isSafeHttpUrlResult: boolean;
  failedStage: InstagramEmbedFailedStage | null;
}

export interface InstagramAttemptDiagnostic {
  attempt: InstagramAttemptLabel;
  ok: boolean;
  durationMs: number;
  httpStatus: number | null;
  contentType: string | null;
  responseBytes: number | null;
  emptyResponse: boolean;
  parseFailure: boolean;
  timedOut: boolean;
  aborted: boolean;
  abortSource: InstagramAbortSource | null;
  failureReason: InstagramFailureReason | null;
  errorName: string | null;
  errorCode: string | null;
  loginWallHint?: boolean;
  locationKind?: InstagramLocationKind;
  graphqlErrorCount?: number;
  graphqlErrorCode?: number | null;
  embedInspection?: InstagramEmbedInspection;
}

export interface InstagramShortUrlDiagnostic {
  ok: boolean;
  durationMs: number;
  hops: number;
  httpStatus: number | null;
  timedOut: boolean;
  aborted: boolean;
  abortSource: InstagramAbortSource | null;
  failureReason: InstagramShortUrlFailureReason | null;
  errorName: string | null;
  errorCode: string | null;
}

export interface InstagramProviderLogEvent {
  event: "instagram_provider_result" | "instagram_provider_late_settlement";
  at: string;
  correlationId: string;
  platform: "instagram";
  mediaTypeHint: InstagramMediaTypeHint;
  mediaHash: string | null;
  provider: InstagramProviderName;
  durationMs: number;
  httpStatus: number | null;
  contentType: string | null;
  failureReason: InstagramFailureReason | null;
  emptyResponse: boolean;
  parseFailure: boolean;
  timedOut: boolean;
  aborted: boolean;
  abortSource: InstagramAbortSource | null;
  statusAtRaceEnd: InstagramProviderRaceStatus;
  settled: boolean;
  settledAfterRaceEnd?: boolean;
  lateOutcome?: "succeeded" | "failed";
  inFlightAttempt: InstagramAttemptLabel | null;
  itemCount: number | null;
  hasVideo: boolean | null;
  attemptCount: number;
  attempts: InstagramAttemptDiagnostic[];
}

export interface InstagramProviderSummarySnapshot {
  statusAtRaceEnd: InstagramProviderRaceStatus;
  durationMs: number;
  httpStatus: number | null;
  failureReason: InstagramFailureReason | null;
  emptyResponse: boolean;
  parseFailure: boolean;
  timedOut: boolean;
  aborted: boolean;
  attemptCount: number;
}

export type InstagramFallbackAttemptName =
  | "page_crawler"
  | "page_browser"
  | "ruling_check"
  | "polaris_graphql"
  | "graphql_with_tokens"
  | "reel_embed";

export type InstagramFallbackFailureReason =
  | "disabled_by_env"
  | "unsafe_url"
  | "unsafe_redirect_url"
  | "too_many_redirects"
  | "login_redirect"
  | "http_error"
  | "empty_response"
  | "json_parse_error"
  | "login_required"
  | "restricted_content"
  | "no_valid_media_items"
  | "skipped_no_tokens"
  | "timeout"
  | "budget_exceeded"
  | "request_deadline_timeout"
  | "aborted"
  | "network_error";

export interface InstagramFallbackPageInspection {
  sjsScriptCount: number;
  hasPolarisMedia: boolean;
  hasIfNotGated: boolean;
  hasWebInfoItem: boolean;
  hasShortcodeMedia: boolean;
  hasVideoVersions: boolean;
  hasVideoUrl: boolean;
  hasDashManifest: boolean;
  hasOgVideo: boolean;
  hasTwitterPlayerStream: boolean;
  hasMp4ReferenceInHtml: boolean;
  hasLsd: boolean;
  hasCsrf: boolean;
}

export interface InstagramFallbackAttemptDiagnostic {
  attempt: InstagramFallbackAttemptName;
  ok: boolean;
  durationMs: number;
  httpStatus: number | null;
  contentType: string | null;
  responseBytes: number | null;
  redirectHops: number;
  redirectedToLogin: boolean;
  loginWallHint: boolean;
  isRestricted: boolean;
  hasLsd: boolean;
  hasCsrf: boolean;
  timedOut: boolean;
  aborted: boolean;
  abortSource: InstagramAbortSource | null;
  failureReason: InstagramFallbackFailureReason | null;
  errorName: string | null;
  errorCode: string | null;
  inspection?: InstagramFallbackPageInspection;
}

export interface InstagramFallbackDiagnostic {
  provider: InstagramFallbackProviderName;
  enabled: boolean;
  attempted: boolean;
  ok: boolean;
  winningAttempt: InstagramFallbackAttemptName | null;
  durationMs: number;
  attemptCount: number;
  isRestricted: boolean;
  failureReason: InstagramFallbackFailureReason | null;
  itemCount: number | null;
  hasVideo: boolean | null;
  attempts: InstagramFallbackAttemptDiagnostic[];
}

export interface InstagramFallbackSummarySnapshot {
  provider: InstagramFallbackProviderName;
  enabled: boolean;
  attempted: boolean;
  ok: boolean;
  winningAttempt: InstagramFallbackAttemptName | null;
  durationMs: number;
  attemptCount: number;
  isRestricted: boolean;
  failureReason: InstagramFallbackFailureReason | null;
  itemCount: number | null;
  hasVideo: boolean | null;
}

export interface InstagramFallbackLogEvent extends InstagramFallbackDiagnostic {
  event: "instagram_fallback_result";
  at: string;
  correlationId: string;
  platform: "instagram";
  mediaTypeHint: InstagramMediaTypeHint;
  mediaHash: string | null;
}

export interface InstagramRequestSummaryLogEvent {
  event: "instagram_request_summary";
  at: string;
  correlationId: string;
  platform: "instagram";
  mediaTypeHint: InstagramMediaTypeHint;
  mediaHash: string | null;
  outcome: "resolved" | "cache_hit" | "failed";
  resolutionReason: InstagramResolutionReason;
  stage: InstagramRequestStage;
  totalDurationMs: number;
  raceDurationMs: number | null;
  raceWindowMs: number | null;
  raceEndReason: InstagramRaceEndReason | null;
  winnerProvider: string | null;
  resultsCount: number;
  finalFailureReason: InstagramFinalFailureReason | null;
  shortUrl: InstagramShortUrlDiagnostic | null;
  providers: Record<InstagramProviderName, InstagramProviderSummarySnapshot> | null;
  fallback: InstagramFallbackSummarySnapshot | null;
}

const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_.-]{1,40}$/i;
const SAFE_MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;
const IG_LOGIN_WALL_RE = /\/accounts\/login|login_and_signup_page|LoginPage|not-logged-in/i;
const META_TAG_RE = /<meta\b[^>]*>/gi;
const META_ATTR_RE = /\b(property|name|content)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
const MP4_REF_RE = /(?:[a-z0-9_-]|%2[0-9a-f])\.mp4(?=[^a-z0-9_]|$)/i;

function scanEmbedHtmlMeta(html: string): {
  hasOgVideo: boolean;
  hasTwitterPlayerStream: boolean;
} {
  let hasOgVideo = false;
  let hasTwitterPlayerStream = false;
  META_TAG_RE.lastIndex = 0;

  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = META_TAG_RE.exec(html)) !== null) {
    const tag = tagMatch[0];
    let key = "";
    let hasNonEmptyContent = false;
    META_ATTR_RE.lastIndex = 0;

    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = META_ATTR_RE.exec(tag)) !== null) {
      const attrName = attrMatch[1].toLowerCase();
      const attrValue = (attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "").trim();
      if (attrName === "property" || attrName === "name") {
        key = attrValue.toLowerCase();
      } else if (attrName === "content") {
        hasNonEmptyContent = attrValue.length > 0;
      }
    }

    if (!hasNonEmptyContent) continue;
    if (key === "og:video" || key === "og:video:url" || key === "og:video:secure_url") {
      hasOgVideo = true;
    } else if (key === "twitter:player:stream") {
      hasTwitterPlayerStream = true;
    }
    if (hasOgVideo && hasTwitterPlayerStream) break;
  }

  return { hasOgVideo, hasTwitterPlayerStream };
}

function classifyVideoUrlType(value: unknown): InstagramVideoUrlType {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "string") {
    return value.trim().length === 0 ? "empty_string" : "string";
  }
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "object") return "object";
  return "other";
}

/**
 * بازرسی ساختاری پاسخ HTML/JSON مربوط به `facebook_preview` در `ig-embed`
 * بدون ثبت هیچ URL، مقدار یا دادهٔ حساس.
 */
export function inspectInstagramEmbedResponse(
  html: string,
  gqlData: Record<string, unknown> | null,
  failureReason: InstagramFailureReason | null
): InstagramEmbedInspection {
  const { hasOgVideo, hasTwitterPlayerStream } = scanEmbedHtmlMeta(html);
  const hasMp4ReferenceInHtml = MP4_REF_RE.test(html);

  const hasShortcodeKey = Boolean(
    gqlData && typeof gqlData.shortcode_media === "object" && gqlData.shortcode_media !== null
  );
  const hasXdtKey = Boolean(
    gqlData &&
      typeof gqlData.xdt_shortcode_media === "object" &&
      gqlData.xdt_shortcode_media !== null
  );
  const mediaNodeKey = hasShortcodeKey
    ? "shortcode_media"
    : hasXdtKey
      ? "xdt_shortcode_media"
      : "none";
  const media = (
    hasShortcodeKey
      ? gqlData?.shortcode_media
      : hasXdtKey
        ? gqlData?.xdt_shortcode_media
        : null
  ) as Record<string, unknown> | null;

  const hasShortcodeMedia = media !== null;
  const isVideo = Boolean(media?.is_video);
  const rawVideoUrl = media ? media.video_url : undefined;
  const videoUrlType = classifyVideoUrlType(rawVideoUrl);
  const hasVideoUrl = videoUrlType === "string";
  const isSafeHttpUrlResult =
    typeof rawVideoUrl === "string" ? isSafeHttpUrl(rawVideoUrl) : false;

  const rawVideoVersions = media ? media.video_versions : undefined;
  const hasVideoVersions = Array.isArray(rawVideoVersions) && rawVideoVersions.length > 0;

  const rawDashInfo = media ? media.dash_info : undefined;
  const dashObj =
    rawDashInfo && typeof rawDashInfo === "object" && !Array.isArray(rawDashInfo)
      ? (rawDashInfo as Record<string, unknown>)
      : null;
  const rawDashManifest = dashObj?.video_dash_manifest ?? media?.video_dash_manifest;
  const hasDashManifest =
    typeof rawDashManifest === "string" && rawDashManifest.trim().length > 0;
  const hasDashInfo =
    Boolean(dashObj && Object.keys(dashObj).length > 0) || hasDashManifest;

  let failedStage: InstagramEmbedFailedStage | null = null;
  if (failureReason !== null) {
    if (!gqlData) {
      failedStage = "extract_gql_data";
    } else if (!hasShortcodeMedia || failureReason === "missing_media_node") {
      failedStage = "select_media_node";
    } else if (failureReason === "no_valid_media_items") {
      failedStage = "map_sidecar_items";
    } else if (failureReason === "missing_display_url") {
      failedStage = "map_photo_url";
    } else if (failureReason === "missing_video_url") {
      if (videoUrlType === "undefined" || videoUrlType === "null") {
        failedStage = "video_url_missing";
      } else if (videoUrlType === "empty_string") {
        failedStage = "video_url_empty_string";
      } else if (videoUrlType !== "string") {
        failedStage = "video_url_not_string";
      } else {
        failedStage = "video_url_rejected_by_isSafeHttpUrl";
      }
    }
  }

  return {
    hasShortcodeMedia,
    mediaNodeKey,
    isVideo,
    hasVideoUrl,
    videoUrlType,
    hasVideoVersions,
    hasDashInfo,
    hasDashManifest,
    hasOgVideo,
    hasTwitterPlayerStream,
    hasMp4ReferenceInHtml,
    isSafeHttpUrlResult,
    failedStage,
  };
}

export function hashInstagramShortcode(shortcode: string | undefined): string | null {
  if (!shortcode) return null;
  return createHash("sha256").update(shortcode).digest("hex").slice(0, 12);
}

export function safeHttpStatus(status: unknown): number | null {
  if (typeof status !== "number" || !Number.isInteger(status)) return null;
  return status >= 100 && status <= 599 ? status : null;
}

export function safeContentType(res: Response): string | null {
  const raw = res.headers?.get?.("content-type");
  if (!raw || typeof raw !== "string") return null;
  const essence = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!essence || essence.length > 64 || !SAFE_MIME_RE.test(essence)) return null;
  return essence;
}

export function detectInstagramLoginWallHint(html: string): boolean {
  return IG_LOGIN_WALL_RE.test(html);
}

function safeErrorName(err: unknown): string | null {
  const name =
    err && typeof err === "object" && "name" in err
      ? (err as { name?: unknown }).name
      : undefined;
  return typeof name === "string" && SAFE_ERROR_NAME_RE.test(name) ? name : null;
}

function safeErrorCode(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string" && SAFE_ERROR_CODE_RE.test(direct)) return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === "string" && SAFE_ERROR_CODE_RE.test(nested)) return nested;
  }
  return null;
}

function isTimeoutErrorCode(code: string | null): boolean {
  if (!code) return false;
  const upper = code.toUpperCase();
  return upper === "ETIMEDOUT" || upper.includes("TIMEOUT");
}

export function classifyInstagramFetchError(
  err: unknown,
  ownTimeoutSignal: AbortSignal | undefined,
  callerSignal: AbortSignal | undefined,
  deadlineExceeded: boolean
): {
  timedOut: boolean;
  aborted: boolean;
  abortSource: InstagramAbortSource | null;
  failureReason: "timeout" | "request_deadline_timeout" | "aborted" | "network_error";
  errorName: string | null;
  errorCode: string | null;
} {
  const errorName = safeErrorName(err);
  const errorCode = safeErrorCode(err);

  if (ownTimeoutSignal?.aborted) {
    return {
      timedOut: true,
      aborted: false,
      abortSource: "provider_timeout",
      failureReason: "timeout",
      errorName,
      errorCode,
    };
  }

  if (deadlineExceeded && callerSignal?.aborted) {
    return {
      timedOut: true,
      aborted: true,
      abortSource: "request_deadline",
      failureReason: "request_deadline_timeout",
      errorName,
      errorCode,
    };
  }

  if (callerSignal?.aborted) {
    const reasonName = safeErrorName(callerSignal.reason);
    if (reasonName === "TimeoutError" || errorName === "TimeoutError") {
      return {
        timedOut: true,
        aborted: true,
        abortSource: "caller_signal",
        failureReason: "timeout",
        errorName,
        errorCode,
      };
    }
    return {
      timedOut: false,
      aborted: true,
      abortSource: "caller_signal",
      failureReason: "aborted",
      errorName,
      errorCode,
    };
  }

  if (errorName === "TimeoutError") {
    return {
      timedOut: true,
      aborted: false,
      abortSource: "unknown",
      failureReason: "timeout",
      errorName,
      errorCode,
    };
  }

  if (errorName === "AbortError") {
    if (deadlineExceeded) {
      return {
        timedOut: true,
        aborted: true,
        abortSource: "request_deadline",
        failureReason: "request_deadline_timeout",
        errorName,
        errorCode,
      };
    }
    return {
      timedOut: false,
      aborted: true,
      abortSource: "unknown",
      failureReason: "aborted",
      errorName,
      errorCode,
    };
  }

  if (isTimeoutErrorCode(errorCode)) {
    return {
      timedOut: true,
      aborted: false,
      abortSource: "unknown",
      failureReason: "timeout",
      errorName,
      errorCode,
    };
  }

  return {
    timedOut: false,
    aborted: false,
    abortSource: null,
    failureReason: "network_error",
    errorName,
    errorCode,
  };
}

function elapsedMs(since: number): number {
  return Math.max(0, Math.round(Date.now() - since));
}

function emitDiagnostic(
  level: "info" | "warn",
  payload:
    | InstagramProviderLogEvent
    | InstagramFallbackLogEvent
    | InstagramRequestSummaryLogEvent
) {
  try {
    const line = JSON.stringify(payload);
    if (level === "info") console.info(line);
    else console.warn(line);
  } catch {
    // لاگ تشخیصی هرگز نباید مسیر اصلی دانلود را متوقف کند
  }
}

export class InstagramProviderRecorder {
  readonly provider: InstagramProviderName;
  readonly startedAt: number;
  private readonly session: InstagramDiagnosticsSession;
  private readonly attempts: InstagramAttemptDiagnostic[] = [];
  private inFlightAttempt: InstagramAttemptLabel | null = null;
  private settled = false;
  private succeeded = false;
  private finishedAt: number | null = null;
  private itemCount: number | null = null;
  private hasVideo: boolean | null = null;
  private unexpectedError = false;
  private raceEndedWhilePending = false;
  private lateEmitted = false;

  constructor(session: InstagramDiagnosticsSession, provider: InstagramProviderName) {
    this.session = session;
    this.provider = provider;
    this.startedAt = Date.now();
  }

  get isDeadlineExceeded(): boolean {
    return this.session.deadlineExceeded;
  }

  get isSettled(): boolean {
    return this.settled;
  }

  get didSucceed(): boolean {
    return this.succeeded;
  }

  startAttempt(label: InstagramAttemptLabel): number {
    this.inFlightAttempt = label;
    return Date.now();
  }

  recordAttempt(attempt: InstagramAttemptDiagnostic) {
    this.attempts.push({
      ...attempt,
      durationMs: Math.max(0, Math.round(attempt.durationMs)),
      httpStatus: safeHttpStatus(attempt.httpStatus),
    });
    if (this.inFlightAttempt === attempt.attempt) {
      this.inFlightAttempt = null;
    }
  }

  markSucceeded(items: { type: "video" | "photo" }[]) {
    if (this.settled) return;
    this.settled = true;
    this.succeeded = true;
    this.finishedAt = Date.now();
    this.inFlightAttempt = null;
    this.itemCount = items.length;
    this.hasVideo = items.some((item) => item.type === "video");
    this.emitLateIfNeeded();
  }

  markFailed(unexpected = false) {
    if (this.settled) return;
    this.settled = true;
    this.succeeded = false;
    this.finishedAt = Date.now();
    this.inFlightAttempt = null;
    this.unexpectedError = unexpected;
    this.emitLateIfNeeded();
  }

  markRaceEnded() {
    if (!this.settled) {
      this.raceEndedWhilePending = true;
    }
  }

  private lastAttempt(): InstagramAttemptDiagnostic | undefined {
    return this.attempts[this.attempts.length - 1];
  }

  private resolveFailureFields(): {
    httpStatus: number | null;
    contentType: string | null;
    failureReason: InstagramFailureReason | null;
    emptyResponse: boolean;
    parseFailure: boolean;
    timedOut: boolean;
    aborted: boolean;
    abortSource: InstagramAbortSource | null;
  } {
    const last = this.lastAttempt();

    if (this.settled && this.succeeded) {
      return {
        httpStatus: last?.httpStatus ?? null,
        contentType: last?.contentType ?? null,
        failureReason: null,
        emptyResponse: false,
        parseFailure: false,
        timedOut: false,
        aborted: false,
        abortSource: null,
      };
    }

    if (!this.settled) {
      if (this.session.deadlineExceeded) {
        return {
          httpStatus: null,
          contentType: null,
          failureReason: "request_deadline_timeout",
          emptyResponse: false,
          parseFailure: false,
          timedOut: true,
          aborted: true,
          abortSource: "request_deadline",
        };
      }
      return {
        httpStatus: null,
        contentType: null,
        failureReason: "still_pending_at_race_end",
        emptyResponse: false,
        parseFailure: false,
        timedOut: false,
        aborted: false,
        abortSource: null,
      };
    }

    if (this.unexpectedError && !last) {
      return {
        httpStatus: null,
        contentType: null,
        failureReason: "unexpected_error",
        emptyResponse: false,
        parseFailure: false,
        timedOut: false,
        aborted: false,
        abortSource: null,
      };
    }

    return {
      httpStatus: last?.httpStatus ?? null,
      contentType: last?.contentType ?? null,
      failureReason: last?.failureReason ?? (this.unexpectedError ? "unexpected_error" : null),
      emptyResponse: last?.emptyResponse ?? false,
      parseFailure: last?.parseFailure ?? false,
      timedOut: last?.timedOut ?? false,
      aborted: last?.aborted ?? false,
      abortSource: last?.abortSource ?? null,
    };
  }

  computeRaceStatus(
    winnerProvider: string | null,
    raceEndReason: InstagramRaceEndReason
  ): InstagramProviderRaceStatus {
    if (!this.settled) return "pending";
    if (this.succeeded) {
      if (winnerProvider === this.provider) return "succeeded_winner";
      if (!winnerProvider) return "succeeded_discarded";
      const mergedFallbacks =
        raceEndReason === "race_window_timeout" || raceEndReason === "all_settled";
      return mergedFallbacks ? "succeeded_fallback" : "succeeded_not_selected";
    }
    const fields = this.resolveFailureFields();
    if (fields.timedOut) return "timed_out";
    if (fields.aborted) return "aborted";
    return "failed";
  }

  buildLogEvent(statusAtRaceEnd: InstagramProviderRaceStatus): InstagramProviderLogEvent {
    const fields = this.resolveFailureFields();
    const durationMs =
      this.finishedAt !== null
        ? Math.max(0, Math.round(this.finishedAt - this.startedAt))
        : elapsedMs(this.startedAt);

    return {
      event: "instagram_provider_result",
      at: new Date().toISOString(),
      correlationId: this.session.correlationId,
      platform: "instagram",
      mediaTypeHint: this.session.mediaTypeHint,
      mediaHash: this.session.mediaHash,
      provider: this.provider,
      durationMs,
      httpStatus: fields.httpStatus,
      contentType: fields.contentType,
      failureReason: fields.failureReason,
      emptyResponse: fields.emptyResponse,
      parseFailure: fields.parseFailure,
      timedOut: fields.timedOut,
      aborted: fields.aborted,
      abortSource: fields.abortSource,
      statusAtRaceEnd,
      settled: this.settled,
      inFlightAttempt: this.settled ? null : this.inFlightAttempt,
      itemCount: this.itemCount,
      hasVideo: this.hasVideo,
      attemptCount: this.attempts.length,
      attempts: this.attempts.map((a) => ({ ...a })),
    };
  }

  private emitLateIfNeeded() {
    if (!this.raceEndedWhilePending || this.lateEmitted) return;
    this.lateEmitted = true;
    const base = this.buildLogEvent("pending");
    const lateEvent: InstagramProviderLogEvent = {
      ...base,
      event: "instagram_provider_late_settlement",
      settled: true,
      settledAfterRaceEnd: true,
      lateOutcome: this.succeeded ? "succeeded" : "failed",
    };
    emitDiagnostic(this.succeeded ? "info" : "warn", lateEvent);
  }
}

export class InstagramDiagnosticsSession {
  readonly correlationId: string;
  readonly startedAt: number;
  readonly managedByPipeline: boolean;
  mediaTypeHint: InstagramMediaTypeHint;
  mediaHash: string | null;
  stage: InstagramRequestStage = "init";
  deadlineExceeded = false;
  shortUrl: InstagramShortUrlDiagnostic | null = null;
  fallback: InstagramFallbackSummarySnapshot | null = null;

  private raceStartedAt: number | null = null;
  private raceWindowMs: number | null = null;
  private raceDurationMs: number | null = null;
  private raceEndReason: InstagramRaceEndReason | null = null;
  private winnerProvider: string | null = null;
  private resultsCount = 0;
  private raceFinalFailureReason: InstagramFinalFailureReason | null = null;
  private providerSnapshots: Record<
    InstagramProviderName,
    InstagramProviderSummarySnapshot
  > | null = null;
  private readonly recorders = new Map<InstagramProviderName, InstagramProviderRecorder>();
  private raceFinalized = false;
  private summaryEmitted = false;

  constructor(options: {
    mediaTypeHint: InstagramMediaTypeHint;
    shortcode?: string;
    managedByPipeline: boolean;
    startedAt?: number;
  }) {
    this.correlationId = randomUUID();
    this.mediaTypeHint = options.mediaTypeHint;
    this.mediaHash = hashInstagramShortcode(options.shortcode);
    this.managedByPipeline = options.managedByPipeline;
    this.startedAt = options.startedAt ?? Date.now();
  }

  get hasRaceStarted(): boolean {
    return this.raceStartedAt !== null;
  }

  updateMedia(mediaTypeHint: InstagramMediaTypeHint, shortcode?: string) {
    this.mediaTypeHint = mediaTypeHint;
    if (shortcode) {
      this.mediaHash = hashInstagramShortcode(shortcode);
    }
  }

  setStage(stage: InstagramRequestStage) {
    this.stage = stage;
  }

  recordShortUrl(diag: InstagramShortUrlDiagnostic) {
    if (this.shortUrl) return;
    this.shortUrl = {
      ...diag,
      durationMs: Math.max(0, Math.round(diag.durationMs)),
      httpStatus: safeHttpStatus(diag.httpStatus),
    };
  }

  recordFallback(diag: InstagramFallbackDiagnostic) {
    const normalizedAttempts = diag.attempts.map((a) => ({
      ...a,
      durationMs: Math.max(0, Math.round(a.durationMs)),
      httpStatus: safeHttpStatus(a.httpStatus),
    }));
    const normalized: InstagramFallbackDiagnostic = {
      ...diag,
      durationMs: Math.max(0, Math.round(diag.durationMs)),
      attemptCount: normalizedAttempts.length,
      attempts: normalizedAttempts,
    };
    this.fallback = {
      provider: normalized.provider,
      enabled: normalized.enabled,
      attempted: normalized.attempted,
      ok: normalized.ok,
      winningAttempt: normalized.winningAttempt,
      durationMs: normalized.durationMs,
      attemptCount: normalized.attemptCount,
      isRestricted: normalized.isRestricted,
      failureReason: normalized.failureReason,
      itemCount: normalized.itemCount,
      hasVideo: normalized.hasVideo,
    };
    if (normalized.attempted) {
      const event: InstagramFallbackLogEvent = {
        event: "instagram_fallback_result",
        at: new Date().toISOString(),
        correlationId: this.correlationId,
        platform: "instagram",
        mediaTypeHint: this.mediaTypeHint,
        mediaHash: this.mediaHash,
        ...normalized,
      };
      emitDiagnostic(normalized.ok ? "info" : "warn", event);
    }
  }

  startRace(raceWindowMs: number) {
    this.stage = "provider_race";
    this.raceStartedAt = Date.now();
    this.raceWindowMs = raceWindowMs;
    for (const name of INSTAGRAM_PROVIDERS) {
      this.recorders.set(name, new InstagramProviderRecorder(this, name));
    }
  }

  provider(name: InstagramProviderName): InstagramProviderRecorder {
    let recorder = this.recorders.get(name);
    if (!recorder) {
      recorder = new InstagramProviderRecorder(this, name);
      this.recorders.set(name, recorder);
    }
    return recorder;
  }

  finalizeRace(
    winnerProvider: string | null,
    resultsCount: number,
    raceEndReason: InstagramRaceEndReason
  ) {
    if (this.raceFinalized) return;
    this.raceFinalized = true;
    this.raceEndReason = raceEndReason;
    this.winnerProvider = winnerProvider;
    this.resultsCount = resultsCount;
    this.raceDurationMs =
      this.raceStartedAt !== null ? elapsedMs(this.raceStartedAt) : null;

    const snapshots = {} as Record<
      InstagramProviderName,
      InstagramProviderSummarySnapshot
    >;
    const events: InstagramProviderLogEvent[] = [];

    for (const name of INSTAGRAM_PROVIDERS) {
      const recorder = this.provider(name);
      const status = recorder.computeRaceStatus(winnerProvider, raceEndReason);
      const event = recorder.buildLogEvent(status);
      recorder.markRaceEnded();
      events.push(event);
      snapshots[name] = {
        statusAtRaceEnd: status,
        durationMs: event.durationMs,
        httpStatus: event.httpStatus,
        failureReason: event.failureReason,
        emptyResponse: event.emptyResponse,
        parseFailure: event.parseFailure,
        timedOut: event.timedOut,
        aborted: event.aborted,
        attemptCount: event.attemptCount,
      };
    }

    this.providerSnapshots = snapshots;
    this.raceFinalFailureReason = winnerProvider
      ? null
      : deriveRaceFailureReason(
          events,
          resultsCount,
          raceEndReason,
          this.deadlineExceeded
        );

    for (const event of events) {
      const isOk =
        event.statusAtRaceEnd.startsWith("succeeded_") ||
        (winnerProvider !== null && event.statusAtRaceEnd === "pending");
      emitDiagnostic(isOk ? "info" : "warn", event);
    }

    if (!this.managedByPipeline) {
      this.emitSummary({
        outcome: winnerProvider ? "resolved" : "failed",
        resolutionReason: winnerProvider
          ? "resolved"
          : this.deadlineExceeded
            ? "timeout"
            : "media_not_found",
        finalFailureReason: this.raceFinalFailureReason,
        winnerProvider,
      });
    }
  }

  emitSummary(params: {
    outcome: "resolved" | "cache_hit" | "failed";
    resolutionReason: InstagramResolutionReason;
    finalFailureReason: InstagramFinalFailureReason | null;
    winnerProvider?: string | null;
  }) {
    if (this.summaryEmitted) return;
    this.summaryEmitted = true;

    const rawWinner =
      params.winnerProvider !== undefined
        ? params.winnerProvider
        : this.winnerProvider;
    const winnerProvider =
      rawWinner && ALLOWED_WINNER_PROVIDERS.includes(rawWinner)
        ? rawWinner
        : null;

    const event: InstagramRequestSummaryLogEvent = {
      event: "instagram_request_summary",
      at: new Date().toISOString(),
      correlationId: this.correlationId,
      platform: "instagram",
      mediaTypeHint: this.mediaTypeHint,
      mediaHash: this.mediaHash,
      outcome: params.outcome,
      resolutionReason: params.resolutionReason,
      stage: params.outcome === "failed" ? this.stage : "completed",
      totalDurationMs: elapsedMs(this.startedAt),
      raceDurationMs: this.raceDurationMs,
      raceWindowMs: this.raceWindowMs,
      raceEndReason: this.raceEndReason,
      winnerProvider,
      resultsCount: this.resultsCount,
      finalFailureReason: params.finalFailureReason,
      shortUrl: this.shortUrl ? { ...this.shortUrl } : null,
      providers: this.providerSnapshots,
      fallback: this.fallback ? { ...this.fallback } : null,
    };

    emitDiagnostic(params.outcome === "failed" ? "warn" : "info", event);
  }

  emitSummaryFromRace(
    resolutionReason: "resolved" | "media_not_found",
    winnerOverride?: string | null
  ) {
    this.emitSummary({
      outcome: resolutionReason === "resolved" ? "resolved" : "failed",
      resolutionReason,
      finalFailureReason:
        resolutionReason === "resolved"
          ? null
          : this.raceFinalFailureReason ?? "all_providers_failed",
      winnerProvider:
        resolutionReason === "resolved"
          ? (winnerOverride ?? this.winnerProvider)
          : null,
    });
  }

  onDeadlineExceeded() {
    this.deadlineExceeded = true;
    if (this.hasRaceStarted && !this.raceFinalized) {
      let currentResults = 0;
      for (const name of INSTAGRAM_PROVIDERS) {
        if (this.recorders.get(name)?.didSucceed) currentResults++;
      }
      this.finalizeRace(null, currentResults, "request_deadline_timeout");
    }
    this.emitSummary({
      outcome: "failed",
      resolutionReason: "timeout",
      finalFailureReason: "request_deadline_timeout",
      winnerProvider: null,
    });
  }
}

function deriveRaceFailureReason(
  events: InstagramProviderLogEvent[],
  resultsCount: number,
  raceEndReason: InstagramRaceEndReason,
  deadlineExceeded: boolean
): InstagramFinalFailureReason {
  if (resultsCount > 0 && raceEndReason === "all_settled_last_null") {
    return "discarded_lower_rank_result_on_last_null";
  }
  if (deadlineExceeded || raceEndReason === "request_deadline_timeout") {
    return "request_deadline_timeout";
  }
  if (raceEndReason === "race_window_timeout") {
    const pendingCount = events.filter((e) => e.statusAtRaceEnd === "pending").length;
    if (pendingCount === events.length) return "race_window_timeout_all_pending";
    if (pendingCount > 0) return "race_window_timeout_partial_pending";
    return "race_window_timeout";
  }
  if (events.every((e) => e.aborted && !e.timedOut)) {
    return "all_providers_aborted";
  }
  if (events.every((e) => e.timedOut)) {
    return "all_providers_timed_out";
  }
  if (events.every((e) => e.timedOut || e.aborted)) {
    return "all_providers_timed_out_or_aborted";
  }
  if (events.every((e) => e.failureReason === "http_error")) {
    return "all_providers_http_error";
  }
  if (events.every((e) => e.failureReason === "network_error")) {
    return "all_providers_network_error";
  }
  return "all_providers_failed";
}

export async function runStandaloneInstagramProvider<T extends { items: { type: "video" | "photo" }[] }>(
  provider: InstagramProviderName,
  shortcode: string,
  work: (recorder: InstagramProviderRecorder) => Promise<T | null>
): Promise<T | null> {
  const session = new InstagramDiagnosticsSession({
    mediaTypeHint: "unknown",
    shortcode,
    managedByPipeline: true,
  });
  const recorder = session.provider(provider);
  let result: T | null = null;
  try {
    result = await work(recorder);
    if (result) recorder.markSucceeded(result.items);
    else recorder.markFailed(false);
    return result;
  } catch (err) {
    recorder.markFailed(true);
    throw err;
  } finally {
    const event = recorder.buildLogEvent("not_in_race");
    emitDiagnostic(result ? "info" : "warn", event);
  }
}

export function createInstagramPipelineDiagnostics() {
  const startedAt = Date.now();
  let session: InstagramDiagnosticsSession | null = null;

  return {
    get session(): InstagramDiagnosticsSession | null {
      return session;
    },
    activate(mediaTypeHint: InstagramMediaTypeHint, shortcode?: string) {
      if (!session) {
        session = new InstagramDiagnosticsSession({
          mediaTypeHint,
          shortcode,
          managedByPipeline: true,
          startedAt,
        });
      }
      return session;
    },
    deactivate() {
      session = null;
    },
    onDeadlineExceeded() {
      try {
        session?.onDeadlineExceeded();
      } catch {
        // لاگ تشخیصی هرگز نباید مسیر اصلی دانلود را متوقف کند
      }
    },
  };
}
