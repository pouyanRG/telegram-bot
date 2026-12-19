import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  classifyFetchError,
  diagnosticElapsedMs,
  extractSafeError,
  hashDiagnosticId,
  responseContentType,
  safeByteCount,
  safeHttpStatus,
  sanitizeDiagnosticAttempt,
  sanitizeMusicVideoSearchQuery,
  type DiagnosticAttempt,
  type DiagnosticStatus,
  type SafeErrorFields,
} from "./spotifyMusicVideoDiagnostics";

/**
 * Structured logging for the music audio path (download/delivery) and Spotify
 * artist lookups.
 *
 * This module reuses the sanitizers, error classifiers and attempt shapes from
 * the Spotify music-video diagnostics module instead of introducing a second
 * logging stack. Every event is one JSON line with a shared `correlationId`
 * per request and is strictly fail-open: a logging failure must never change
 * download, provider-selection or delivery behavior.
 *
 * Raw response bodies, media URLs, Telegram file IDs, tokens, cookies and
 * user-provided query text are never serialized. Identifiers are recorded as
 * SHA-256 hashes and free-form values are not copied into logs.
 */

export type MusicLogLevel = "info" | "warn" | "error";
export type MusicDiagnosticSink = (line: string, level: MusicLogLevel) => void | Promise<void>;

export type MusicEventName =
  | "music_request"
  | "music_resolve"
  | "music_cache"
  | "music_provider"
  | "music_download"
  | "music_prepare_audio"
  | "music_cover"
  | "music_telegram_upload"
  | "music_delivery"
  | "music_metadata"
  | "music_request_summary"
  | "spotify.search"
  | "spotify.access_token"
  | "spotify.artist.lookup"
  | "spotify.artist.tracks"
  | "spotify.artist.request"
  | "spotify.artist.delivery";

export type MusicOutcome = "delivered" | "cache_hit" | "not_found" | "failed" | "timeout" | "completed";

export interface MusicLogInput {
  event: MusicEventName;
  stage: string;
  status: DiagnosticStatus;
  failureReason?: string | null;
  elapsedMs?: number;
  startedAt?: number;
  level?: MusicLogLevel;
  details?: Record<string, unknown>;
}

export interface MusicProviderOutcomeInput {
  provider: string;
  startedAt: number;
  attempts?: DiagnosticAttempt[];
  result?: {
    source?: string;
    qualityLabel?: string;
    fileExtension?: string;
    durationSec?: number;
  } | null;
  failureReason?: string | null;
  details?: Record<string, unknown>;
  stage?: string;
  event?: MusicEventName;
  aggregate?: boolean;
}

const SAFE_REASON_RE = /^[a-z][a-z0-9_.-]{0,95}$/;
const SAFE_STAGE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const SAFE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_ENUM_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const HASH_RE = /^[0-9a-f]{16,64}$/;
const SENSITIVE_KEY_RE = /(?:^|_)(?:token|secret|password|passwd|api_?key|cookie|authorization|credential)$/i;
const RESERVED_ENVELOPE_KEYS = new Set([
  "event",
  "correlationId",
  "stage",
  "status",
  "timestamp",
  "elapsedMs",
  "failureReason",
]);
const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "mp4", "ogg", "webm"]);
const MAX_DETAIL_STRING = 160;

function safeReason(value: unknown, fallback: string | null = null): string | null {
  return typeof value === "string" && SAFE_REASON_RE.test(value) ? value : fallback;
}

function safeStage(value: unknown): string {
  return typeof value === "string" && SAFE_STAGE_RE.test(value) ? value : "unknown";
}

function safeDurationSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 86_400
    ? Math.round(value * 1000) / 1000
    : null;
}

export function safeAudioExtension(value: unknown): string | null {
  return typeof value === "string" && AUDIO_EXTENSIONS.has(value.toLowerCase())
    ? value.toLowerCase()
    : null;
}

