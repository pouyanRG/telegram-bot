import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { runFfmpeg, FfmpegError, FfmpegTimeoutError } from "./ffmpeg";
import { probeMedia, type MediaInfo } from "./mediaProbe";
import { createDeadline, ensureRoom, remainingMs, stepTimeout, type Deadline } from "./mediaBudget";

/**
 * ساخت ویدیو مسیج (Video Note) تلگرام.
 *
 * قرارداد تلگرام: مربع، حداکثر ۱ دقیقه، ویدئو H.264 + pix_fmt yuv420p داخل MP4
 * و صدای AAC. تلگرام خودش ابعاد را بازمی‌سنجد، پس <b>length</b> اعلامی باید با فایل بخواند.
 *
 * این ماژول عمداً از لایهٔ ربات جدا است تا در تست‌ها بدون تلگرام اجرا شود.
 */

export const VIDEO_NOTE = {
  /** عرض/ارتفاع خروجی؛ ۶۴۰ = کیفیت نمایش بالا با هزینهٔ کم (قرارداد رایج ویدیو مسیج) */
  size: 640,
  /** محدودیت واقعی تلگرام برای Video Note */
  maxDurationSec: 60,
  /** سقف ارسال فایل با Bot API در این پروژه */
  maxOutputBytes: 10 * 1024 * 1024,
  /** سقف دانلود Bot API (فایل بزرگ‌تر حتی دانلود نمی‌شود) */
  maxInputBytes: 20 * 1024 * 1024,
  audioBitrate: "96k",
  audioSampleRate: 48_000,
  /** محدودیت تلگرام برای thumbnail: JPEG زیر ۲۰۰KB و حداکثر ۳۲۰×۳۲۰ */
  thumbnailSize: 320,
  maxThumbnailBytes: 195 * 1024,
} as const;

/** مدت اعلامی به تلگرام؛ همیشه با فایل واقعی می‌خواند و از ۶۰ بیشتر نمی‌شود */
export function videoNoteLengthSeconds(info: Pick<MediaInfo, "durationSec">): number {
  const duration = info.durationSec ?? VIDEO_NOTE.maxDurationSec;
  return Math.max(1, Math.min(VIDEO_NOTE.maxDurationSec, Math.round(duration)));
}

/**
 * تعداد ترد x264.
 * اندازه‌گیری روی ۲ vCPU: دو ترد نسبت به یک ترد ~۱٫۷ برابر سریع‌تر و RAM اضافه ناچیز
 * است؛ بالاتر از ۲ ترد برای ۶۴۰×۶۴۰ سودی ندارد و فقط CPU هدر می‌دهد.
 */
export function encoderThreads(parallelism = availableParallelism()) {
  return Math.max(1, Math.min(2, parallelism));
}

const AUDIO_BPS = 96_000;

/**
 * سقف نرخ بیت ویدئو برای ۶۴۰×۶۴۰@۳۰:
 *  ۱) سقف کیفیت ۱٫۲ Mbps — بیشتر از این در این رزولوشن ارزش دیدنی ندارد
 *  ۲) سقف حجم بر اساس مدت — خروجی در همان پاس اول زیر ۱۰ مگابایت می‌ماند
 * با «CRF سقف‌دار» محتوای ساده کیفیت بالا و محتوای سنگین بیت‌ریت کنترل‌شده می‌گیرد.
 */
const QUALITY_CEILING_BPS = 1_200_000;

export function videoBitrateCap(durationSec: number, maxBytes: number, hasAudio: boolean) {
  const usableBytes = maxBytes * 0.88;
  const sizeCap = (usableBytes * 8) / Math.max(1, durationSec) - (hasAudio ? AUDIO_BPS : 0);
  // کف ۳۰۰ کیلوبیت: پایین‌تر از آن کیفیت غیرقابل‌قبول می‌شود
  return Math.max(300_000, Math.floor(Math.min(QUALITY_CEILING_BPS, sizeCap)));
}

function even(value: number) {
  return Math.max(2, value - (value % 2));
}

/**
 * فیلتر تصویر در یک مرحله (بدون زنجیرهٔ سنگین چندمرحله‌ای):
 *
 * - چرخش متادیتا (ویدیوی دوربین موبایل) صریحاً اعمال می‌شود تا جهت درست باشد
 * - scale + crop + setsar + fps در یک پاس؛ کراپ مرکزی سوژه را حفظ می‌کند
 * - fps فقط وقتی لازم است (>۳۰) اعمال می‌شود؛ افزودن آن به ویدیوی ۳۰fps فقط
 *   هزینهٔ CPU و تکرار فریم است
 */
