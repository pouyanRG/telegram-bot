/**
 * دروازهٔ ورود به انبار مستر: هیچ فایلی بدون عبور از هر سه لایه مستر نمی‌شود.
 *
 *   ۱) ffprobe کل فایل: کدک lossless، نرخ نمونه، عمق بیت، مدت، سالم بودن پکت‌ها
 *   ۲) طیف: آیا این «lossless» قبلاً MP3/AAC/Opus بوده؟
 *   ۳) اثرانگشت صوتی: آیا همان آهنگ است؟ (در صورت تنظیم کلید AcoustID)
 *
 * بعد از انکود هم خروجی MP3 دوباره فریم‌به‌فریم سنجیده می‌شود. شکست هر مرحله =
 * MasterRejectedError؛ هیچ مسیر «با اغماض قبول» وجود ندارد.
 */
import { readFile, stat } from "node:fs/promises";
import { FfmpegTimeoutError, FfprobeUnavailableError, runFfmpeg, runFfprobeJson } from "../ffmpeg";
import { scanMp3Frames } from "./deliveredQuality";
import { fingerprintFile, lookupAcoustId, type AcoustIdRecording } from "./fingerprint";
import { analyzeSpectrum, type SpectralReport } from "./spectral";
import { matchesRecording } from "./recordingMatch";
import { isDurationWithinTolerance, isPersianText } from "./types";

export type MasterRejectReason =
  | "unreadable_file"
  | "not_lossless"
  | "sample_rate_too_low"
  | "bit_depth_too_low"
  | "duration_out_of_range"
  | "duration_mismatch"
  | "spectral_lossy"
  | "spectral_inconclusive"
  | "fingerprint_mismatch"
  | "output_not_320";

export class MasterRejectedError extends Error {
  constructor(public readonly reason: MasterRejectReason, detail: string) {
    super(`master rejected (${reason}): ${detail}`);
    this.name = "MasterRejectedError";
  }
}

export interface ExpectedIdentity {
  artist: string;
  title: string;
  durationSec?: number;
  isrc?: string;
}

export interface VerifiedMaster {
  codec: string;
  sampleRate: number;
  bitDepth: number;
  channels: number;
  durationSec: number;
  measuredKbps: number;
  spectral: SpectralReport;
  acoustid: string | null;
  /** acoustid = تأیید صوتی | catalog = هویت از کاتالوگ رسمی/اپراتور؛ AcoustID تأیید نکرده (نمی‌شناسد یا قابل مقایسه نیست) */
  identityCheck: "acoustid" | "catalog";
}

export interface VerifyMasterOptions {
  expected: ExpectedIdentity;
  /**
   * فقط برای ورود دستی: قطعهٔ آرامی که طیفش قابل قضاوت نیست با مسئولیت اپراتور
   * پذیرفته می‌شود. حکم `lossy` هرگز با این گزینه دور زده نمی‌شود.
   */
  acceptInconclusive?: boolean;
  signal?: AbortSignal;
}

const LOSSLESS_CODECS = /^(?:flac|alac|pcm_[sf](?:16|24|32)(?:le|be))$/;
const MIN_DURATION_SEC = 35;
const MAX_DURATION_SEC = 15 * 60;
const TOOL_TIMEOUT_MS = 45_000;
/** سقف PCM در حافظه؛ برای فایل‌های بلند/پرنرخ، بخش میانی قطعه تحلیل می‌شود. */
const SPECTRAL_PCM_BUDGET_BYTES = 64 * 1024 * 1024;

type ProbeJson = {
  streams?: {
    codec_type?: string;
    codec_name?: string;
    sample_rate?: string;
    channels?: number;
    bits_per_raw_sample?: string;
    bits_per_sample?: number;
    duration?: string;
  }[];
  format?: { duration?: string };
};

/** خطای ابزار/تایم‌اوت دربارهٔ فایل چیزی نمی‌گوید؛ فقط خرابی خودِ فایل «رد» است. */
async function readingFile<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof FfprobeUnavailableError || error instanceof FfmpegTimeoutError) throw error;
    throw new MasterRejectedError("unreadable_file", error instanceof Error ? error.message : "unknown");
  }
}

/**
 * null یعنی قابل مقایسه نیست: AcoustID عنوان فارسی را معمولاً لاتین ثبت کرده و مقایسهٔ
 * متنیِ دو خط متفاوت چیزی را ثابت یا رد نمی‌کند.
 */
function acousticIdentityMatches(recordings: AcoustIdRecording[], expected: ExpectedIdentity): boolean | null {
  const matched = recordings.some((recording) =>
    (expected.isrc && recording.isrcs.includes(expected.isrc)) ||
    [recording.artists.join(", "), ...recording.artists].some((artist) =>
      matchesRecording({ artist, title: recording.title }, { artist: expected.artist, title: expected.title })
    )
  );
  if (matched) return true;
  return recordings.every((recording) => isPersianText(recording.title) !== isPersianText(expected.title)) ? null : false;
}