// Internal code identifiers (resolver / operation / errorName) are camelCase,
// unlike the lower-case enum values. Allow them only on keys we own, so free
// text from a query or provider body can never ride along as an "identifier".
const IDENTIFIER_KEYS = new Set([
  "operation",
  "resolver",
  "errorName",
  "errorCode",
  "errorType",
  "providerErrorCode",
  "syscall",
  "identifiedBy",
  "resolutionKind",
  "lock",
]);
const SAFE_IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

function sanitizeDetailString(value: string, key: string): string {
  const trimmed = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!trimmed) return "";
  if ((key.endsWith("Hash") || HASH_RE.test(trimmed)) && HASH_RE.test(trimmed)) return trimmed;
  if (SAFE_ENUM_RE.test(trimmed)) return trimmed;
  if (IDENTIFIER_KEYS.has(key) && SAFE_IDENTIFIER_RE.test(trimmed)) return trimmed;
  return sanitizeMusicVideoSearchQuery(trimmed).slice(0, MAX_DETAIL_STRING);
}

function sanitizeDetailValue(value: unknown, key: string, depth = 0): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return sanitizeDetailString(value, key);
  if (depth >= 3) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, 20)
      .map((item) => sanitizeDetailValue(item, key, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 30) break;
      if (!SAFE_KEY_RE.test(childKey)) continue;
      if (SENSITIVE_KEY_RE.test(childKey) && !childKey.endsWith("Hash") && !childKey.startsWith("has")) continue;
      const sanitized = sanitizeDetailValue(childValue, childKey, depth + 1);
      if (sanitized === undefined) continue;
      out[childKey] = sanitized;
      count++;
    }
    return out;
  }
  return undefined;
}

function sanitizeDetails(details: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!details) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (RESERVED_ENVELOPE_KEYS.has(key)) continue;
    if (!SAFE_KEY_RE.test(key)) continue;
    if (SENSITIVE_KEY_RE.test(key) && !key.endsWith("Hash") && !key.startsWith("has")) continue;
    const sanitized = sanitizeDetailValue(value, key);
    if (sanitized === undefined) continue;
    out[key] = sanitized;
  }
  return out;
}

function defaultLevel(status: DiagnosticStatus): MusicLogLevel {
  return status === "failure" || status === "invalid" || status === "partial_failure" ? "warn" : "info";
}

function defaultSink(line: string, level: MusicLogLevel): void {
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}

/** Safe scalar error fields; never includes error.message or stack. */
export function errorFieldsOf(error: unknown, fallbackReason = "unexpected_error"): SafeErrorFields {
  return extractSafeError(error, fallbackReason);
}

export function safeFetchErrorFields(
  error: unknown,
  signal?: AbortSignal
): SafeErrorFields {
  const fields = signal ? classifyFetchError(error, signal) : classifyFetchError(error);
  if (!fields.errorName && error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)) {
    // Locally thrown errors (e.g. UserError) are never rethrown to a fetch
    // classifier; keep their class name and refine the reason when safe.
    const name = error.name;
    if (name === "UserError") {
      return { ...fields, errorName: name, errorType: "size_limit", failureReason: "file_too_large" };
    }
    return { ...fields, errorName: name };
  }
  return fields;
}

export function musicErrorAttempt(
  attempt: string,
  error: unknown,
  extra: Partial<DiagnosticAttempt> = {}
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
    ...extra,
  };
}

export function musicHttpAttempt(
  attempt: string,
  response: Response,
  failureReason = "http_error",
  extra: Partial<DiagnosticAttempt> = {}
): DiagnosticAttempt {
  return {
    attempt,
    status: "failure",
    failureReason,
    httpStatus: safeHttpStatus(response.status),
    contentType: responseContentType(response),
    ...extra,
  };
}

export function sanitizeAttempts(attempts: DiagnosticAttempt[] | undefined): Record<string, unknown>[] {
  return (attempts ?? []).map(sanitizeDiagnosticAttempt);
}

function summarizeAttemptFailure(attempts: DiagnosticAttempt[]): DiagnosticAttempt | undefined {
  return [...attempts].reverse().find((attempt) => !attempt.optional && attempt.status === "failure");
}

export function hashMusicIdentifier(value: string | null | undefined): string | null {
  return hashDiagnosticId(value);
}