export function videoNoteFilter(info: MediaInfo): string {
  const target = even(VIDEO_NOTE.size);
  const steps: string[] = [];

  if (info.rotation === 90) steps.push("transpose=clock");
  else if (info.rotation === 180) steps.push("hflip", "vflip");
  else if (info.rotation === 270) steps.push("transpose=cclock");

  steps.push(
    `scale=${target}:${target}:force_original_aspect_ratio=increase:flags=bicubic`,
    `crop=${target}:${target}`,
    "setsar=1"
  );

  if (info.frameRate === null || info.frameRate > 30.5) steps.push("fps=30");

  return steps.join(",");
}

/**
 * پروفایل اصلی و پشتیبان.
 * اندازه‌گیری روی ۱ vCPU: superfast نسبت به veryfast حدود ۶ تا ۱۰٪ سریع‌تر است و با
 * crf=21 + سقف بیت‌ریت، SSIM نسبت به خروجی قبلی ≈ ۰٫۹۹۱ می‌ماند (بدون افت دیدنی).
 * پروفایل‌های پشتیبان فقط وقتی فعال می‌شوند که خروجی از ۱۰ مگابایت رد شود؛
 * یعنی حالت عادی همیشه یک پاس ffmpeg است.
 */
const PRIMARY_PROFILE = { crf: 21, preset: "superfast", audio: true, capScale: 1 } as const;
const FALLBACK_PROFILES = [
  { crf: 24, preset: "superfast", audio: true, capScale: 0.8 },
  { crf: 27, preset: "superfast", audio: true, capScale: 0.62 },
  { crf: 28, preset: "superfast", audio: false, capScale: 0.5 },
] as const;

/** کدک‌های صوتی که می‌شود بدون ترنسکد داخل MP4 نگه داشت (AAC در تلگرام کاملاً پشتیبانی می‌شود) */
const PASSTHROUGH_AUDIO = new Set(["aac"]);

/** خروجی JPEG در حافظه: تامبنیل ویدیو مسیج، بدون فایل موقت اضافه */
async function grabThumbnail(
  input: string,
  info: MediaInfo,
  deadline: Deadline,
  signal?: AbortSignal
): Promise<Buffer | null> {
  const target = even(VIDEO_NOTE.thumbnailSize);
  const at = Math.min(1, Math.max(0.1, (info.durationSec ?? 2) / 3));
  try {
    const { stdout } = await runFfmpeg(
      [
        "-ss", at.toFixed(2),
        "-i", input,
        "-frames:v", "1",
        "-vf", `scale=${target}:${target}:force_original_aspect_ratio=increase,crop=${target}:${target},setsar=1`,
        "-f", "image2pipe",
        "-c:v", "mjpeg",
        "-q:v", "6",
        "-",
      ],
      { timeoutMs: stepTimeout(deadline, 10_000), signal }
    );
    return stdout.length > 0 && stdout.length <= VIDEO_NOTE.maxThumbnailBytes ? stdout : null;
  } catch {
    // نبود تامبنیل نباید تبدیل را بشکند؛ تلگرام خودش تامبنیل می‌سازد
    return null;
  }
}

export type VideoNoteResult = {
  ok: boolean;
  bytes: number;
  thumbnail: Buffer | null;
  /** مدتی که به تلگرام اعلام می‌شود */
  lengthSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
  attempts: number;
  crf: number | null;
  ffmpegMs: number;
  probeMs: number;
  thumbMs: number;
  /** true اگر خروجی نتوانست زیر سقف حجم جا شود */
  overLimit: boolean;
  reason?: "over-limit" | "budget";
};

export type VideoNoteInput = {
  inputPath: string;
  outputPath: string;
  info: MediaInfo;
  deadline: Deadline;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  onAttempt?: (attempt: number) => Promise<void> | void;
};

