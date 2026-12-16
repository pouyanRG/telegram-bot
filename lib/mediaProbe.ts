import { stat } from "node:fs/promises";
import {
  demuxVerifyWithFfmpeg,
  ffmpegAvailable,
  probeHeaderWithFfmpeg,
  runFfprobeJson,
  FfmpegError,
  FfmpegTimeoutError,
  FfprobeUnavailableError,
} from "./ffmpeg";

/**
 * شناسایی مشخصات فایل ورودی با FFprobe (یک اجرا برای هر فایل).
 * اگر FFprobe روی این محیط نصب نباشد، با هدر خروجی خود FFmpeg (بدون ترنسکد)
 * همان اطلاعات اصلی استخراج می‌شود تا مسیر تبدیل هیچ‌وقت به‌خاطر نبود FFprobe نشکند.
 */

export type MediaInfo = {
  path: string;
  sizeBytes: number;
  /** مدت‌زمان واقعی؛ اگر قابل تشخیص نبود null */
  durationSec: number | null;
  /** true فقط وقتی مدت از نسبت حجم/بیت‌ریت حدس زده شده، نه متادیتای رسانه. */
  durationIsEstimate: boolean;
  /** تمام Packetها خوانده و با تعداد اعلام‌شده در index تطابق دارند. */
  packetStreamVerified: boolean;
  /** مدت مستقل هر Stream وقتی FFprobe آن را گزارش کند. */
  videoDurationSec: number | null;
  audioDurationSec: number | null;
  containerFormat: string | null;
  videoCodec: string | null;
  pixelFormat: string | null;
  /** ابعاد ذخیره‌شده در فایل (بدون در نظر گرفتن چرخش) */
  width: number;
  height: number;
  /** ابعاد نمایشی (با چرخش) — همان چیزی که کاربر می‌بیند */
  displayWidth: number;
  displayHeight: number;
  rotation: number;
  frameRate: number | null;
  hasAudio: boolean;
  audioCodec: string | null;
  audioChannels: number | null;
  audioSampleRate: number | null;
  /** فایل تک‌فریمی (عکس/استیکر ثابت) */
  isImage: boolean;
  /**
   * ffprobe: full packet accounting from FFprobe.
   * ffmpeg-demux: FFprobe could not run, so FFmpeg demuxed every packet itself.
   * ffmpeg-header: header only, never used for completeness decisions.
   */
  probeSource: "ffprobe" | "ffmpeg-demux" | "ffmpeg-header";
  probeMs: number;
};

type FfprobeStream = {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  duration?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  bit_rate?: string;
  sample_rate?: string;
  channels?: number;
  nb_frames?: string;
  nb_read_packets?: string;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
  side_data_list?: Array<{ side_data_type?: string; rotation?: number }>;
};

type FfprobeOutput = {
  format?: { duration?: string; format_name?: string; size?: string; bit_rate?: string };
  streams?: FfprobeStream[];
};

const IMAGE_CONTAINERS = new Set([
  "image2", "png_pipe", "jpeg_pipe", "bmp_pipe", "gif", "webp_pipe", "tiff_pipe", "webp",
]);
const IMAGE_CODECS = new Set(["png", "mjpeg", "bmp", "gif", "webp", "tiff"]);

function rate(value: string | undefined): number | null {
  if (!value) return null;
  const [num, den] = value.split("/");
  const n = Number(num);
  const d = den === undefined ? 1 : Number(den);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0 || n <= 0) return null;
  const fps = n / d;
  return fps > 0 && fps < 1000 ? fps : null;
}