export class MusicRequestDiagnostics {
  readonly correlationId: string;
  readonly startedAt: number;
  private readonly sink: MusicDiagnosticSink;
  private summaryEmitted = false;
  private currentStage = "request";
  private lastFailureReason: string | null = null;
  private providersAttempted = 0;
  private providersSucceeded = 0;
  private providersFailed = 0;
  private cacheHits = 0;
  private uploadAttempts = 0;
  private uploadsSucceeded = 0;
  private preparedAudio: { format: string | null; bytes: number | null; streamed: boolean } | null = null;
  private delivery: Record<string, unknown> | null = null;

  constructor(options: { correlationId?: string; sink?: MusicDiagnosticSink; startedAt?: number } = {}) {
    this.correlationId = options.correlationId ?? randomUUID();
    this.startedAt = options.startedAt ?? Date.now();
    this.sink = options.sink ?? defaultSink;
  }

  get lastObservedFailureReason(): string | null {
    return this.lastFailureReason;
  }

  setStage(stage: string): void {
    try {
      this.currentStage = safeStage(stage);
    } catch {
      // Logging must stay fail-open.
    }
  }

  recordPreparedAudio(info: { format?: string | null; bytes?: number | null; streamed?: boolean }): void {
    try {
      this.preparedAudio = {
        format: safeAudioExtension(info.format),
        bytes: safeByteCount(info.bytes),
        streamed: Boolean(info.streamed),
      };
    } catch {
      // ignore
    }
  }

  recordDelivery(info: {
    cached: boolean;
    source?: string | null;
    format?: string | null;
    fileSizeBytes?: number | null;
    mediaDurationSec?: number | null;
    fileIdHash?: string | null;
    qualityLabel?: string | null;
    attemptIndex?: number | null;
  }): void {
    try {
      const format =
        safeAudioExtension(info.format) ??
        (info.cached ? safeAudioExtension(this.preparedAudio?.format) : this.preparedAudio?.format ?? null);
      const fileSizeBytes =
        safeByteCount(info.fileSizeBytes) ??
        (info.cached ? null : safeByteCount(this.preparedAudio?.bytes));
      this.delivery = {
        cached: Boolean(info.cached),
        source: typeof info.source === "string" ? info.source : null,
        format,
        fileSizeBytes,
        streamed: info.cached ? false : Boolean(this.preparedAudio?.streamed),
        mediaDurationSec: safeDurationSeconds(info.mediaDurationSec),
        fileIdHash: info.fileIdHash ?? null,
        hasFileId: Boolean(info.fileIdHash),
        qualityLabel: info.qualityLabel ?? null,
        attemptIndex: typeof info.attemptIndex === "number" ? info.attemptIndex : null,
      };
    } catch {
      // ignore
    }
  }

  emit(input: MusicLogInput): void {
    try {
      const isSummary = input.event === "music_request_summary";
      if (!isSummary) this.currentStage = safeStage(input.stage);

      const failureReason = safeReason(input.failureReason ?? null);
      const isTerminalOutcome =
        (input.event === "music_resolve" && input.stage === "resolve_result") ||
        input.event === "music_delivery";
      if (isTerminalOutcome) {
        // A provider failure can be followed by a valid fallback, and an
        // intermediate empty stage can be followed by the final resolution.
        // Terminal outcome events therefore replace (or clear) the earlier
        // observation instead of leaving a stale provider reason in summary.
        this.lastFailureReason = failureReason;
      } else if (failureReason && defaultLevel(input.status) !== "info") {
        this.lastFailureReason = failureReason;
      }

      if (input.event === "music_provider" && input.stage === "provider_resolution") {
        const aggregate = input.details?.aggregate === true;
        if (!aggregate && typeof input.details?.provider === "string") {
          this.providersAttempted += 1;
          if (input.status === "success") this.providersSucceeded += 1;
          else if (input.status === "failure") this.providersFailed += 1;
        }
      }
      if (input.event === "music_cache" && input.status === "hit") this.cacheHits += 1;

      const elapsedMs =
        typeof input.elapsedMs === "number"
          ? input.elapsedMs
          : input.startedAt !== undefined
            ? diagnosticElapsedMs(input.startedAt)
            : 0;

      const payload: Record<string, unknown> = {
        event: input.event,
        correlationId: this.correlationId,
        stage: safeStage(input.stage),
        status: input.status,
        timestamp: new Date().toISOString(),
        elapsedMs: Math.max(0, Math.round(Number.isFinite(elapsedMs) ? elapsedMs : 0)),
        failureReason,
        ...sanitizeDetails(input.details),
      };

      const level = input.level ?? defaultLevel(input.status);
      const line = JSON.stringify(payload);
      const pending = this.sink(line, level);
      if (pending && typeof pending.then === "function") {
        void Promise.resolve(pending).catch(() => {});
      }
    } catch {
      // JSON serialization, sanitization and log sinks are strictly fail-open.
    }
  }

