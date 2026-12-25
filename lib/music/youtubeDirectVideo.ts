import {
  Quality,
  Ytdl,
  YtdlErrorCode,
  chooseFormat,
  type DownloadOptions,
  type VideoFormat,
  type VideoInfo,
} from "@distube/ytdl-core";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MAX_DOWNLOADER_OUTPUT_BYTES } from "../downloader/types";
import { FfmpegError, FfmpegTimeoutError, runFfmpeg } from "../ffmpeg";
import {
  isCompleteMusicVideoDuration,
  validateMusicVideoCandidate,
  type MusicVideoExpectation,
} from "./musicVideoRules";
import {
  extractSafeError,
  notifyDiagnostic,
  type DiagnosticAttempt,
  type SafeErrorFields,
  type VideoProviderObserver,
  type VideoProviderTrace,
} from "./spotifyMusicVideoDiagnostics";
import {
  ANONYMOUS_YOUTUBE_CLIENTS,
  YoutubeSessionConfigError,
  createYoutubeSessionClient,
  hasYoutubeSession,
  readYoutubeSessionConfig,
  youtubeEscalationSteps,
  type YoutubeEscalationTrigger,
  type YoutubeSessionConfig,
  type YoutubeSessionStep,
} from "./youtubeSession";
import { normalizeIdentityText, resolveInvidiousYoutubeVideo } from "./invidiousVideo";

/**
 * Self-contained YouTube delivery for Spotify Music Video.
 *
 * Only YouTube is contacted. Player signatures and PO tokens are solved locally
 * by @distube/ytdl-core; when progressive MP4 is unavailable, separate H.264
 * and AAC streams are remuxed locally with the already-bundled FFmpeg binary.
 * No Cobalt instance, converter API, VPS or remote solver is involved.
 *
 * Optional YOUTUBE_PROXY_URL / YOUTUBE_COOKIE identities (see youtubeSession.ts)
 * are consulted only after a playability BOT_CHECK/AGE_RESTRICTED refusal, inside
 * the same resolution deadline; identity, duration, byte and packet gates do not change.
 * With neither configured, an evidenced BOT_CHECK may fall back to a public
 * Invidious `?local=true` relay (invidiousVideo.ts) whose cross-checked metadata
 * feeds this exact planner, byte cap, muxer and full-packet verifier.
 */

const RESOLUTION_TIMEOUT_MS = 16_000;
const DOWNLOAD_TIMEOUT_MS = 25_000;
const MUX_TIMEOUT_MS = 12_000;
const YTDL_REQUEST_TIMEOUT_MS = 8_000;
// Escalation shares the 16s resolution signal; do not start a new network
// identity when too little of that single budget remains.
const MIN_SESSION_ESCALATION_MS = 2_000;
// One fresh anonymous lookup may follow a transient relay failure, but only
// within the original resolution budget and never through WebMusic.
const MIN_ANONYMOUS_RETRY_MS = 3_000;
const ANONYMOUS_RETRY_TIMEOUT_MS = 6_000;
const MAX_VIDEO_HEIGHT = 480;
export const MAX_MUX_HEADROOM_BYTES = 128 * 1024;
const MAX_PLANS_PER_MODE = 2;

export type DirectYoutubeDeliveryMode = "progressive" | "adaptive_mux";

export interface YoutubeDirectClient {
  getInfo(video: string, options?: { signal?: AbortSignal }): Promise<VideoInfo>;
  download(video: string | VideoInfo, options?: DownloadOptions): Readable;
}

export interface DirectYoutubePlan {
  mode: DirectYoutubeDeliveryMode;
  info: VideoInfo;
  client: YoutubeDirectClient;
  video: VideoFormat;
  audio?: VideoFormat;
  /** Exact only for a single stream with Content-Length; otherwise null. */
  declaredBytes: number | null;
  /** Conservative pre-download size estimate used to pick a Telegram-safe rendition. */
  estimatedBytes: number | null;
  usesSabr: boolean;
}

export interface DirectYoutubeResolution {
  plans: DirectYoutubePlan[];
  /** Duration reported by the player for the resolved video ID, never from search ranking. */
  durationSec: number | null;
  trace: VideoProviderTrace;
}

export type DirectYoutubeMuxInput = {
  videoPath: string;
  audioPath: string;
  outputPath: string;
};

export type DirectYoutubeMux = (
  input: DirectYoutubeMuxInput,
  options: { timeoutMs: number; signal?: AbortSignal }
) => Promise<void>;

