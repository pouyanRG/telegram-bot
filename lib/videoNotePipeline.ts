import { join } from "node:path";
import { and, eq, lt, sql } from "drizzle-orm";
import { getDb } from "./db";
import { cache, mediaJobs } from "./schema";
import { missingMediaJobs } from "./mediaJobsOptional";
import { createDeadline, stepTimeout, type Deadline } from "./mediaBudget";
import { buildVideoNoteFromFile, VIDEO_NOTE, withTempDir, writeInput } from "./videoNote";
import { probeMedia, type MediaInfo } from "./mediaProbe";
import { FfmpegError, FfmpegTimeoutError } from "./ffmpeg";
import { MediaBudgetError } from "./mediaBudget";
import { UserError } from "./errors";
import { downloadTelegramFile, type FileApi as TelegramFileApi } from "./telegramFile";

export type FileApi = TelegramFileApi;

type DownloadFn = (
  api: FileApi,
  fileId: string,
  maxBytes: number,
  timeoutMs?: number
) => Promise<Buffer>;

/**
 * خط لولهٔ Video Note، مستقل از تلگرام:
 *   ۱) قفل ضدتکرار روی پیام (یک job برای هر پیام)
 *   ۲) دانلود با سقف حجم
 *   ۳) FFprobe (یک بار) برای اعتبارسنجی مدت/رزولوشن/صدا/کدک
 *   ۴) تبدیل یک‌مرحله‌ای با بودجهٔ زمانی
 *   ۵) تحویل و آزادسازی قفل
 *
 * تمام مراحل با یک «بودجه» کار می‌کنند تا FFmpeg هرگز بیشتر از عمر تابع Vercel
 * وقت نگیرد و پیام وضعیت همیشه به پایان برسد.
 */

export const MEDIA_BUDGET = {
  /**
   * عمر کل کار. زنجیرهٔ بودجه‌ها:
   *   maxDuration=60s (Vercel) > webhookCallback=55s > این بودجه=48s
   * یعنی FFmpeg همیشه قبل از پایان تابع متوقف می‌شود و پیام وضعیت می‌رسد.
   */
  totalMs: 48_000,
  downloadMs: 12_000,
  probeMs: 8_000,
  /** حاشیهٔ لازم برای تحویل فایل و پیام پایانی */
  deliverReserveMs: 6_000,
  leaseMs: 90_000,
} as const;

export type SendPayload = {
  filePath: string;
  thumbnail: Buffer | null;
  lengthSec: number;
};

export type PipelineDeps = {
  api: FileApi;
  /** پیام وضعیت؛ هر دو متد همان پیام را ویرایش می‌کنند */
  status: {
    update: (text: string) => Promise<void>;
    finish: (text: string) => Promise<void>;
  };
  download?: DownloadFn;
  convert?: (input: {
    inputPath: string;
    workDir: string;
    deadline: Deadline;
    signal?: AbortSignal;
    info?: MediaInfo;
    onAttempt?: (attempt: number) => Promise<void> | void;
  }) => ReturnType<typeof buildVideoNoteFromFile>;
  send?: (payload: SendPayload) => Promise<void>;
  /** اعلام تلاش دوباره با فشرده‌سازی بیشتر */
  onRetry?: (attempt: number) => Promise<void> | void;
};

export type PipelineInput = {
  fileId: string;
  chatId: number;
  messageId: number;
  userId: number;
  deadline?: Deadline;
  signal?: AbortSignal;
};

export type PipelineFailureReason = "duplicate" | "user" | "budget" | "ffmpeg" | "io" | "telegram";

export type PipelineTiming = {
  downloadMs: number;
  probeMs: number;
  ffmpegMs: number;
  thumbMs: number;
  sendMs: number;
  attempts: number;
  inputBytes: number;
};

export type PipelineResult =
  | { ok: true; bytes: number; elapsedMs: number; info: MediaInfo | null; timing: PipelineTiming }
  | { ok: false; reason: PipelineFailureReason; message: string; elapsedMs: number; timing: PipelineTiming };

// ---------- قفل پایدار (Postgres) ----------

function isDuplicateError(error: unknown) {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code === "23505" || e?.cause?.code === "23505";
}