  finishIfPending(
    outcome: MusicOutcome,
    failureReason: string | null = null,
    details: Record<string, unknown> = {}
  ): void {
    if (this.summaryEmitted) return;
    this.finish(outcome, failureReason, details);
  }

  finish(
    outcome: MusicOutcome,
    failureReason: string | null = null,
    details: Record<string, unknown> = {}
  ): void {
    if (this.summaryEmitted) return;
    this.summaryEmitted = true;
    const status: DiagnosticStatus =
      outcome === "delivered" || outcome === "cache_hit" || outcome === "completed"
        ? "success"
        : outcome === "not_found"
          ? "empty"
          : "failure";
    const finalStage = this.currentStage;
    const observedFailure = this.lastFailureReason;
    this.emit({
      event: "music_request_summary",
      stage: "summary",
      status,
      failureReason: failureReason ?? (status === "success" ? null : observedFailure),
      elapsedMs: diagnosticElapsedMs(this.startedAt),
      level: outcome === "failed" || outcome === "timeout" ? "warn" : "info",
      details: {
        outcome,
        finalStage,
        lastObservedFailureReason: observedFailure,
        providersAttempted: this.providersAttempted,
        providersSucceeded: this.providersSucceeded,
        providersFailed: this.providersFailed,
        cacheHits: this.cacheHits,
        uploadAttempts: this.uploadAttempts,
        uploadsSucceeded: this.uploadsSucceeded,
        delivery: this.delivery,
        ...details,
      },
    });
  }
}

const musicDiagnosticsStorage = new AsyncLocalStorage<MusicRequestDiagnostics>();

export function activeMusicDiagnostics(): MusicRequestDiagnostics | null {
  return musicDiagnosticsStorage.getStore() ?? null;
}

/**
 * Ensures every event emitted by one provider call shares a correlationId even
 * when the provider is invoked outside an HTTP request (tests, scripts). No
 * request/summary envelope is produced; that belongs to the handler scope.
 */
export function runWithMusicDiagnosticScope<T>(
  work: (diagnostics: MusicRequestDiagnostics) => Promise<T> | T
): Promise<T> {
  const active = musicDiagnosticsStorage.getStore();
  if (active) return Promise.resolve().then(() => work(active));
  const diagnostics = new MusicRequestDiagnostics();
  return musicDiagnosticsStorage.run(diagnostics, () => Promise.resolve().then(() => work(diagnostics)));
}

export function withinMusicScope<T>(work: () => Promise<T> | T): Promise<T> {
  return runWithMusicDiagnosticScope(() => work());
}

export function currentMusicCorrelationId(): string | null {
  return musicDiagnosticsStorage.getStore()?.correlationId ?? null;
}

/**
 * Binds a shared correlationId to the current async request. Nested calls reuse
 * the active diagnostics; only the outermost scope emits a request summary.
 */