export type YoutubeSessionClientFactory = (
  step: YoutubeSessionStep,
  config: YoutubeSessionConfig
) => YoutubeDirectClient;

let sharedClient: YoutubeDirectClient | null = null;
let clientOverride: YoutubeDirectClient | null = null;
let muxOverride: DirectYoutubeMux | null = null;
let sessionOverride: YoutubeSessionConfig | null = null;
let sessionFactoryOverride: YoutubeSessionClientFactory | null = null;
let nowOverride: (() => number) | null = null;
let allowInvidiousFallbackOverride: boolean | null = null;
let anonymousRetryFactoryOverride: (() => YoutubeDirectClient) | null = null;

/** Test-only seam; production always uses the local Ytdl + FFmpeg implementation. */
export function setYoutubeDirectVideoForTests(
  hooks: {
    client?: YoutubeDirectClient | null;
    mux?: DirectYoutubeMux | null;
    /** Explicit session config for escalation tests; mocked clients default to none. */
    session?: YoutubeSessionConfig | null;
    sessionClientFactory?: YoutubeSessionClientFactory | null;
    now?: (() => number) | null;
    /** Opt-in for mocked clients so existing suites never perform live relay discovery. */
    allowInvidiousFallback?: boolean;
    /** Test-only: never create a real retry client when the primary is mocked. */
    anonymousRetryClientFactory?: (() => YoutubeDirectClient) | null;
  } | null
): void {
  clientOverride = hooks?.client ?? null;
  muxOverride = hooks?.mux ?? null;
  sessionOverride = hooks?.session ?? null;
  sessionFactoryOverride = hooks?.sessionClientFactory ?? null;
  nowOverride = hooks?.now ?? null;
  allowInvidiousFallbackOverride = hooks
    ? (hooks.allowInvidiousFallback ?? false)
    : null;
  anonymousRetryFactoryOverride = hooks?.anonymousRetryClientFactory ?? null;
}

function directClient(): YoutubeDirectClient {
  if (clientOverride) return clientOverride;
  if (!sharedClient) {
    // WebCreator needs an account and WebMusic can return audio-only song data;
    // neither helps a zero-config music-video request. Mweb remains as the
    // locally-attested fallback when the URL-yielding clients are unavailable.
    sharedClient = new Ytdl({
      clients: ANONYMOUS_YOUTUBE_CLIENTS,
      timeoutMs: YTDL_REQUEST_TIMEOUT_MS,
    });
  }
  return sharedClient;
}

function sessionConfig(): YoutubeSessionConfig {
  if (sessionOverride) return sessionOverride;
  // A mocked primary client must never inherit developer/production secrets.
  if (clientOverride) return {};
  return readYoutubeSessionConfig();
}

async function defaultMux(input: DirectYoutubeMuxInput, options: { timeoutMs: number; signal?: AbortSignal }): Promise<void> {
  await runFfmpeg([
    "-i", input.videoPath,
    "-i", input.audioPath,
    "-map", "0:v:0",
    "-map", "1:a:0",
    "-c", "copy",
    "-movflags", "+faststart",
    input.outputPath,
  ], options);
}

function objectField(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  try { return (value as Record<string, unknown>)[key]; } catch { return undefined; }
}

const KNOWN_YTDL_CODES = new Set<string>(Object.values(YtdlErrorCode));

function ytdlCode(value: unknown): string | null {
  const code = objectField(value, "code");
  return objectField(value, "name") === "YtdlError" && typeof code === "string" && KNOWN_YTDL_CODES.has(code)
    ? code
    : null;
}

function reasonForYtdlCode(code: string): string {
  return `youtube_${code.toLowerCase()}`;
}

export class DirectYoutubeVideoError extends Error {
  override readonly name = "DirectYoutubeVideoError";
  readonly code: string | null;

  constructor(
    readonly failureReason: string,
    readonly errorType: SafeErrorFields["errorType"],
    readonly receivedBytes: number,
    readonly declaredBytes: number | null,
    options: { cause?: unknown; code?: string | null } = {}
  ) {
    super("Direct YouTube video operation failed", options.cause === undefined ? undefined : { cause: options.cause });
    this.code = options.code ?? null;
  }
}

