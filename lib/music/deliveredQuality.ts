/**
 * کیفیتِ «فایل نهایی» — تنها مرجع مجاز برای خط Quality کپشن.
 *
 * ورودی همیشه همان بافری است که به تلگرام آپلود می‌شود؛ نه برچسب منبع، نه نتیجهٔ
 * probe روی ابتدای فایل. برای MP3 تک‌تک هدر فریم‌ها خوانده می‌شود، چون `bit_rate`
 * در ffprobe برای VBR تخمینی است و هدر اول به‌تنهایی چیزی را ثابت نمی‌کند.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFfmpeg, runFfprobeJson } from "../ffmpeg";
import { analyzeSpectrum } from "./spectral";
import type { DeliveredQuality, MusicAudioExtension } from "./types";

const PROBE_TIMEOUT_MS = 8_000;
/** برای تشخیص لبه ۹۰ ثانیه از وسط قطعه کافی است؛ کل فایل فقط زمان تحویل را بالا می‌برد. */
const SPECTRAL_SAMPLE_SEC = 90;
const SPECTRAL_MIN_CLAIM_KBPS = 224;
/** lowpass خودِ LAME در ۳۲۰ حدود ۲۰kHz است؛ لبهٔ پایین‌تر از این یعنی فایل قبلاً فشرده شده */
const REENCODED_MAX_CUTOFF_HZ = 19_100;

export interface Mp3FrameScan {
  /** میانگین واقعی = کل بیت فریم‌ها ÷ مدت */
  kbps: number;
  /** همهٔ فریم‌های صوتی یک بیت‌ریت دارند */
  constantBitrate: boolean;
  frames: number;
  durationSec: number;
  sampleRate: number;
}

const MPEG1_L3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_L3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MPEG1_RATES = [44_100, 48_000, 32_000];

type FrameHeader = { size: number; kbps: number; sampleRate: number; samples: number };

function readFrameHeader(buf: Buffer, offset: number): FrameHeader | null {
  if (offset + 4 > buf.length || buf[offset] !== 0xff || (buf[offset + 1] & 0xe0) !== 0xe0) return null;
  const version = (buf[offset + 1] >> 3) & 0x03; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
  const layer = (buf[offset + 1] >> 1) & 0x03; // 1=Layer III
  const bitrateIndex = buf[offset + 2] >> 4;
  const rateIndex = (buf[offset + 2] >> 2) & 0x03;
  if (version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const mpeg1 = version === 3;
  const sampleRate = MPEG1_RATES[rateIndex] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const kbps = (mpeg1 ? MPEG1_L3_KBPS : MPEG2_L3_KBPS)[bitrateIndex];
  const samples = mpeg1 ? 1152 : 576;
  const padding = (buf[offset + 2] >> 1) & 0x01;
  return { size: Math.floor((samples / 8) * ((kbps * 1000) / sampleRate)) + padding, kbps, sampleRate, samples };
}

export function id3v2Size(buf: Buffer): number {
  if (buf.length < 10 || buf.toString("latin1", 0, 3) !== "ID3") return 0;
  return 10 + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f));
}