export async function verifyMaster(path: string, options: VerifyMasterOptions): Promise<VerifiedMaster> {
  const { expected, signal } = options;

  // لایهٔ ۱ — countPackets کل فایل را demux می‌کند؛ فایل بریده‌شده همین‌جا رد می‌شود.
  const { json } = await readingFile(runFfprobeJson(path, { timeoutMs: TOOL_TIMEOUT_MS, signal, countPackets: true }));
  const probe = json as ProbeJson;
  const stream = probe.streams?.find((item) => item.codec_type === "audio");
  if (!stream) throw new MasterRejectedError("unreadable_file", "no audio stream");
  const codec = stream.codec_name ?? "";
  if (!LOSSLESS_CODECS.test(codec)) throw new MasterRejectedError("not_lossless", codec || "unknown codec");
  const sampleRate = Number(stream.sample_rate);
  if (!(sampleRate >= 44_100)) throw new MasterRejectedError("sample_rate_too_low", `${sampleRate}Hz`);
  const bitDepth = Number(stream.bits_per_raw_sample) || Number(stream.bits_per_sample) || 0;
  if (bitDepth < 16) throw new MasterRejectedError("bit_depth_too_low", `${bitDepth}bit`);
  const durationSec = Number(stream.duration ?? probe.format?.duration);
  if (!(durationSec >= MIN_DURATION_SEC && durationSec <= MAX_DURATION_SEC)) {
    throw new MasterRejectedError("duration_out_of_range", `${durationSec}s`);
  }
  if (!isDurationWithinTolerance(durationSec, expected.durationSec, 5, 0.05)) {
    throw new MasterRejectedError("duration_mismatch", `expected ${expected.durationSec}s, got ${Math.round(durationSec)}s`);
  }

  // لایهٔ ۲ — نرخ نمونه عوض نمی‌شود؛ فیلتر resampler خودش لبه می‌سازد.
  const sampleSec = Math.min(durationSec, SPECTRAL_PCM_BUDGET_BYTES / (sampleRate * 4));
  const pcm = await readingFile(runFfmpeg(
    ["-ss", ((durationSec - sampleSec) / 2).toFixed(2), "-t", sampleSec.toFixed(2), "-i", path,
      "-map", "0:a:0", "-ac", "2", "-f", "s16le", "-"],
    { timeoutMs: TOOL_TIMEOUT_MS, signal }
  ));
  const usable = pcm.stdout.length - (pcm.stdout.length % 4);
  const spectral = analyzeSpectrum(
    new Int16Array(pcm.stdout.buffer.slice(pcm.stdout.byteOffset, pcm.stdout.byteOffset + usable)),
    sampleRate
  );
  const measured = `edge ${spectral.dropDb}dB${spectral.cutoffHz ? ` at ${spectral.cutoffHz}Hz` : ""}, 16-19kHz ${spectral.highBandDb}dB`;
  if (spectral.verdict === "lossy") throw new MasterRejectedError("spectral_lossy", measured);
  if (spectral.verdict === "inconclusive" && !options.acceptInconclusive) {
    throw new MasterRejectedError("spectral_inconclusive", measured);
  }

  // لایهٔ ۳ — خطای شبکهٔ AcoustID عمداً پرتاب می‌شود: «نتوانستم بپرسم» یعنی هنوز مستر نیست.
  const fingerprint = await fingerprintFile(path, TOOL_TIMEOUT_MS, signal);
  const lookup = await lookupAcoustId(fingerprint, durationSec, signal);
  const acousticMatch = lookup.status === "found" ? acousticIdentityMatches(lookup.recordings, expected) : null;
  if (lookup.status === "found" && acousticMatch === false) {
    const heard = lookup.recordings[0];
    throw new MasterRejectedError("fingerprint_mismatch", `sounds like "${heard.artists.join(", ")} - ${heard.title}"`);
  }

  return {
    codec: codec.startsWith("pcm_") ? "WAV" : codec.toUpperCase(),
    sampleRate,
    bitDepth,
    channels: stream.channels ?? 2,
    durationSec,
    measuredKbps: Math.round(((await stat(path)).size * 8) / durationSec / 1000),
    spectral,
    acoustid: lookup.status === "found" ? lookup.acoustid : null,
    identityCheck: acousticMatch ? "acoustid" : "catalog",
  };
}

/** انکود یک‌بارهٔ مستر به MP3 320 CBR + سنجش دوبارهٔ خروجی. */
export async function encodeMaster320(
  masterPath: string,
  outputPath: string,
  master: Pick<VerifiedMaster, "durationSec" | "channels">,
  signal?: AbortSignal
): Promise<{ buffer: Buffer; measuredKbps: number }> {
  // -xerror: خطای دیکد وسط فایل نباید به خروجی ناقص ولی «موفق» تبدیل شود.
  await readingFile(runFfmpeg(
    ["-xerror", "-i", masterPath, "-map", "0:a:0", "-map_metadata", "-1",
      ...(master.channels > 2 ? ["-ac", "2"] : []),
      "-codec:a", "libmp3lame", "-b:a", "320k", "-ar", "44100", "-id3v2_version", "3", outputPath],
    { timeoutMs: TOOL_TIMEOUT_MS, signal }
  ));
  const buffer = await readFile(outputPath);
  const scan = scanMp3Frames(buffer);
  if (!scan || !scan.constantBitrate || scan.kbps < 310 || scan.kbps > 320) {
    throw new MasterRejectedError("output_not_320", scan ? `${scan.kbps}kbps cbr=${scan.constantBitrate}` : "no MP3 frames");
  }
  if (Math.abs(scan.durationSec - master.durationSec) > 1) {
    throw new MasterRejectedError("output_not_320", `encoded ${scan.durationSec.toFixed(1)}s of ${master.durationSec.toFixed(1)}s`);
  }
  return { buffer, measuredKbps: scan.kbps };
}