function classifyDirectError(
  error: unknown,
  receivedBytes: number,
  declaredBytes: number | null,
  signal?: AbortSignal
): DirectYoutubeVideoError {
  if (error instanceof DirectYoutubeVideoError) return error;
  const safe = extractSafeError(error);
  const code = ytdlCode(error);
  const fields = { receivedBytes, declaredBytes, cause: error, code: code ?? (typeof safe.errorCode === "string" ? safe.errorCode : null) };

  if (signal?.aborted) {
    const timeout = objectField(signal.reason, "name") === "TimeoutError";
    return new DirectYoutubeVideoError(timeout ? "timeout" : "aborted", timeout ? "timeout" : "aborted", receivedBytes, declaredBytes, fields);
  }
  if (error instanceof FfmpegTimeoutError || safe.errorType === "timeout") {
    return new DirectYoutubeVideoError(error instanceof FfmpegTimeoutError ? "mux_timeout" : "timeout", "timeout", receivedBytes, declaredBytes, fields);
  }
  if (safe.errorType === "aborted") {
    return new DirectYoutubeVideoError("aborted", "aborted", receivedBytes, declaredBytes, fields);
  }
  if (error instanceof FfmpegError) {
    return new DirectYoutubeVideoError("mux_failed", "provider", receivedBytes, declaredBytes, fields);
  }
  if (code && code !== "REQUEST_FAILED") {
    return new DirectYoutubeVideoError(reasonForYtdlCode(code), code === "INVALID_URL" ? "validation" : "provider", receivedBytes, declaredBytes, fields);
  }
  if (safe.errorName === "TypeError" || code === "REQUEST_FAILED" || safe.errorType === "network") {
    return new DirectYoutubeVideoError("network_error", "network", receivedBytes, declaredBytes, fields);
  }
  return new DirectYoutubeVideoError("direct_download_failed", "unknown", receivedBytes, declaredBytes, fields);
}

function sizeLimitError(receivedBytes: number, declaredBytes: number | null): DirectYoutubeVideoError {
  return new DirectYoutubeVideoError("file_too_large", "size_limit", receivedBytes, declaredBytes);
}

function isMp4H264(format: VideoFormat): boolean {
  const codec = format.videoCodec?.toLowerCase() ?? "";
  return format.container === "mp4" && (
    codec.startsWith("avc1") || codec.startsWith("avc3") || codec.startsWith("h264") || format.itag === 18
  );
}

function isMp4Aac(format: VideoFormat): boolean {
  return format.container === "mp4" && Boolean(format.audioCodec?.toLowerCase().includes("mp4a"));
}

function isUsable(format: VideoFormat): boolean {
  return !format.isLive && !format.isHLS && !format.isDrm && !format.isOtf && (format.height ?? 0) <= MAX_VIDEO_HEIGHT;
}