export function runWithMusicDiagnostics<T>(
  work: (diagnostics: MusicRequestDiagnostics) => Promise<T> | T,
  options: {
    route?: string;
    summarize?: boolean;
    correlationId?: string;
    sink?: MusicDiagnosticSink;
  } = {}
): Promise<T> {
  const active = musicDiagnosticsStorage.getStore();
  if (active) {
    if (options.route) active.setStage("request");
    return Promise.resolve().then(() => work(active));
  }

  const diagnostics = new MusicRequestDiagnostics({
    correlationId: options.correlationId,
    sink: options.sink,
  });
  return musicDiagnosticsStorage.run(diagnostics, async () => {
    diagnostics.emit({
      event: "music_request",
      stage: "request",
      status: "success",
      details: { phase: "started", route: options.route ?? "music" },
    });
    try {
      return await work(diagnostics);
    } catch (error) {
      const safe = extractSafeError(error, "music_operation_failed");
      diagnostics.emit({
        event: "music_request",
        stage: "request",
        status: "failure",
        level: "error",
        failureReason: safe.failureReason,
        details: { phase: "threw", ...errorFieldsOf(error, "music_operation_failed") },
      });
      diagnostics.finish("failed", safe.failureReason, { thrown: true });
      throw error;
    } finally {
      if (options.summarize !== false) diagnostics.finishIfPending("completed");
    }
  });
}

export function emitMusicEvent(input: MusicLogInput): void {
  const active = musicDiagnosticsStorage.getStore();
  if (active) {
    active.emit(input);
    return;
  }
  // Standalone provider/test calls have no request scope; keep them structured
  // with a per-event correlationId instead of dropping the diagnostic.
  try {
    new MusicRequestDiagnostics().emit(input);
  } catch {
    // fail-open
  }
}

export function emitMusicFailure(input: {
  event: MusicEventName;
  stage: string;
  error?: unknown;
  failureReason?: string | null;
  signal?: AbortSignal;
  level?: MusicLogLevel;
  startedAt?: number;
  elapsedMs?: number;
  details?: Record<string, unknown>;
}): void {
  const errorFields: Partial<Record<string, unknown>> & { failureReason?: string } =
    input.error !== undefined
      ? input.signal !== undefined
        ? { ...safeFetchErrorFields(input.error, input.signal) }
        : { ...errorFieldsOf(input.error, input.failureReason ?? "unexpected_error") }
      : {};
  const failureReason =
    input.failureReason ??
    (typeof errorFields.failureReason === "string" ? errorFields.failureReason : "unexpected_error");
  emitMusicEvent({
    event: input.event,
    stage: input.stage,
    status: "failure",
    failureReason,
    level: input.level ?? "warn",
    startedAt: input.startedAt,
    elapsedMs: input.elapsedMs,
    details: { ...input.details, ...errorFields },
  });
}

export function emitProviderOutcome(input: MusicProviderOutcomeInput): void {
  const aggregate = input.aggregate === true;
  const attempts = input.attempts ?? [];
  // Aggregates (e.g. the secondary YouTube waterfall) report their own outcome
  // and must not be downgraded by a single optional inner provider attempt.
  const failedAttempt = aggregate ? undefined : summarizeAttemptFailure(attempts);
  const result = input.result ?? null;
  let status: DiagnosticStatus;
  let failureReason: string | null;
  if (result) {
    status = "success";
    failureReason = null;
  } else if (failedAttempt) {
    status = "failure";
    failureReason = safeReason(input.failureReason ?? failedAttempt.failureReason, "provider_failed");
  } else {
    status = "empty";
    failureReason = safeReason(input.failureReason, "no_result");
  }
  emitMusicEvent({
    event: input.event ?? "music_provider",
    stage: input.stage ?? "provider_resolution",
    status,
    failureReason,
    startedAt: input.startedAt,
    details: {
      provider: input.provider,
      aggregate: input.aggregate === true ? true : undefined,
      source: result?.source ?? null,
      qualityLabel: result?.qualityLabel ?? null,
      fileExtension: safeAudioExtension(result?.fileExtension),
      durationSec: safeDurationSeconds(result?.durationSec),
      attempts: sanitizeAttempts(attempts),
      ...input.details,
    },
  });
}

export function fileIdHash(fileId: string | null | undefined): string | null {
  return hashMusicIdentifier(fileId);
}