/** ثبت job؛ اگر همین پیام قبلاً پردازش شده true برنمی‌گردد (ضد تکرار وبهوک) */
export async function claimMediaJob(input: {
  chatId: number;
  messageId: number;
  userId: number;
  kind: string;
}): Promise<boolean> {
  try {
    await getDb().insert(mediaJobs).values({
      userId: input.userId,
      chatId: input.chatId,
      messageId: input.messageId,
      kind: input.kind,
      status: "processing",
      expiresAt: sql`now() + (${MEDIA_BUDGET.leaseMs} * interval '1 millisecond')`,
    });
    return true;
  } catch (error) {
    if (isDuplicateError(error)) return false;
    if (missingMediaJobs(error)) {
      // Reuse the existing cache primary key as a distributed atomic lease.
      // Keep it until expiry even after completion: a late worker can never
      // release a newer worker's lock. No schema change or Redis is required.
      const key = `media_job_lock:${input.chatId}:${input.messageId}`;
      try {
        const rows = await getDb().insert(cache)
          .values({ key, data: { kind: input.kind }, updatedAt: sql`now()` })
          .onConflictDoUpdate({
            target: cache.key,
            set: { data: { kind: input.kind }, updatedAt: sql`now()` },
            setWhere: sql`${cache.updatedAt} < now() - (${MEDIA_BUDGET.leaseMs} * interval '1 millisecond')`,
          }).returning({ key: cache.key });
        return rows.length === 1;
      } catch (lockError) {
        console.error("media job fallback lock failed:", lockError instanceof Error ? lockError.message : "unknown");
        return false; // No distributed lock means no conversion, not double processing.
      }
    }
    console.error("media job claim failed:", error instanceof Error ? error.message : "unknown");
    return false; // Without a durable lock, do not start duplicate processing.
  }
}

/** پایان کار؛ فقط ردیف همین پیام به‌روز می‌شود */
export async function releaseMediaJob(input: {
  chatId: number;
  messageId: number;
  status: "done" | "failed";
  durationMs?: number;
}): Promise<void> {
  try {
    await getDb()
      .update(mediaJobs)
      .set({ status: input.status, finishedAt: new Date(), durationMs: input.durationMs ?? null })
      .where(and(eq(mediaJobs.chatId, input.chatId), eq(mediaJobs.messageId, input.messageId)));
  } catch (error) {
    if (missingMediaJobs(error)) return;
    console.error("media job release failed:", error instanceof Error ? error.message : "unknown");
  }
}

/** آزادسازی قفل‌های رهاشده (تابع Vercel وسط کار قطع شده) */
export async function reapStaleMediaJobs(): Promise<void> {
  try {
    await getDb()
      .update(mediaJobs)
      .set({ status: "failed", finishedAt: new Date() })
      .where(and(eq(mediaJobs.status, "processing"), lt(mediaJobs.expiresAt, sql`now()`)));
  } catch (error) {
    if (missingMediaJobs(error)) return;
    console.error("media job reap failed:", error instanceof Error ? error.message : "unknown");
  }
}

// ---------- متن وضعیت ----------

const fmtMb = (bytes: number) => `${(bytes / 1048576).toFixed(1)}MB`;