/** پیمایش کامل فریم‌های MP3؛ null یعنی این بافر یک جریان MP3 سالم نیست. */
export function scanMp3Frames(buf: Buffer): Mp3FrameScan | null {
  let offset = id3v2Size(buf);
  const audioStart = offset;
  const bitrates = new Set<number>();
  let frames = 0;
  let audioBytes = 0;
  let samples = 0;
  let sampleRate = 0;
  while (offset + 4 <= buf.length) {
    const header = readFrameHeader(buf, offset);
    // همگام‌سازی کاذب داخل دادهٔ باینری رایج است؛ فریم بعدی هم باید معتبر باشد.
    const next = header ? offset + header.size : 0;
    const confirmed = header !== null &&
      (next + 4 > buf.length || readFrameHeader(buf, next) !== null || buf.toString("latin1", next, next + 3) === "TAG");
    if (!header || !confirmed) {
      offset++;
      continue;
    }
    // فریم Xing/Info/VBRI فقط هدر است و صدایی ندارد.
    const isInfoFrame = frames === 0 && /Xing|Info|VBRI/.test(
      buf.toString("latin1", offset, Math.min(buf.length, offset + 64))
    );
    if (!isInfoFrame) {
      frames++;
      bitrates.add(header.kbps);
      audioBytes += header.size;
      samples += header.samples;
      sampleRate = header.sampleRate;
    }
    offset = next;
  }
  if (frames < 10 || !sampleRate) return null;
  // دادهٔ غیر MP3 که چند همگام‌سازی تصادفی داشته نباید «MP3» گزارش شود.
  if (audioBytes < (buf.length - audioStart) * 0.8) return null;
  const durationSec = samples / sampleRate;
  return {
    kbps: Math.round((audioBytes * 8) / durationSec / 1000),
    constantBitrate: bitrates.size === 1,
    frames,
    durationSec,
    sampleRate,
  };
}

/**
 * بیت‌ریت و مدت از چند کیلوبایت اول، برای انتخاب بین نامزدها پیش از دانلود. ادعایی در
 * کپشن نمی‌سازد؛ مرجع کپشن همچنان measureFinalAudio روی کل فایل است.
 */
export function readMp3Head(head: Buffer, audioBytes: number): { kbps: number; durationSec: number } | null {
  for (let start = 0; start + 4 <= head.length && start < 8_192; start++) {
    const first = readFrameHeader(head, start);
    if (!first) continue;
    const kbpsSeen: number[] = [];
    let offset = start;
    for (let frame = readFrameHeader(head, offset); frame && kbpsSeen.length < 40; frame = readFrameHeader(head, offset)) {
      kbpsSeen.push(frame.kbps);
      offset += frame.size;
    }
    if (kbpsSeen.length < 3) continue;

    const tagAt = head.subarray(start, start + 64).toString("latin1").search(/Xing|Info/);
    if (tagAt >= 0 && start + tagAt + 16 <= head.length) {
      const flags = head.readUInt32BE(start + tagAt + 4);
      const frames = flags & 1 ? head.readUInt32BE(start + tagAt + 8) : 0;
      const bytes = flags & 2 ? head.readUInt32BE(start + tagAt + (flags & 1 ? 12 : 8)) : audioBytes;
      const durationSec = (frames * first.samples) / first.sampleRate;
      if (durationSec > 1) return { kbps: Math.round((bytes * 8) / durationSec / 1000), durationSec };
    }
    const audio = kbpsSeen.slice(1);
    const kbps = Math.round(audio.reduce((sum, value) => sum + value, 0) / audio.length);
    return { kbps, durationSec: (audioBytes * 8) / (kbps * 1000) };
  }
  return null;
}

async function withTempFile<T>(buf: Buffer, ext: string, work: (path: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "music-final-"));
  try {
    const path = join(dir, `audio.${ext}`);
    await writeFile(path, buf);
    return await work(path);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function pcmFromBuffer(raw: Buffer): Int16Array {
  const usable = raw.length - (raw.length % 4);
  return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + usable));
}

/**
 * آیا این MP3 «پر‌بیت» قبلاً نسخهٔ کم‌کیفیت‌تری بوده؟ فقط بله/نه: روی ۳۰ قطعهٔ واقعی، حدسِ
 * بیت‌ریت اصلی از روی لبه برای حدود یک‌سوم فایل‌ها غلط بود، پس عددی گزارش نمی‌شود.
 */