function estimatedFormatBytes(format: VideoFormat, durationSec: number): number | null {
  if (Number.isSafeInteger(format.contentLength) && (format.contentLength ?? 0) > 0) return format.contentLength!;
  const bitrate = format.averageBitrate ?? format.bitrate;
  const durationMs = format.approxDurationMs ?? (durationSec > 0 ? durationSec * 1000 : 0);
  if (!Number.isFinite(bitrate) || !bitrate || bitrate <= 0 || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  // Five percent headroom covers container indexes and bitrate rounding.
  return Math.ceil((bitrate * durationMs / 8_000) * 1.05);
}

function combinedEstimate(video: number | null, audio?: number | null): number | null {
  if (video === null || (audio !== undefined && audio === null)) return null;
  return video + (audio ?? 0) + (audio === undefined ? 0 : MAX_MUX_HEADROOM_BYTES);
}

function videoRank(a: VideoFormat, b: VideoFormat): number {
  return (b.height ?? 0) - (a.height ?? 0) ||
    (b.averageBitrate ?? b.bitrate ?? 0) - (a.averageBitrate ?? a.bitrate ?? 0) ||
    a.itag - b.itag;
}

function audioChoice(formats: readonly VideoFormat[], quality: Quality): VideoFormat | null {
  try {
    return chooseFormat(formats, {
      quality,
      filter: (format) => format.hasAudio && !format.hasVideo && isMp4Aac(format as VideoFormat),
    });
  } catch {
    return null;
  }
}

/** Deterministic Telegram-safe format planning, exported for focused offline tests. */
export function planDirectYoutubeFormats(
  client: YoutubeDirectClient,
  info: VideoInfo,
  maxBytes = MAX_DOWNLOADER_OUTPUT_BYTES
): DirectYoutubePlan[] {
  const durationSec = info.videoDetails.lengthSeconds;
  const usable = info.formats.filter((format) => isUsable(format));
  const progressive = usable
    .filter((format) => format.hasAudio && format.hasVideo && isMp4H264(format) && isMp4Aac(format))
    .toSorted(videoRank);
  const adaptiveVideos = usable
    .filter((format) => format.hasVideo && !format.hasAudio && isMp4H264(format))
    .toSorted(videoRank);
  const audioFormats = info.formats.filter((format) => !format.isLive && !format.isHLS && !format.isDrm && !format.isOtf);
  const highestAudio = audioChoice(audioFormats, Quality.HighestAudio);
  const lowestAudio = audioChoice(audioFormats, Quality.LowestAudio);

  const fittingProgressive: DirectYoutubePlan[] = [];
  const fittingAdaptive: DirectYoutubePlan[] = [];
  const oversize: DirectYoutubePlan[] = [];

  for (const video of progressive) {
    const estimatedBytes = combinedEstimate(estimatedFormatBytes(video, durationSec));
    const plan: DirectYoutubePlan = {
      mode: "progressive",
      info,
      client,
      video,
      declaredBytes: Number.isSafeInteger(video.contentLength) ? video.contentLength! : null,
      estimatedBytes,
      usesSabr: video.url === undefined,
    };
    if (estimatedBytes === null || estimatedBytes <= maxBytes) fittingProgressive.push(plan);
    else oversize.push(plan);
  }

  const adaptiveAlternatives: DirectYoutubePlan[] = [];
  if (highestAudio) {
    for (const video of adaptiveVideos) {
      const videoBytes = estimatedFormatBytes(video, durationSec);
      const choices = [...new Set([highestAudio, lowestAudio].filter((audio): audio is VideoFormat => Boolean(audio)))];
      let selected: DirectYoutubePlan | null = null;
      let smallest: DirectYoutubePlan | null = null;
      for (const audio of choices) {
        const estimatedBytes = combinedEstimate(videoBytes, estimatedFormatBytes(audio, durationSec));
        const plan: DirectYoutubePlan = {
          mode: "adaptive_mux",
          info,
          client,
          video,
          audio,
          declaredBytes: null,
          estimatedBytes,
          usesSabr: video.url === undefined || audio.url === undefined,
        };
        if (!smallest || (estimatedBytes ?? Number.MAX_SAFE_INTEGER) < (smallest.estimatedBytes ?? Number.MAX_SAFE_INTEGER)) smallest = plan;
        if (estimatedBytes === null || estimatedBytes <= maxBytes) {
          adaptiveAlternatives.push(plan);
          // Keep the existing quality preference for the first plan. A separate
          // smallest-byte alternative is added below for bounded slow-download
          // fallback; low-bitrate audio is not hidden behind the byte cap.
          if (!selected) selected = plan;
        }
      }
      if (selected) fittingAdaptive.push(selected);
      else if (smallest) oversize.push(smallest);
    }
  }

  const adaptivePlans: DirectYoutubePlan[] = [];
  const adaptiveKeys = new Set<string>();
  const addAdaptivePlan = (plan: DirectYoutubePlan) => {
    const key = `${plan.video.itag}:${plan.audio?.itag ?? ""}`;
    if (adaptiveKeys.has(key) || adaptivePlans.length >= MAX_PLANS_PER_MODE) return;
    adaptiveKeys.add(key);
    adaptivePlans.push(plan);
  };
  if (fittingAdaptive[0]) addAdaptivePlan(fittingAdaptive[0]);
  const smallestAlternatives = adaptiveAlternatives.toSorted((a, b) =>
    (a.estimatedBytes ?? Number.MAX_SAFE_INTEGER) - (b.estimatedBytes ?? Number.MAX_SAFE_INTEGER)
  );
  for (const plan of [...smallestAlternatives, ...fittingAdaptive.slice(1)]) addAdaptivePlan(plan);

  const plans = [
    ...fittingProgressive.slice(0, MAX_PLANS_PER_MODE),
    ...adaptivePlans,
  ];
  if (plans.length > 0) return plans;
  // Keep one known-oversize plan so the existing user-facing size error is
  // preserved without downloading a file that cannot be delivered.
  return oversize.toSorted((a, b) => (a.estimatedBytes ?? Number.MAX_SAFE_INTEGER) - (b.estimatedBytes ?? Number.MAX_SAFE_INTEGER)).slice(0, 1);
}

type SessionAttemptFields = Pick<DiagnosticAttempt, "youtubeTransport" | "youtubeAuth">;

function sessionAttemptFields(step: YoutubeSessionStep): SessionAttemptFields {
  return { youtubeTransport: step.transport, youtubeAuth: step.auth };
}

function appendLookupFailure(
  trace: VideoProviderTrace,
  error: unknown,
  signal?: AbortSignal,
  session?: SessionAttemptFields,
  elapsedMs?: number
): void {
  const rawAttempts = objectField(error, "attempts");
  if (Array.isArray(rawAttempts)) {
    for (const raw of rawAttempts.slice(-12)) {
      const client = objectField(raw, "client");
      const step = objectField(raw, "step");
      const code = objectField(raw, "code");
      if (typeof client !== "string" || typeof code !== "string" || !KNOWN_YTDL_CODES.has(code)) continue;
      const failureReason = step === "po-token"
        ? "po_token_failed"
        : step === "solve" || code === "PLAYER_SOLVE_FAILED"
          ? "signature_solve_failed"
          : step === "playability"
            ? `playability_${code.toLowerCase()}`
            : reasonForYtdlCode(code);
      // A cookie-capable client also tries anonymous rungs; record which rung failed.
      const rungFields = session?.youtubeAuth === "cookie"
        ? { ...session, youtubeAuth: objectField(raw, "signedIn") === true ? "cookie" as const : "anonymous" as const }
        : session;
      trace.attempts.push({
        attempt: client,
        status: "failure",
        failureReason,
        errorName: "YtdlError",
        errorCode: code,
        providerErrorCode: code,
        ...rungFields,
      });
    }
  }
  const safe = classifyDirectError(error, 0, null, signal);
  const code = ytdlCode(error);
  trace.attempts.push({
    attempt: "get_info",
    elapsedMs,
    status: code === "NO_FORMAT" ? "empty" : "failure",
    failureReason: safe.failureReason,
    errorName: code ? "YtdlError" : extractSafeError(error).errorName,
    errorCode: safe.code ?? extractSafeError(error).errorCode,
    syscall: extractSafeError(error).syscall,
    ...session,
  });
}

/**
 * Only a proven playability refusal may spend proxy/account identity. Network
 * errors, timeouts, format gaps and metadata rejections never escalate, so a
 * configured session can neither mask them nor multiply their latency.
 */
function escalationTrigger(error: unknown): YoutubeEscalationTrigger | null {
  const code = ytdlCode(error);
  if (code === "BOT_CHECK") return "bot_check";
  if (code === "AGE_RESTRICTED") return "age_restricted";
  if (code && code !== "REQUEST_FAILED") return null;
  const attempts = objectField(error, "attempts");
  if (
    Array.isArray(attempts) && attempts.length > 0 &&
    attempts.every((raw) => objectField(raw, "step") === "playability" && objectField(raw, "code") === "BOT_CHECK")
  ) {
    return "bot_check";
  }
  return null;
}

const TRANSIENT_RELAY_HTTP_STATUS = new Set([403, 408, 425, 429, 500, 502, 503, 504]);

/** A retry cannot turn a deterministic relay identity or format rejection into success. */
function relayHadOnlyTransientFailures(attempts: DiagnosticAttempt[]): boolean {
  return attempts.length > 0 && attempts.every((attempt) => {
    if (!attempt.attempt.startsWith("invidious:") || attempt.status === "success") return false;
    return (attempt.failureReason === "http_error" &&
      typeof attempt.httpStatus === "number" && TRANSIENT_RELAY_HTTP_STATUS.has(attempt.httpStatus)) ||
      attempt.failureReason === "timeout" ||
      attempt.failureReason === "network_error" ||
      attempt.failureReason === "unusable_relay_metadata";
  });
}

interface LookupOutcome {
  info: VideoInfo | null;
  client: YoutubeDirectClient;
  session: SessionAttemptFields | null;
  /** True only when the primary lookup (and every optional rung) refused via BOT_CHECK. */
  botCheck: boolean;
  /** Single shared resolution deadline, reused by any BOT_CHECK-gated relay. */
  deadlineAt: number;
}

async function lookupWithSessionEscalation(
  videoId: string,
  client: YoutubeDirectClient,
  signal: AbortSignal,
  trace: VideoProviderTrace
): Promise<LookupOutcome> {
  const now = nowOverride ?? Date.now;
  const startedAt = now();
  const deadlineAt = startedAt + RESOLUTION_TIMEOUT_MS;
  try {
    return { info: await client.getInfo(videoId, { signal }), client, session: null, botCheck: false, deadlineAt };
  } catch (error) {
    appendLookupFailure(trace, error, signal, undefined, now() - startedAt);
    const config = sessionConfig();
    const primaryTrigger = escalationTrigger(error);
    const trigger = hasYoutubeSession(config) ? primaryTrigger : null;
    if (!trigger) return { info: null, client, session: null, botCheck: primaryTrigger === "bot_check", deadlineAt };

    for (const step of youtubeEscalationSteps(config, trigger)) {
      const fields = sessionAttemptFields(step);
      if (signal.aborted || deadlineAt - now() < MIN_SESSION_ESCALATION_MS) {
        // Optional annotation: keep the real BOT_CHECK as the summary failure.
        trace.attempts.push({
          attempt: `${step.id}_escalation`,
          status: "empty",
          failureReason: "session_budget_exhausted",
          optional: true,
          ...fields,
        });
        break;
      }
      let sessionClient: YoutubeDirectClient;
      try {
        sessionClient = sessionFactoryOverride
          ? sessionFactoryOverride(step, config)
          : createYoutubeSessionClient(step, config, YTDL_REQUEST_TIMEOUT_MS);
      } catch (factoryError) {
        trace.attempts.push({
          attempt: `${step.id}_config`,
          status: "failure",
          failureReason: factoryError instanceof YoutubeSessionConfigError
            ? factoryError.failureReason
            : "session_client_init_failed",
          ...fields,
        });
        break;
      }
      try {
        const info = await sessionClient.getInfo(videoId, { signal });
        // Playability succeeded here: earlier refused identities are history, not
        // the verdict. Keep them visible but optional so a subsequent metadata or
        // format rejection is summarized by its own reason, never as BOT_CHECK.
        for (const attempt of trace.attempts) attempt.optional = true;
        // The winning client stays on the plan so media bytes use the same IP/session.
        return { info, client: sessionClient, session: fields, botCheck: false, deadlineAt };
      } catch (sessionError) {
        appendLookupFailure(trace, sessionError, signal, fields);
        // AUTH_FAILED (rejected cookie) and transport failures stop the chain;
        // any remaining step only applies to a subsequent playability refusal.
        if (!escalationTrigger(sessionError)) break;
      }
    }
    return { info: null, client, session: null, botCheck: primaryTrigger === "bot_check", deadlineAt };
  }
}

export async function resolveDirectYoutubeVideo(
  videoId: string,
  observer?: VideoProviderObserver,
  musicVideoExpectation?: MusicVideoExpectation
): Promise<DirectYoutubeResolution> {
  const trace: VideoProviderTrace = { attempts: [] };
  try {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      trace.attempts.push({ attempt: "validate", status: "empty", failureReason: "invalid_youtube_id" });
      return { plans: [], durationSec: null, trace };
    }
    const client = directClient();
    const signal = AbortSignal.timeout(RESOLUTION_TIMEOUT_MS);
    const lookup = await lookupWithSessionEscalation(videoId, client, signal, trace);
    const deadlineAt = lookup.deadlineAt;
    let info = lookup.info;
    let activeClient = lookup.client;
    let session = lookup.session;
    if (!info) {
      // Strict gate: only an evidenced BOT_CHECK with no playable direct player
      // may reach the zero-secret public relay. Network errors, age gates,
      // metadata/format rejections and developer-mocked clients never do.
      if (!lookup.botCheck || allowInvidiousFallbackOverride === false) {
        return { plans: [], durationSec: null, trace };
      }
      const relay = await resolveInvidiousYoutubeVideo(videoId, {
        signal,
        expectation: musicVideoExpectation,
        deadlineAt,
      });
      // Every relay attempt is optional so a relay outage never masks BOT_CHECK.
      trace.relayDiscovery = relay.discovery;
      trace.attempts.push(...relay.attempts);
      if (relay.resolution) {
        // The relay produced a cross-checked playable player: earlier BOT_CHECKs
        // are now history, exactly like a successful session escalation.
        for (const attempt of trace.attempts) attempt.optional = true;
        info = relay.resolution.info;
        activeClient = relay.resolution.client;
        session = null;
      } else {
        // A transient relay outage (including the observed HTTP 403) must not
        // be the only chance to deliver: YouTube's anonymous responses can
        // change between attempts. This retry is direct, uses a fresh client,
        // stays inside the SAME deadline, and never opens the relay gate again.
        // Deterministic identity/format errors are never retried here.
        const now = nowOverride ?? Date.now;
        const canRetry = relayHadOnlyTransientFailures(relay.attempts) &&
          !signal.aborted && deadlineAt - now() >= MIN_ANONYMOUS_RETRY_MS &&
          (!clientOverride || anonymousRetryFactoryOverride);
        if (!canRetry) {
          const reason = !relayHadOnlyTransientFailures(relay.attempts) ? "relay_not_transient"
            : signal.aborted ? "resolution_aborted"
            : deadlineAt - now() < MIN_ANONYMOUS_RETRY_MS ? "retry_budget_exhausted"
            : "retry_disabled_for_test_client";
          trace.attempts.push({ attempt: "anonymous_retry_skipped", status: "empty", failureReason: reason, optional: true,
            budgetMsAtStart: Math.max(0, Math.floor(deadlineAt - now())) });
          return { plans: [], durationSec: null, trace };
        }
        const startedAt = now();
        const retryStart = trace.attempts.length;
        const retrySignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(Math.min(ANONYMOUS_RETRY_TIMEOUT_MS, deadlineAt - now())),
        ]);
        try {
          const retryClient = anonymousRetryFactoryOverride?.() ?? new Ytdl({
            clients: ANONYMOUS_YOUTUBE_CLIENTS,
            timeoutMs: YTDL_REQUEST_TIMEOUT_MS,
          });
          const retryInfo = await retryClient.getInfo(videoId, { signal: retrySignal });
          // The direct response still goes through the SAME ID, selected title,
          // independent duration, format, byte, mux and packet checks below.
          for (const attempt of trace.attempts) attempt.optional = true;
          trace.attempts.push({ attempt: "anonymous_retry", status: "success", elapsedMs: now() - startedAt, optional: true });
          info = retryInfo;
          activeClient = retryClient;
          session = null;
        } catch (error) {
          appendLookupFailure(trace, error, retrySignal);
          for (const attempt of trace.attempts.slice(retryStart)) attempt.optional = true;
          trace.attempts.push({ attempt: "anonymous_retry", status: "failure", failureReason: "anonymous_retry_failed", elapsedMs: now() - startedAt, optional: true });
          return { plans: [], durationSec: null, trace };
        }
      }
    }

    const rawDurationSec = Number(info.videoDetails.lengthSeconds);
    const durationSec = Number.isFinite(rawDurationSec) && rawDurationSec > 0 ? rawDurationSec : null;
    if (musicVideoExpectation) {
      const details = info.videoDetails;
      const candidateFailure = validateMusicVideoCandidate({
        id: details.id,
        title: details.title,
        channelName: details.author?.name,
        channelVerified: details.author?.verified,
        durationSec: details.lengthSeconds,
        live: details.isLive,
      }, musicVideoExpectation);
      const selectedDurationMismatch = musicVideoExpectation.selectedDurationSec !== undefined &&
        !isCompleteMusicVideoDuration(details.lengthSeconds, musicVideoExpectation.selectedDurationSec);
      const selectedTitle = normalizeIdentityText(musicVideoExpectation.selectedYoutubeTitle);
      const titleMismatch = Boolean(selectedTitle) && normalizeIdentityText(details.title) !== selectedTitle;
      const metadataFailure = details.id !== videoId
        ? "youtube_id_mismatch"
        : candidateFailure ?? (titleMismatch ? "player_title_mismatch" : selectedDurationMismatch ? "player_duration_mismatch" : null);
      if (metadataFailure) {
        trace.attempts.push({
          attempt: "player_metadata_validation",
          status: "empty",
          failureReason: metadataFailure,
          playabilityStatus: "OK",
          streamingDataPresent: info.formats.length > 0 || Boolean(info.sabr),
          ...session,
        });
        return { plans: [], durationSec, trace };
      }
    }

    const formatsCount = info.formats.filter((format) => format.hasAudio && format.hasVideo).length;
    const adaptiveFormatsCount = info.formats.filter((format) => format.hasAudio !== format.hasVideo).length;
    const plans = planDirectYoutubeFormats(activeClient, info);
    const hasCompatibleVideo = info.formats.some((format) => isUsable(format) && format.hasVideo && isMp4H264(format));
    const failureReason = !hasCompatibleVideo
      ? "no_compatible_mp4_format"
      : plans.length > 0
        ? null
        : adaptiveFormatsCount > 0
          ? "missing_compatible_audio"
          : "no_progressive_or_adaptive_plan";
    trace.attempts.push({
      attempt: info.client,
      status: plans.length > 0 ? "success" : "empty",
      failureReason,
      playabilityStatus: "OK",
      streamingDataPresent: info.formats.length > 0 || Boolean(info.sabr),
      formatsCount,
      adaptiveFormatsCount,
      ...session,
    });
    return { plans, durationSec, trace };
  } catch (error) {
    appendLookupFailure(trace, error);
    return { plans: [], durationSec: null, trace };
  } finally {
    notifyDiagnostic(observer, trace);
  }
}