function fmtDuration(seconds: number | null) {
  if (seconds === null) return "نامشخص";
  if (seconds < 60) return `${Math.round(seconds)} ثانیه`;
  return `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;
}

export const STATUS = {
  received: () => "📥 ویدیو دریافت شد.\n🔍 در حال بررسی فایل…",
  probed: (info: MediaInfo) =>
    [
      "🔍 فایل بررسی شد:",
      `⏱ ${fmtDuration(info.durationSec)} • 🖼 ${info.displayWidth}×${info.displayHeight} • ${info.hasAudio ? "🎧 با صدا" : "🔇 بدون صدا"}`,
      "🎬 در حال تبدیل…",
    ].join("\n"),
  converting: () => "🎬 در حال تبدیل…",
  retrying: (attempt: number) =>
    `🎛 خروجی از ۱۰ مگابایت بیشتر شد؛ فشرده‌سازی بیشتر (مرحلهٔ ${attempt})…`,
  sending: (bytes: number) => `📤 تبدیل تمام شد (${fmtMb(bytes)}).\nدر حال ارسال…`,
  done: (bytes: number) => `✅ ویدیو مسیج آماده شد (${fmtMb(bytes)}).`,
  expired: (seconds: number) =>
    `⏳ زمان پردازش به پایان رسید (${seconds} ثانیه).\nویدیوی کوتاه‌تری بفرست یا دوباره امتحان کن.`,
} as const;

// ---------- خط لوله ----------

/** فایل‌های ناسازگار قبل از پردازش سنگین تشخیص داده می‌شوند */
export function assertPlayable(info: MediaInfo): void {
  if (info.isImage || !info.videoCodec) {
    throw new UserError("🎬 این فایل ویدیو نیست؛ خود ویدیو رو بفرست.");
  }
  if (!info.displayWidth || !info.displayHeight) {
    throw new UserError("🚫 ابعاد این ویدیو مشخص نشد؛ فایل خراب به نظر می‌رسد.");
  }
}

function isUserError(error: unknown): error is Error {
  return error instanceof UserError || (error instanceof Error && error.name === "UserError");
}

/** خطای Bot API (GrammyError یا شبیه آن) */
function telegramErrorCode(error: unknown): number | null {
  const code = (error as { error_code?: unknown } | null)?.error_code;
  return typeof code === "number" ? code : null;
}

function classify(error: unknown): PipelineFailureReason {
  if (isUserError(error)) return "user";
  if (error instanceof MediaBudgetError || error instanceof FfmpegTimeoutError) return "budget";
  // باندل‌های مختلف ممکن است کلاس یکدیگر را نشناسند؛ نام هم بررسی می‌شود
  if (error instanceof FfmpegError || (error instanceof Error && /Ffmpeg/i.test(error.name))) return "ffmpeg";
  if (telegramErrorCode(error) !== null) return "telegram";
  if (error instanceof Error && /telegram|fetch|ENOENT|EACCES|write/i.test(error.message)) return "io";
  return "io";
}

/** متن کاربرپسند برای خطاهای Bot API (همان رفتار نسخهٔ قبلی) */
function telegramFailureMessage(code: number): string {
  if (code === 413) return "📦 خروجی از حد مجاز تلگرام بزرگ‌تر شد.\nیه ویدیوی کوتاه‌تر بفرست.";
  if (code === 400) return "🚫 تلگرام این فایل رو نپذیرفت؛ یه فایل دیگه رو امتحان کن.";
  if (code === 403) return "🚫 ربات اجازهٔ ارسال به این گفتگو رو نداره.";
  return GENERIC_FAILURE;
}

export const GENERIC_FAILURE =
  "😕 تبدیل انجام نشد.\nاگر مشکل ادامه داشت، یه ویدیوی کوتاه‌تر بفرست.";

export async function runVideoNotePipeline(
  input: PipelineInput,
  deps: PipelineDeps
): Promise<PipelineResult> {
  const startedAt = Date.now();
  const deadline = input.deadline ?? createDeadline(MEDIA_BUDGET.totalMs);
  const elapsed = () => Date.now() - startedAt;
  const download = deps.download ?? downloadTelegramFile;
  let lastInfo: MediaInfo | null = null;
  const timing: PipelineTiming = {
    downloadMs: 0, probeMs: 0, ffmpegMs: 0, thumbMs: 0, sendMs: 0, attempts: 0, inputBytes: 0,
  };

  try {
    await deps.status.update(STATUS.received());

    // ۱) دانلود با سقف ۲۰ مگابایت
    const downloadStart = Date.now();
    const bytes = await download(
      deps.api,
      input.fileId,
      VIDEO_NOTE.maxInputBytes,
      stepTimeout(deadline, MEDIA_BUDGET.downloadMs, MEDIA_BUDGET.deliverReserveMs)
    );
    timing.downloadMs = Date.now() - downloadStart;
    timing.inputBytes = bytes.length;

    // ۲) پوشهٔ موقت یکتا؛ حذف در هر شرایطی
    const result = await withTempDir("tg-video-note-", async (dir) => {
      const inputPath = await writeInput(dir, bytes);

      // ۳) FFprobe: یک اجرا برای هر فایل
      const info = await probeMedia(inputPath, {
        timeoutMs: stepTimeout(deadline, MEDIA_BUDGET.probeMs, MEDIA_BUDGET.deliverReserveMs),
        signal: input.signal,
      });
      lastInfo = info;
      assertPlayable(info);
      await deps.status.update(STATUS.probed(info));

      // ۴) تبدیل یک‌مرحله‌ای (با پروفایل پشتیبان فقط در صورت عبور از سقف حجم)
      timing.probeMs = info.probeMs;
      const converted = await (deps.convert ?? buildVideoNoteFromFile)({
        inputPath,
        workDir: dir,
        deadline,
        signal: input.signal,
        info, // همان نتیجهٔ ffprobe؛ اجرای دوباره ممنوع
        onAttempt: (attempt) => (attempt > 1 ? deps.onRetry?.(attempt) : undefined),
      });

      timing.ffmpegMs = converted.ffmpegMs;
      timing.thumbMs = converted.thumbMs;
      timing.attempts = converted.attempts;
      if (!converted.ok) {
        if (converted.overLimit) {
          throw new UserError(
            "📦 خروجی از ۱۰ مگابایت بیشتر شد.\nیه ویدیوی کوتاه‌تر یا کم‌جزئیات‌تر بفرست."
          );
        }
        if (converted.reason === "budget") throw new UserError(STATUS.expired(MEDIA_BUDGET.totalMs / 1000));
        throw new FfmpegError("video note conversion failed", null, "");
      }

      // ۵) تحویل، قبل از حذف فایل موقت
      await deps.status.update(STATUS.sending(converted.bytes));
      if (deps.send) {
        const sendStart = Date.now();
        await deps.send({
          filePath: join(dir, "video-note.mp4"),
          thumbnail: converted.thumbnail,
          lengthSec: converted.lengthSec,
        });
        timing.sendMs = Date.now() - sendStart;
      }
      return converted;
    });

    return { ok: true, bytes: result.bytes, elapsedMs: elapsed(), info: lastInfo, timing };
  } catch (error) {
    const reason = classify(error);
    const code = telegramErrorCode(error);
    // پیام UserError عیناً به کاربر می‌رسد؛ خطای Bot API پیام مخصوص خودش را دارد؛
    // بقیه فقط پیام عمومی (بدون نشت جزئیات)
    const message = isUserError(error)
      ? error.message
      : reason === "telegram" && code !== null
        ? telegramFailureMessage(code)
        : GENERIC_FAILURE;
    return { ok: false, reason, message, elapsedMs: elapsed(), timing };
  }
}
