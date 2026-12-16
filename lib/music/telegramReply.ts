import { GrammyError, HttpError, type Context } from "grammy";

/**
 * grammY's Node typings import AbortSignal from the `abort-controller` shim,
 * while the runtime accepts any duck-typed signal (it only listens for the
 * "abort" event). `AbortSignal.timeout` from the platform is therefore valid at
 * runtime and only needs the shim type at the call sites.
 */
type GrammyAbortSignal = NonNullable<Parameters<Context["reply"]>[2]>;

/**
 * Interactive text replies (status and result messages) must never pin a
 * serverless invocation. The Bot client itself has a global timeout (lib/bot.ts),
 * but a stalled status send/edit should fail fast so the real work can proceed
 * with the fallback delivery instead of being killed with the request.
 */
const DEFAULT_TEXT_REPLY_TIMEOUT_MS = 8_000;
const MIN_TEXT_REPLY_TIMEOUT_MS = 50;
const MAX_TEXT_REPLY_TIMEOUT_MS = 30_000;

export function musicTextReplyTimeoutMs(): number {
  const raw = Number(process.env.MUSIC_TEXT_REPLY_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= MIN_TEXT_REPLY_TIMEOUT_MS && raw <= MAX_TEXT_REPLY_TIMEOUT_MS) {
    return Math.round(raw);
  }
  return DEFAULT_TEXT_REPLY_TIMEOUT_MS;
}

/** Per-call abort signal for interactive text sends and edits. */
export function textReplySignal(): GrammyAbortSignal {
  return AbortSignal.timeout(musicTextReplyTimeoutMs()) as unknown as GrammyAbortSignal;
}

/** Safe, log-friendly classification of a failed Bot API call (no message/URL). */
export function telegramErrorFields(error: unknown): Record<string, unknown> {
  const cause =
    error instanceof HttpError && error.error instanceof Error ? error.error.name : undefined;
  return {
    error: error instanceof Error ? error.name : "unknown",
    ...(cause ? { cause } : {}),
    ...(error instanceof GrammyError ? { telegramErrorCode: error.error_code } : {}),
  };
}