async function looksReencoded(buf: Buffer, scan: Mp3FrameScan): Promise<boolean> {
  try {
    return await withTempFile(buf, "mp3", async (path) => {
      const startSec = Math.max(0, (scan.durationSec - SPECTRAL_SAMPLE_SEC) / 2);
      const { stdout } = await runFfmpeg(
        ["-ss", startSec.toFixed(2), "-t", String(SPECTRAL_SAMPLE_SEC), "-i", path,
          "-map", "0:a:0", "-ac", "2", "-f", "s16le", "-"],
        { timeoutMs: PROBE_TIMEOUT_MS }
      );
      const { cutoffHz } = analyzeSpectrum(pcmFromBuffer(stdout), scan.sampleRate);
      return cutoffHz !== null && cutoffHz <= REENCODED_MAX_CUTOFF_HZ;
    });
  } catch {
    // نتوانستیم بسنجیم → ادعایی هم نمی‌کنیم؛ برچسب «منشأ تأییدنشده» سر جایش می‌ماند.
    return false;
  }
}

/**
 * سنجش بافر نهایی. null یعنی کیفیت قابل اندازه‌گیری نبود؛ در آن صورت کپشن خط
 * Quality ندارد و حالت ۳۲۰ سخت‌گیرانه فایل را رد می‌کند.
 */
export async function measureFinalAudio(
  buf: Buffer,
  ext: MusicAudioExtension,
  options: { masterCodec?: string } = {}
): Promise<DeliveredQuality | null> {
  if (ext === "mp3") {
    const scan = scanMp3Frames(buf);
    if (!scan) return null;
    const base = { codec: "MP3", kbps: scan.kbps, constantBitrate: scan.constantBitrate };
    if (options.masterCodec) return { ...base, origin: "lossless", masterCodec: options.masterCodec };
    const reencoded = scan.kbps >= SPECTRAL_MIN_CLAIM_KBPS && await looksReencoded(buf, scan);
    return { ...base, origin: reencoded ? "reencoded" : "unverified" };
  }
  try {
    return await withTempFile(buf, ext, async (path) => {
      const { json } = await runFfprobeJson(path, { timeoutMs: PROBE_TIMEOUT_MS });
      const probe = json as {
        streams?: { codec_type?: string; codec_name?: string; bit_rate?: string }[];
        format?: { bit_rate?: string };
      };
      const stream = probe.streams?.find((item) => item.codec_type === "audio");
      const bitsPerSec = Number(stream?.bit_rate ?? probe.format?.bit_rate);
      if (!stream?.codec_name || !Number.isFinite(bitsPerSec) || bitsPerSec <= 0) return null;
      return {
        codec: stream.codec_name.toUpperCase(),
        kbps: Math.round(bitsPerSec / 1000),
        constantBitrate: false,
        origin: "unverified" as const,
      };
    });
  } catch {
    return null;
  }
}

/** تعریف «۳۲۰ واقعی»: منشأ lossless تأییدشده + MP3 CBR بین ۳۱۰ و ۳۲۰ در خودِ فایل نهایی. */
export function isVerified320(quality: DeliveredQuality | null | undefined): boolean {
  return Boolean(
    quality &&
    quality.origin === "lossless" &&
    quality.codec === "MP3" &&
    quality.constantBitrate &&
    quality.kbps >= 310 &&
    quality.kbps <= 320
  );
}

/** متن خط Quality؛ هرگز ۳۲۰ِ بدون پشتوانه را بدون توضیح نشان نمی‌دهد. */
export function formatDeliveredQuality(quality: DeliveredQuality): string {
  if (quality.origin === "lossless") {
    return `${quality.codec} ${quality.kbps}kbps (از ${quality.masterCodec ?? "FLAC"})`;
  }
  if (quality.origin === "reencoded") {
    return `${quality.codec} ${quality.kbps}kbps (احتمالاً بازکدگذاری از نسخهٔ کم‌کیفیت‌تر)`;
  }
  if (quality.codec === "MP3" && quality.kbps >= SPECTRAL_MIN_CLAIM_KBPS) {
    return `${quality.codec} ${quality.kbps}kbps (منشأ تأییدنشده)`;
  }
  return `${quality.codec} ${quality.kbps}kbps`;
}