function num(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * چرخش نمایشی به درجه، هم‌جهت با «چرخش ساعتگرد برای نمایش».
 * منبع حقیقت side_data (Display Matrix) است. تگ `rotate` در ffprobe برخلاف
 * ظاهرش قطبیت معکوس دارد (rotate=270 ⟵ چرخش ۹۰ درجه برای نمایش)، پس در صورت
 * نبود side_data مقدار تگ معکوس می‌شود تا هر دو مسیر یک نتیجه بدهند.
 */
function streamRotation(stream: FfprobeStream): number {
  const normalize = (value: number) => ((Math.round(value) % 360) + 360) % 360;
  const fromSide = stream.side_data_list?.find(
    (item) => item.side_data_type === "Display Matrix" && typeof item.rotation === "number"
  )?.rotation;
  if (typeof fromSide === "number" && Number.isFinite(fromSide) && fromSide !== 0) {
    return normalize(fromSide);
  }
  const tag = stream.tags?.rotate ?? stream.tags?.ROTATE;
  if (tag === undefined) return 0;
  const value = Number(tag);
  if (!Number.isFinite(value) || value === 0) return 0;
  return normalize(-value);
}

function isImageContainer(info: FfprobeOutput, video: FfprobeStream | undefined): boolean {
  if (!video) return false;
  const names = (info.format?.format_name ?? "").split(",").map((name) => name.trim());
  if (names.some((name) => IMAGE_CONTAINERS.has(name))) return true;
  if (!IMAGE_CODECS.has(video.codec_name ?? "")) return false;
  // یک فریم و بدون مدت‌زمان ⟵ عکس
  const frames = video.nb_frames ? Number(video.nb_frames) : null;
  const duration = num(info.format?.duration) ?? num(video.duration);
  return (frames !== null && frames <= 1 && !duration) || (!duration && !video.avg_frame_rate);
}

function completePacketCount(stream: FfprobeStream | undefined): boolean {
  if (!stream) return false;
  const read = num(stream.nb_read_packets);
  if (read === null || read <= 0) return false;
  const declared = num(stream.nb_frames);
  return declared === null || declared === 0 || read === declared;
}

function fromFfprobe(
  path: string,
  sizeBytes: number,
  raw: unknown,
  probeMs: number,
  verifyPacketStream = false
): MediaInfo {
  const info = raw as FfprobeOutput;
  const streams = info.streams ?? [];
  const videos = streams.filter((s) => s.codec_type === "video");
  const video =
    videos.find((s) => !s.disposition?.attached_pic) ?? videos[0];
  const audio = streams.find((s) => s.codec_type === "audio");

  const image = isImageContainer(info, video);
  const width = video?.width ?? 0;
  const height = video?.height ?? 0;
  const rotation = video ? streamRotation(video) : 0;
  const swap = rotation % 180 !== 0;

  let durationSec = num(info.format?.duration);
  if (durationSec === null) {
    for (const stream of [video, audio]) {
      const own = num(stream?.duration);
      if (own !== null) durationSec = Math.max(durationSec ?? 0, own);
    }
  }
  // اگر مدت‌زمان در متادیتا نبود، از بیت‌ریت و حجم تخمین می‌زنیم.
  // این مقدار برای نمایش/تبدیل مفید است اما اثبات کامل‌بودن ویدیو نیست.
  let durationIsEstimate = false;
  if (durationSec === null && !image) {
    const bitRate = num(info.format?.bit_rate) ?? num(video?.bit_rate);
    if (bitRate && bitRate > 0) {
      durationSec = (sizeBytes * 8) / bitRate;
      durationIsEstimate = true;
    }
  }

  return {
    path,
    sizeBytes,
    durationSec: durationSec === null ? null : Number(durationSec.toFixed(3)),
    durationIsEstimate,
    packetStreamVerified: verifyPacketStream && completePacketCount(video) && (!audio || completePacketCount(audio)),
    videoDurationSec: num(video?.duration),
    audioDurationSec: num(audio?.duration),
    containerFormat: info.format?.format_name ?? null,
    videoCodec: video?.codec_name ?? null,
    pixelFormat: video?.pix_fmt ?? null,
    width,
    height,
    displayWidth: swap ? height : width,
    displayHeight: swap ? width : height,
    rotation,
    frameRate: rate(video?.avg_frame_rate) ?? rate(video?.r_frame_rate),
    hasAudio: Boolean(audio),
    audioCodec: audio?.codec_name ?? null,
    audioChannels: audio?.channels ?? null,
    audioSampleRate: audio?.sample_rate === undefined ? null : Number(audio.sample_rate),
    isImage: image,
    probeSource: "ffprobe",
    probeMs,
  };
}

/**
 * استخراج سبک از هدر فایل با خود ffmpeg (بدون تولید خروجی).
 * ffmpeg برای «فقط خواندن هدر» کد ۱ برمی‌گرداند و اطلاعات را روی stderr می‌نویسد.
 */
function fromFfmpegHeader(path: string, sizeBytes: number, stderr: string, probeMs: number): MediaInfo {
  const durationMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const durationSec = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : null;

  const lines = stderr.split("\n");
  const videoLine = lines.find((line) => /Stream #\d+:\d+.*: Video: /.test(line));
  const audioLine = lines.find((line) => /Stream #\d+:\d+.*: Audio: /.test(line));

  let width = 0;
  let height = 0;
  let rotation = 0;
  let videoCodec: string | null = null;
  let pixelFormat: string | null = null;
  let fps: number | null = null;
  if (videoLine) {
    videoCodec = /Video:\s*([a-zA-Z0-9_]+)/.exec(videoLine)?.[1] ?? null;
    const dims = /(\d{2,5})x(\d{2,5})/.exec(videoLine);
    if (dims) {
      width = Number(dims[1]);
      height = Number(dims[2]);
    }
    pixelFormat = /Video:[^,]*,\s*([a-z0-9_]+(?:\([^)]*\))?)/.exec(videoLine)?.[1] ?? null;
    fps = Number(/(\d+(?:\.\d+)?)\s*fps/.exec(videoLine)?.[1] ?? NaN) || null;
    // ffmpeg هم `rotate: N` (برخلاف ffprobe با قطبیت معکوس) و هم
    // `displaymatrix: rotation of N degrees` (هم‌قطب با ffprobe) را چاپ می‌کند؛
    // اولی را نادیده می‌گیریم تا خروجی این مسیر با مسیر ffprobe یکی باشد.
    const displayMatrix = /displaymatrix:\s*rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees/i.exec(stderr)?.[1];
    if (displayMatrix) rotation = ((Math.round(Number(displayMatrix)) % 360) + 360) % 360;
  }

  const audioCodec = audioLine ? /Audio:\s*([a-zA-Z0-9_]+)/.exec(audioLine)?.[1] ?? null : null;
  const audioSampleRate = audioLine ? Number(/(\d+)\s*Hz/.exec(audioLine)?.[1] ?? NaN) || null : null;
  const audioChannels = audioLine
    ? Number(/(mono|stereo)/.exec(audioLine)?.[1] === "mono" ? 1 : /stereo/.test(audioLine) ? 2 : NaN) || null
    : null;
  const swap = rotation % 180 !== 0;

  // اگر هیچ استریمی پیدا نشد، فایل قابل پردازش نیست
  if (!videoLine && !audioLine) {
    throw new FfmpegError("probe: no recognizable stream in input file", 0, stderr.slice(-400));
  }

  return {
    path,
    sizeBytes,
    durationSec: durationSec === null ? null : Number(durationSec.toFixed(3)),
    durationIsEstimate: false,
    packetStreamVerified: false,
    videoDurationSec: null,
    audioDurationSec: null,
    containerFormat: null,
    videoCodec,
    pixelFormat,
    width,
    height,
    displayWidth: swap ? height : width,
    displayHeight: swap ? width : height,
    rotation,
    frameRate: fps,
    hasAudio: Boolean(audioLine),
    audioCodec,
    audioChannels,
    audioSampleRate,
    isImage: !durationSec && Boolean(videoLine) && IMAGE_CODECS.has(videoCodec ?? ""),
    probeSource: "ffmpeg-header",
    probeMs,
  };
}

/**
 * FFmpeg prints these strings when the container's index promises more media
 * than the file contains, even though it still exits 0.
 */
const DEMUX_MEDIA_ERROR_PATTERN =
  /partial file|Invalid data found when processing input|moov atom not found|error while decoding|could not find codec parameters|premature end|truncat|corrupt/i;

/** `-progress` timestamps, in microseconds; ffmpeg prints both keys. */
function demuxedSeconds(progress: string): number | null {
  let last: number | null = null;
  for (const match of progress.matchAll(/out_time_us=(\d+)/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value >= 0) last = value / 1e6;
  }
  if (last === null) {
    for (const match of progress.matchAll(/out_time_ms=(\d+)/g)) {
      const value = Number(match[1]);
      if (Number.isFinite(value) && value >= 0) last = value / 1e6;
    }
  }
  return last;
}

/**
 * A complete file demuxes up to (or past) its declared duration. The slack
 * absorbs normal rounding plus the last packet's start timestamp.
 */
function demuxCoverageSlack(durationSec: number | null): number {
  if (!durationSec || !Number.isFinite(durationSec)) return 1;
  return Math.max(1, Math.min(5, durationSec * 0.02));
}

/**
 * Completeness verification without FFprobe.
 *
 * FFmpeg is executed in this project's serverless runtime for every mux, so it
 * is the one media binary guaranteed to run there. A stream-copy demux into the
 * null muxer touches every packet of both streams; the exit code alone is not
 * evidence (a truncated `mdat` still exits 0), so this requires a clean stderr,
 * a zero exit code, and demuxed timestamps that reach the declared duration.
 */
async function probeWithFfmpegDemux(
  path: string,
  sizeBytes: number,
  startedAt: number,
  options: { timeoutMs: number; signal?: AbortSignal }
): Promise<MediaInfo> {
  const demux = await demuxVerifyWithFfmpeg(path, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  const header = fromFfmpegHeader(path, sizeBytes, demux.stderr, Date.now() - startedAt);
  const reported = demuxedSeconds(demux.progress);
  const durationSec = header.durationSec
    ?? (reported !== null && reported > 0 ? Number(reported.toFixed(3)) : null);
  const reachedDuration = reported !== null && reported > 0
    && (durationSec === null || reported >= durationSec - demuxCoverageSlack(durationSec));
  const cleanDemux = demux.exitCode === 0 && !DEMUX_MEDIA_ERROR_PATTERN.test(demux.stderr);
  return {
    ...header,
    durationSec,
    packetStreamVerified: cleanDemux && reachedDuration,
    probeSource: "ffmpeg-demux",
  };
}

/**
 * یک بار برای هر فایل: حجم + مشخصات streamها.
 * اگر فایل ناسازگار باشد FfmpegError پرتاب می‌شود تا بالادست پیام کاربرپسند بسازد.
 */
export async function probeMedia(
  path: string,
  options: { timeoutMs: number; signal?: AbortSignal; verifyCompleteness?: boolean }
): Promise<MediaInfo> {
  const sizeBytes = (await stat(path)).size;
  const startedAt = Date.now();
  try {
    const { json } = await runFfprobeJson(path, {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      countPackets: options.verifyCompleteness,
    });
    const info = fromFfprobe(path, sizeBytes, json, Date.now() - startedAt, options.verifyCompleteness);
    if (info.videoCodec || info.hasAudio) return info;
    throw new FfmpegError("probe: ffprobe found no usable stream", 0, "");
  } catch (error) {
    if (error instanceof FfmpegTimeoutError) throw error;
    if (options.verifyCompleteness) {
      // Completeness verification must never degrade into trusting container
      // headers. If FFprobe itself cannot run but FFmpeg can (the bundled
      // FFprobe copy may not be executable in a serverless runtime), demux the
      // whole file with FFmpeg instead. When no probe binary at all exists the
      // original "unavailable" error is reported unchanged.
      if (error instanceof FfprobeUnavailableError && ffmpegAvailable()) {
        return await probeWithFfmpegDemux(path, sizeBytes, startedAt, options);
      }
      throw error;
    }
    // Header-only consumers may fall back; packet verification never does.
  }

  try {
    const stderr = await probeHeaderWithFfmpeg(path, { timeoutMs: options.timeoutMs, signal: options.signal });
    return fromFfmpegHeader(path, sizeBytes, stderr, Date.now() - startedAt);
  } catch (error) {
    if (error instanceof FfmpegTimeoutError) throw error;
    throw new FfmpegError(
      `probe: ffmpeg could not read the input header`,
      0,
      error instanceof Error ? error.message.slice(-400) : ""
    );
  }
}

/** ابعاد نمایشی به‌صورت «عرض×ارتفاع» */
export function describeSize(info: Pick<MediaInfo, "displayWidth" | "displayHeight">) {
  return `${info.displayWidth}x${info.displayHeight}`;
}