/** تبدیل یک‌مرحله‌ای فایل به Video Note با بودجهٔ زمانی مشخص */
export async function convertToVideoNote(input: VideoNoteInput): Promise<VideoNoteResult> {
  const { inputPath, outputPath, info, deadline, signal } = input;
  const maxBytes = input.maxOutputBytes ?? VIDEO_NOTE.maxOutputBytes;
  const lengthSec = videoNoteLengthSeconds(info);
  const filter = videoNoteFilter(info);
  const useAudio = info.hasAudio;
  const passthroughAudio = PASSTHROUGH_AUDIO.has((info.audioCodec ?? "").toLowerCase());
  // صدای AAC عیناً کپی می‌شود (بدون اتلاف کیفیت و بدون هزینهٔ CPU)، بقیه به AAC تبدیل
  const audioArgs = !useAudio
    ? ["-an"]
    : passthroughAudio
      ? ["-c:a", "copy"]
      : ["-c:a", "aac", "-b:a", VIDEO_NOTE.audioBitrate, "-ar", String(VIDEO_NOTE.audioSampleRate), "-ac", "2"];
  const baseCapBps = videoBitrateCap(lengthSec, maxBytes, useAudio);
  const threads = encoderThreads();

  let attempts = 0;
  let ffmpegMs = 0;
  let lastSize = 0;
  let lastCrf: number | null = null;

  for (const profile of [PRIMARY_PROFILE, ...FALLBACK_PROFILES]) {
    if (!profile.audio && !useAudio) continue;
    if (remainingMs(deadline) < 2_000) break;

    attempts += 1;
    lastCrf = profile.crf;
    await input.onAttempt?.(attempts);
    const capBps = Math.max(150_000, Math.round(baseCapBps * profile.capScale));

    try {
      const { elapsedMs } = await runFfmpeg(
        [
          "-i", inputPath,
          "-t", String(VIDEO_NOTE.maxDurationSec),
          "-vf", filter,
          ...(profile.audio ? audioArgs : ["-an"]),
          "-c:v", "libx264",
          "-preset", profile.preset,
          "-crf", String(profile.crf),
          "-maxrate", String(capBps),
          "-bufsize", String(capBps * 2),
          "-profile:v", "high",
          "-pix_fmt", "yuv420p",
          "-g", "60",
          "-movflags", "+faststart",
          "-threads", String(threads),
          "-f", "mp4",
          outputPath,
        ],
        { timeoutMs: stepTimeout(deadline, 60_000, 1_500), signal }
      );
      ffmpegMs += elapsedMs;
    } catch (error) {
      if (error instanceof FfmpegTimeoutError || (error instanceof Error && error.name === "FfmpegTimeoutError")) {
        return {
          ok: false, bytes: 0, thumbnail: null, lengthSec, width: 0, height: 0,
          hasAudio: useAudio, attempts, crf: lastCrf, ffmpegMs, probeMs: info.probeMs, thumbMs: 0,
          overLimit: false, reason: "budget",
        };
      }
      const stderr = error instanceof FfmpegError ? error.stderr : error instanceof Error ? error.message : "";
      throw new FfmpegError(
        `video note encode failed (crf=${profile.crf}): ${stderr.slice(-300)}`,
        error instanceof FfmpegError ? error.code : null,
        stderr
      );
    }

    lastSize = (await stat(outputPath)).size;
    if (lastSize <= maxBytes) {
      const thumbStart = Date.now();
      const thumbnail = await grabThumbnail(inputPath, info, deadline, signal);
      return {
        ok: true, bytes: lastSize, thumbnail, lengthSec,
        width: VIDEO_NOTE.size, height: VIDEO_NOTE.size,
        hasAudio: profile.audio && useAudio,
        attempts, crf: profile.crf, ffmpegMs, probeMs: info.probeMs,
        thumbMs: Date.now() - thumbStart, overLimit: false,
      };
    }
  }

  return {
    ok: false, bytes: lastSize, thumbnail: null, lengthSec, width: 0, height: 0,
    hasAudio: useAudio, attempts, crf: lastCrf, ffmpegMs, probeMs: info.probeMs, thumbMs: 0,
    overLimit: lastSize > maxBytes, reason: "over-limit",
  };
}

export type BuildInput = {
  inputPath: string;
  workDir: string;
  deadline: Deadline;
  signal?: AbortSignal;
  /** اگر نتیجهٔ ffprobe از قبل داریم، دوباره اجرا نمی‌شود */
  info?: MediaInfo;
  onAttempt?: (attempt: number) => Promise<void> | void;
  maxOutputBytes?: number;
};

/** مسیر کامل: probe (در صورت نبود) + تبدیل؛ خروجی در workDir/video-note.mp4 */
export async function buildVideoNoteFromFile(input: BuildInput): Promise<VideoNoteResult> {
  let info = input.info;
  if (!info) {
    ensureRoom(input.deadline, 3_000, "probe");
    info = await probeMedia(input.inputPath, {
      timeoutMs: stepTimeout(input.deadline, 10_000),
      signal: input.signal,
    });
  }
  return convertToVideoNote({
    inputPath: input.inputPath,
    outputPath: join(input.workDir, "video-note.mp4"),
    info,
    deadline: input.deadline,
    signal: input.signal,
    maxOutputBytes: input.maxOutputBytes,
    onAttempt: input.onAttempt,
  });
}

/** ساخت پوشهٔ موقت یکتا و پاک‌سازی مطمئن در هر شرایطی */
export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((error) => {
      console.error("media temp cleanup failed:", error instanceof Error ? error.message : "unknown");
    });
  }
}

export async function writeInput(dir: string, data: Buffer): Promise<string> {
  const path = join(dir, "input");
  await writeFile(path, data, { flag: "wx" });
  return path;
}

/** فقط برای تست/بنچ */
export async function readResult(path: string) {
  return readFile(path);
}

export { createDeadline, remainingMs };