async function collectProgressive(
  stream: Readable,
  maxBytes: number,
  onBytes: (total: number) => void
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    if (buffer.length === 0) continue;
    total += buffer.length;
    onBytes(total);
    if (total > maxBytes) throw sizeLimitError(total, null);
    chunks.push(buffer);
  }
  if (total === 0) throw new DirectYoutubeVideoError("empty_response", "validation", 0, null);
  return Buffer.concat(chunks, total);
}

async function writeLimitedStream(
  stream: Readable,
  path: string,
  maxBytes: number,
  accounting: { receivedBytes: number },
  declaredBytes: number | null
): Promise<void> {
  let streamBytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      streamBytes += chunk.length;
      accounting.receivedBytes += chunk.length;
      if (accounting.receivedBytes > maxBytes) callback(sizeLimitError(accounting.receivedBytes, null));
      else callback(null, chunk);
    },
  });
  await pipeline(stream, limiter, createWriteStream(path));
  if (declaredBytes !== null && streamBytes !== declaredBytes) {
    throw new DirectYoutubeVideoError(
      "incomplete_download",
      "validation",
      accounting.receivedBytes,
      declaredBytes
    );
  }
}

export async function downloadDirectYoutubePlan(
  plan: DirectYoutubePlan,
  maxBytes = MAX_DOWNLOADER_OUTPUT_BYTES,
  parentSignal?: AbortSignal
): Promise<{ buffer: Buffer; receivedBytes: number }> {
  // All fallback plans share one budget so retries cannot exceed the webhook window.
  const signal = parentSignal ?? AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const accounting = { receivedBytes: 0 };
  try {
    signal.throwIfAborted();
    if (plan.estimatedBytes !== null && plan.estimatedBytes > maxBytes) {
      throw sizeLimitError(0, plan.declaredBytes);
    }
    if (plan.mode === "progressive") {
      const stream = plan.client.download(plan.info, {
        format: plan.video,
        signal,
        highWaterMark: 1024 * 1024,
      });
      const buffer = await collectProgressive(stream, maxBytes, (total) => { accounting.receivedBytes = total; });
      if (plan.declaredBytes !== null && accounting.receivedBytes !== plan.declaredBytes) {
        throw new DirectYoutubeVideoError(
          "incomplete_download",
          "validation",
          accounting.receivedBytes,
          plan.declaredBytes
        );
      }
      return { buffer, receivedBytes: accounting.receivedBytes };
    }
    if (!plan.audio) throw new DirectYoutubeVideoError("missing_compatible_audio", "validation", 0, null);

    const directory = await mkdtemp(join(tmpdir(), "spotify-mv-direct-"));
    try {
      const videoPath = join(directory, "video.mp4");
      const audioPath = join(directory, "audio.m4a");
      const outputPath = join(directory, "output.mp4");
      const pairController = new AbortController();
      const pairSignal = AbortSignal.any([signal, pairController.signal]);
      const downloads = [
        writeLimitedStream(plan.client.download(plan.info, {
          format: plan.video,
          signal: pairSignal,
          highWaterMark: 1024 * 1024,
        }), videoPath, maxBytes, accounting,
        Number.isSafeInteger(plan.video.contentLength) ? plan.video.contentLength! : null),
        writeLimitedStream(plan.client.download(plan.info, {
          format: plan.audio,
          signal: pairSignal,
          highWaterMark: 512 * 1024,
        }), audioPath, maxBytes, accounting,
        Number.isSafeInteger(plan.audio.contentLength) ? plan.audio.contentLength! : null),
      ];
      try {
        await Promise.all(downloads);
      } catch (error) {
        pairController.abort(error);
        await Promise.allSettled(downloads);
        throw error;
      }
      if (accounting.receivedBytes === 0) {
        throw new DirectYoutubeVideoError("empty_response", "validation", 0, null);
      }
      signal.throwIfAborted();
      await (muxOverride ?? defaultMux)({ videoPath, audioPath, outputPath }, { timeoutMs: MUX_TIMEOUT_MS, signal });
      const outputStat = await stat(outputPath);
      if (outputStat.size > maxBytes) throw sizeLimitError(accounting.receivedBytes, null);
      if (outputStat.size === 0) throw new DirectYoutubeVideoError("empty_mux_output", "validation", accounting.receivedBytes, null);
      return { buffer: await readFile(outputPath), receivedBytes: accounting.receivedBytes };
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  } catch (error) {
    throw classifyDirectError(error, accounting.receivedBytes, plan.declaredBytes, signal);
  }
}
