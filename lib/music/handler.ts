import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { ffmpegBinary as getFfmpegBinary } from "../ffmpeg";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import { isFeatureEnabled, sendButtonIntro } from "../adminControls";
import { isAdminUser } from "../admins";
import { UserError } from "../errors";
import { BTN, cancelMenu, mainMenu } from "../menu";
import { clearMode, getMode, setMusicMode } from "../mode";
import { logOperationalError } from "../operationalErrors";
import { getRedis } from "../rateLimit";
import { downloadTelegramFile } from "../telegramFile";
import { probeMedia } from "../mediaProbe";
import {
  invalidateMusicCache,
  lookupMusicCache,
  recordMusicCacheHit,
  saveMusicCache,
} from "./cache";
import {
  resolveMusicFromMedia,
  resolveMusicFromText,
  sourceMp3ForTrack,
  type MusicResolution,
} from "./pipeline";
import {
  fetchSecondaryYoutubeMp3,
  fetchSpotifyArtistTracks,
  resolveMultiProviderAudio,
} from "./providers";
import {
  buildTrackCacheKey,
  formatReleaseDateLabel,
  isLikelyPersianTrack,
  isPersianText,
  isSafeHttpUrl,
  MAX_MUSIC_INPUT_BYTES,
  MAX_TELEGRAM_AUDIO_URL_BYTES,
  parseMusicLink,
  type IdentifiedTrack,
  type MusicAudioExtension,
  type MusicAudioEvidence,
  type SourcedMp3,
} from "./types";
import { searchYoutubeTrack } from "./youtube";

const HTML = { parse_mode: "HTML" as const };
const STREAM_FALLBACK_TIMEOUT_MS = 25_000;
// قفل هم‌زمانی کاربر باید کل بدترین مسیر را پوشش دهد: resolve با deadline‏ ۲۸ ثانیه
// + در صورت file_id کهنه، retryFresh با deadline تازه + تحویل فایل (I-02)
const LOCK_TTL_SEC = 90;
const MAX_MUSIC_TEXT_CHARS = 2000;
const MAX_HLS_SEGMENTS = 240;
/** سقف دانلود کاور برای پیام تصویر (کپشن بولد) */
const MAX_COVER_BYTES = 2 * 1024 * 1024;
/** محدودیت رسمی تلگرام برای thumbnail فایل صوتی: JPEG کمتر از 200KB و حداکثر 320x320 */
const MAX_THUMB_BYTES = 195 * 1024;
const THUMB_TARGET_BYTES = 150 * 1024;
const THUMB_MAX_PX = 300;
const COVER_FETCH_TIMEOUT_MS = 3_500;
const WEBM_TRANSCODE_TIMEOUT_MS = 20_000;
const ID3_MAX_TAG_BYTES = 12 * 1024 * 1024;

type TranscodeFfmpegRunner = (args: string[]) => Promise<void>;
let _transcodeFfmpegOverride: TranscodeFfmpegRunner | null = null;

/** فقط برای تست‌های خودکار */
export function setHandlerFfmpegForTests(runner: TranscodeFfmpegRunner | null) {
  _transcodeFfmpegOverride = runner;
}

const DEFAULT_AUDIO_FETCH_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

const localLocks = new Set<number>();

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function musicGuideText() {
  return [
    "🎵 <b>یکی از اینا رو بفرست موزیک رو پیدا کنم!!</b>",
    "",
    "1⃣ لینک اسپاتیفای آهنگ",
    "2⃣ لینک ساندکلود آهنگ",
    "3⃣ لینک یوتوب موزیک",
    "4⃣ اسم موزیک + خواننده",
    "5⃣ یه قسمت از متن موزیک",
    "6⃣ یافتن موزیک از ویس",
    "7⃣ یافتن موزیک از ویدئو",
  ].join("\n");
}

export async function sendMusicGuide(ctx: Context) {
  await ctx.reply(musicGuideText(), {
    ...HTML,
    reply_markup: cancelMenu("اسم آهنگ، شعر، ویس یا لینک بفرست 🎵"),
  });
}

async function acquireMusicLock(userId: number): Promise<boolean> {
  const redis = getRedis();
  if (redis) {
    try {
      const res = await redis.set(`music:lock:${userId}`, "1", {
        nx: true,
        ex: LOCK_TTL_SEC,
      });
      return res === "OK";
    } catch {
      // Fail-open to local lock if Redis temporarily fails
    }
  }
  if (localLocks.has(userId)) return false;
  localLocks.add(userId);
  return true;
}

async function releaseMusicLock(userId: number) {
  localLocks.delete(userId);
  const redis = getRedis();
  if (redis) {
    await redis.del(`music:lock:${userId}`).catch(() => {});
  }
}

// قفل عملیات بالک ادمین (دانلود دسته‌ای آرتیست) — طولانی‌تر از قفل جستجوی معمولی
const BULK_LOCK_TTL_SEC = 600;
const localBulkLocks = new Set<number>();

async function acquireBulkLock(userId: number): Promise<boolean> {
  const redis = getRedis();
  if (redis) {
    try {
      const res = await redis.set(`music:bulk:${userId}`, "1", {
        nx: true,
        ex: BULK_LOCK_TTL_SEC,
      });
      if (res === "OK") return true;
      if (res === null) return false;
    } catch {
      // Fail-open to local lock if Redis temporarily fails
    }
  }
  if (localBulkLocks.has(userId)) return false;
  localBulkLocks.add(userId);
  return true;
}

async function releaseBulkLock(userId: number) {
  localBulkLocks.delete(userId);
  const redis = getRedis();
  if (redis) {
    await redis.del(`music:bulk:${userId}`).catch(() => {});
  }
}

/**
 * کپشن پیام اول (تصویر کاور) — کاملاً بولد و مطابق قالب:
 *   Artist : …
 *   Track : …
 *
 *   Release date: YYYY-MM-DD
 */
export function buildMusicCaptionHtml(meta: {
  artist: string;
  title: string;
  releaseDate?: string | null;
}): string {
  const artist = escapeHtml(meta.artist && meta.artist !== "Unknown Artist" ? meta.artist : "Unknown Artist");
  const title = escapeHtml(meta.title && meta.title !== "Unknown Track" ? meta.title : "Unknown Track");
  const release = escapeHtml(formatReleaseDateLabel(meta.releaseDate));
  return `<b>Artist : ${artist}\nTrack : ${title}\n\nRelease date: ${release}</b>`;
}

function safeAudioFilename(artist: string, title: string, ext: MusicAudioExtension = "mp3") {
  const raw = artist && artist !== "Unknown Artist" ? `${artist} - ${title}` : title;
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${cleaned || "track"}.${ext}`;
}

function isHlsPlaylistUrl(url: string): boolean {
  try {
    return /\.m3u8$/i.test(new URL(url).pathname);
  } catch {
    return /\.m3u8(?:$|\?)/i.test(url);
  }
}

export function hasValidAudioSignature(firstChunk: Uint8Array): boolean {
  // MP4 / M4A container: bytes 4..8 == "ftyp"
  if (
    firstChunk.length >= 8 &&
    firstChunk[4] === 0x66 && // f
    firstChunk[5] === 0x74 && // t
    firstChunk[6] === 0x79 && // y
    firstChunk[7] === 0x70 // p
  ) {
    return true;
  }
  // OGG / Opus container: bytes 0..4 == "OggS"
  if (
    firstChunk.length >= 4 &&
    firstChunk[0] === 0x4f && // O
    firstChunk[1] === 0x67 && // g
    firstChunk[2] === 0x67 && // g
    firstChunk[3] === 0x53 // S
  ) {
    return true;
  }
  // WebM / Matroska EBML header: 1A 45 DF A3
  if (
    firstChunk.length >= 4 &&
    firstChunk[0] === 0x1a &&
    firstChunk[1] === 0x45 &&
    firstChunk[2] === 0xdf &&
    firstChunk[3] === 0xa3
  ) {
    return true;
  }
  // MP3 ID3 tag
  if (
    firstChunk.length >= 3 &&
    firstChunk[0] === 0x49 && // I
    firstChunk[1] === 0x44 && // D
    firstChunk[2] === 0x33 // 3
  ) {
    return true;
  }
  // MPEG / ADTS frame sync (MP3 / AAC)
  if (firstChunk.length >= 2 && firstChunk[0] === 0xff && (firstChunk[1] & 0xe0) === 0xe0) {
    return true;
  }
  // RIFF/WAV
  if (
    firstChunk.length >= 4 &&
    firstChunk[0] === 0x52 &&
    firstChunk[1] === 0x49 &&
    firstChunk[2] === 0x46 &&
    firstChunk[3] === 0x46
  ) {
    return true;
  }
  return false;
}

export function isBogusUpstreamPayload(firstChunk: Uint8Array, contentType: string): boolean {
  if (firstChunk.length === 0) return true;
  if (hasValidAudioSignature(firstChunk)) return false;

  if (
    contentType.includes("text/html") ||
    contentType.includes("application/xhtml") ||
    contentType.includes("application/json")
  ) {
    return true;
  }

  const headAscii = Buffer.from(firstChunk.subarray(0, Math.min(firstChunk.length, 256)))
    .toString("utf8")
    .trimStart()
    .toLowerCase();

  if (
    headAscii.startsWith("<!doctype") ||
    headAscii.startsWith("<html") ||
    headAscii.startsWith("<head") ||
    headAscii.startsWith("<body") ||
    headAscii.startsWith('{"error"') ||
    headAscii.startsWith('{"status":"error"') ||
    headAscii.startsWith('{"success":false')
  ) {
    return true;
  }

  return false;
}

export function detectAudioContainerExt(
  firstChunk: Uint8Array,
  contentType: string,
  fallback?: MusicAudioExtension
): MusicAudioExtension {
  // MP4 / M4A: bytes 4..8 == "ftyp"
  if (
    firstChunk.length >= 8 &&
    firstChunk[4] === 0x66 && // f
    firstChunk[5] === 0x74 && // t
    firstChunk[6] === 0x79 && // y
    firstChunk[7] === 0x70 // p
  ) {
    return fallback === "mp4" ? "mp4" : "m4a";
  }
  // OGG: bytes 0..4 == "OggS"
  if (
    firstChunk.length >= 4 &&
    firstChunk[0] === 0x4f &&
    firstChunk[1] === 0x67 &&
    firstChunk[2] === 0x67 &&
    firstChunk[3] === 0x53
  ) {
    return "ogg";
  }
  // WebM: bytes 0..4 == 1A 45 DF A3
  if (
    firstChunk.length >= 4 &&
    firstChunk[0] === 0x1a &&
    firstChunk[1] === 0x45 &&
    firstChunk[2] === 0xdf &&
    firstChunk[3] === 0xa3
  ) {
    return "webm";
  }
  // MP3 ID3 or sync frame
  if (
    (firstChunk.length >= 3 &&
      firstChunk[0] === 0x49 &&
      firstChunk[1] === 0x44 &&
      firstChunk[2] === 0x33) ||
    (firstChunk.length >= 2 && firstChunk[0] === 0xff && (firstChunk[1] & 0xe0) === 0xe0)
  ) {
    return "mp3";
  }
  if (contentType.includes("audio/mp4") || contentType.includes("audio/x-m4a") || contentType.includes("video/mp4")) {
    return fallback === "mp4" ? "mp4" : "m4a";
  }
  if (contentType.includes("audio/ogg") || contentType.includes("application/ogg")) {
    return "ogg";
  }
  if (contentType.includes("audio/webm") || contentType.includes("video/webm")) {
    return "webm";
  }
  if (contentType.includes("audio/mpeg") || contentType.includes("audio/mp3")) {
    return "mp3";
  }
  return fallback ?? "mp3";
}

async function assembleHlsMp3Buffer(
  playlistUrl: string,
  customHeaders?: Record<string, string>
): Promise<Buffer> {
  if (!isSafeHttpUrl(playlistUrl)) {
    throw new Error("Unsafe HLS playlist URL");
  }

  const headers: Record<string, string> = {
    "User-Agent": DEFAULT_AUDIO_FETCH_UA,
    ...(customHeaders ?? {}),
  };

  const playlistRes = await fetch(playlistUrl, {
    redirect: "follow",
    headers,
    signal: AbortSignal.timeout(8_000),
  });
  if (!playlistRes.ok) {
    throw new Error(`HLS playlist fetch failed (${playlistRes.status})`);
  }

  const playlistText = await playlistRes.text();
  const segmentUrls: string[] = [];

  for (const rawLine of playlistText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-MAP:")) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch?.[1]) {
        const mapUrl = new URL(uriMatch[1], playlistUrl).toString();
        if (!isSafeHttpUrl(mapUrl)) throw new Error("Unsafe HLS map segment URL");
        segmentUrls.push(mapUrl);
      }
      continue;
    }
    if (line.startsWith("#")) continue;

    const resolvedSeg = new URL(line, playlistUrl).toString();
    if (!isSafeHttpUrl(resolvedSeg)) {
      throw new Error("Unsafe HLS segment URL");
    }
    segmentUrls.push(resolvedSeg);
    if (segmentUrls.length >= MAX_HLS_SEGMENTS) break;
  }

  if (segmentUrls.length === 0) {
    throw new Error("HLS playlist contained no audio segments");
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const batchSize = 6;

  for (let i = 0; i < segmentUrls.length; i += batchSize) {
    const slice = segmentUrls.slice(i, i + batchSize);
    const buffers = await Promise.all(
      slice.map(async (segUrl) => {
        const r = await fetch(segUrl, {
          redirect: "follow",
          headers,
          signal: AbortSignal.timeout(8_000),
        });
        if (!r.ok) throw new Error(`HLS segment HTTP ${r.status}`);
        return Buffer.from(await r.arrayBuffer());
      })
    );

    for (const buf of buffers) {
      totalBytes += buf.length;
      if (totalBytes > MAX_TELEGRAM_AUDIO_URL_BYTES) {
        throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
      }
      chunks.push(buf);
    }
  }

  const combined = Buffer.concat(chunks, totalBytes);
  if (combined.length === 0) {
    throw new Error("Empty HLS audio stream");
  }
  return combined;
}

function isValidImageChunk(chunk: Uint8Array, contentType: string): boolean {
  if (chunk.length < 4) return false;
  // JPEG: FF D8
  if (chunk[0] === 0xff && chunk[1] === 0xd8) return true;
  // PNG: 89 50 4E 47
  if (chunk[0] === 0x89 && chunk[1] === 0x50 && chunk[2] === 0x4e && chunk[3] === 0x47) return true;
  // WEBP: RIFF....WEBP
  if (
    chunk.length >= 12 &&
    chunk[0] === 0x52 &&
    chunk[1] === 0x49 &&
    chunk[2] === 0x46 &&
    chunk[3] === 0x46 &&
    chunk[8] === 0x57 &&
    chunk[9] === 0x45 &&
    chunk[10] === 0x42 &&
    chunk[11] === 0x50
  ) {
    return true;
  }
  return contentType.startsWith("image/");
}

export async function fetchCoverBuffer(
  coverUrl?: string,
  maxBytes: number = MAX_COVER_BYTES
): Promise<Buffer | undefined> {
  if (!isSafeHttpUrl(coverUrl)) return undefined;
  try {
    const res = await fetch(coverUrl, {
      redirect: "follow",
      headers: { "User-Agent": DEFAULT_AUDIO_FETCH_UA },
      signal: AbortSignal.timeout(COVER_FETCH_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) return undefined;

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (
      contentType.includes("text/") ||
      contentType.includes("json") ||
      contentType.includes("xml")
    ) {
      await res.body.cancel().catch(() => {});
      return undefined;
    }

    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) {
      await res.body.cancel().catch(() => {});
      return undefined;
    }

    const webStream = res.body as unknown as WebReadableStream<Uint8Array>;
    const reader = webStream.getReader();
    const chunks: Buffer[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return undefined;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }

    if (total === 0) return undefined;
    const buffer = Buffer.concat(chunks, total);
    if (!isValidImageChunk(buffer, contentType)) return undefined;
    return buffer;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
//  ID3v2.3: حذف تگ تبلیغاتی سایت‌های موزیک و نوشتن تگ استاندارد (TIT2/TPE1/APIC)
// ---------------------------------------------------------------------------

function isJpegBuffer(buf: Uint8Array): boolean {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function synchsafe(value: number): Buffer {
  const out = Buffer.alloc(4);
  out[0] = (value >>> 21) & 0x7f;
  out[1] = (value >>> 14) & 0x7f;
  out[2] = (value >>> 7) & 0x7f;
  out[3] = value & 0x7f;
  return out;
}

/** اندازهٔ بدنهٔ هدر ID3v2 موجود در ابتدای فایل (0 یعنی تگی وجود ندارد یا قابل اطمینان نیست) */
export function detectId3v2TagSize(buf: Uint8Array): number {
  if (buf.length < 10) return 0;
  if (!(buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33)) return 0; // "ID3"
  const major = buf[3] ?? 0;
  // فقط نسخه‌های شناخته‌شده؛ وگرنه احتمالاً دادهٔ تصادفی است (مثلاً «ID3-part1-»)
  if (major !== 2 && major !== 3 && major !== 4) return 0;
  const flags = buf[5] ?? 0;
  if (flags & 0x40) return 0; // تگ همگام‌نشده: برای امانت‌داری دست نمی‌زنیم
  const body =
    ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
  if (body <= 0 || body > ID3_MAX_TAG_BYTES) return 0;
  return body;
}

/** حذف هدر ID3v2 قبلی از ابتدای بافر کامل */
export function stripId3v2Tag(buf: Buffer): Buffer {
  const bodySize = detectId3v2TagSize(buf);
  if (bodySize === 0) return buf;
  const total = 10 + bodySize;
  if (buf.length <= total) return Buffer.alloc(0);
  return Buffer.from(buf.subarray(total));
}

function encodeId3Text(text: string): Buffer {
  // 0x00 = latin1 برای متن ASCII و 0x01 = UTF-16LE با BOM (پشتیبانی سراسری برای فارسی)
  if (!/[^\x20-\x7e]/.test(text)) {
    return Buffer.concat([Buffer.from([0x00]), Buffer.from(text, "latin1")]);
  }
  const bom = Buffer.from([0xff, 0xfe]);
  return Buffer.concat([Buffer.from([0x01]), bom, Buffer.from(text, "utf16le")]);
}

function id3Frame(id: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(10);
  header.write(id, 0, "ascii");
  header.writeUInt32BE(payload.length, 4); // v2.3: اندازهٔ ساده (نه synchsafe)
  return Buffer.concat([header, payload]);
}

/**
 * تگ استاندارد ID3v2.3 با فریم‌های TIT2 (عنوان)، TPE1 (خواننده) و APIC (کاور JPEG).
 * null برمی‌گرداند اگر چیزی برای نوشتن نباشد.
 */
export function buildId3v2Tag(meta: {
  title?: string;
  artist?: string;
  coverJpeg?: Buffer | null;
}): Buffer | null {
  const frames: Buffer[] = [];
  const title = (meta.title ?? "").trim();
  const artist = (meta.artist ?? "").trim();

  if (title && title !== "Unknown Track") {
    frames.push(id3Frame("TIT2", encodeId3Text(title.slice(0, 180))));
  }
  if (artist && artist !== "Unknown Artist") {
    frames.push(id3Frame("TPE1", encodeId3Text(artist.slice(0, 180))));
  }
  const cover = meta.coverJpeg;
  if (cover && cover.length > 0 && cover.length <= MAX_THUMB_BYTES && isJpegBuffer(cover)) {
    const payload = Buffer.concat([
      Buffer.from([0x00]), // text encoding (latin1) برای شرح
      Buffer.from("image/jpeg", "latin1"),
      Buffer.from([0x00]), // mime terminator
      Buffer.from([0x03]), // picture type: front cover
      Buffer.from([0x00]), // شرح خالی + terminator
      cover,
    ]);
    frames.push(id3Frame("APIC", payload));
  }

  if (frames.length === 0) return null;
  const body = Buffer.concat(frames);
  const header = Buffer.alloc(10);
  header.write("ID3", 0, "ascii");
  header[3] = 0x03; // ID3v2.3
  header[4] = 0x00;
  header[5] = 0x00; // بدون فلگ
  synchsafe(body.length).copy(header, 6);
  return Buffer.concat([header, body]);
}

/** تبدیل/کوچک‌سازی کاور به JPEG با ابعاد حداکثر maxPx (خروجی موقت در /tmp) */
export async function scaleCoverToJpeg(
  input: Buffer,
  maxPx = THUMB_MAX_PX,
  quality = 3
): Promise<Buffer | null> {
  if (!input.length) return null;
  const binary = resolveHandlerFfmpegBinary();
  if (!binary) return null;

  let tempDir: string | null = null;
  try {
    tempDir = await mkdtemp(join(tmpdir(), "music-cover-"));
    const inputPath = join(tempDir, "cover-in");
    const outputPath = join(tempDir, "cover.jpg");
    await writeFile(inputPath, input, { flag: "wx" });

    await runHandlerFfmpeg(binary, [
      "-i",
      inputPath,
      "-frames:v",
      "1",
      "-vf",
      `scale=${maxPx}:${maxPx}:force_original_aspect_ratio=decrease:flags=lanczos`,
      "-q:v",
      String(Math.max(2, Math.min(31, quality))),
      "-f",
      "image2",
      outputPath,
    ]);

    if (!existsSync(outputPath)) return null;
    const out = await readFile(outputPath);
    if (out.length === 0 || out.length > MAX_COVER_BYTES) return null;
    return out;
  } catch (err) {
    console.warn("cover thumbnail fallback:", err instanceof Error ? err.message : "unknown");
    return null;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * ساخت تامبنیل مطابق الزامات تلگرام: JPEG، حداکثر 320x320 (هدف 300x300) و کمتر از 200KB.
 * اگر ffmpeg موجود نباشد، فقط نسخهٔ کوچکِ آمادهٔ کاور (JPEG) پذیرفته می‌شود.
 */
export async function prepareAudioThumbnail(
  coverBuffer?: Buffer | null,
  coverThumbUrl?: string | null
): Promise<Buffer | undefined> {
  let source = coverBuffer && isJpegBuffer(coverBuffer) ? coverBuffer : undefined;

  if (coverThumbUrl && isSafeHttpUrl(coverThumbUrl)) {
    const small = await fetchCoverBuffer(coverThumbUrl, MAX_THUMB_BYTES);
    if (small && isJpegBuffer(small)) source = small;
  }
  if (!source) return undefined;

  const scaled = await scaleCoverToJpeg(source, THUMB_MAX_PX, 3);
  if (scaled && scaled.length <= MAX_THUMB_BYTES) return scaled;
  if (source.length <= MAX_THUMB_BYTES) return source;
  if (scaled) return scaled.length < source.length ? scaled : undefined;
  return undefined;
}

function resolveHandlerFfmpegBinary(): string | null {
  if (_transcodeFfmpegOverride) return "__test_ffmpeg__";
  try {
    const binary = getFfmpegBinary();
    return existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

function runHandlerFfmpeg(binary: string, args: string[]): Promise<void> {
  if (_transcodeFfmpegOverride) {
    return _transcodeFfmpegOverride(args);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      binary,
      ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] }
    );
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("ffmpeg webm transcode timed out"));
    }, WEBM_TRANSCODE_TIMEOUT_MS);

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 1000) stderr += chunk.toString("utf8").slice(0, 1000 - stderr.length);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg transcode failed (${code}): ${stderr.slice(-300)}`));
    });
  });
}

export async function transcodeWebmToM4a(webmBuffer: Buffer): Promise<Buffer | null> {
  if (!webmBuffer.length) return null;
  const binary = resolveHandlerFfmpegBinary();
  if (!binary) return null;

  let tempDir: string | null = null;
  try {
    tempDir = await mkdtemp(join(tmpdir(), "music-webm-"));
    const inputPath = join(tempDir, "input.webm");
    const outputPath = join(tempDir, "output.m4a");
    await writeFile(inputPath, webmBuffer, { flag: "wx" });

    await runHandlerFfmpeg(binary, [
      "-i",
      inputPath,
      "-vn",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-movflags",
      "+faststart",
      outputPath,
    ]);

    if (!existsSync(outputPath)) return null;
    const out = await readFile(outputPath);
    if (out.length === 0 || out.length > MAX_TELEGRAM_AUDIO_URL_BYTES) return null;
    return out;
  } catch (err) {
    console.warn("webm->m4a transcode fallback:", err instanceof Error ? err.message : "unknown");
    return null;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

type MusicReplyMeta = {
  title: string;
  artist: string;
  releaseDate?: string | null;
  durationSec?: number;
  coverUrl?: string | null;
  coverThumbUrl?: string | null;
};

type CoverAssets = {
  /** کاور باکیفیت برای پیام اول (تا سقف 2MB) */
  full?: Buffer;
  /** JPEG حداکثر 320x320 و کمتر از 200KB برای thumbnail فایل صوتی */
  thumb?: Buffer;
  /** file_id تلگرام کاور (برای ارسال فوری در مراجعات کش‌شده) */
  fileId?: string;
};

/**
 * پیام اول: تصویر کاور با کپشن بولد.
 * اگر کاوری پیدا نشود (یا تلگرام بپذیرد نشود) همان کپشن به‌صورت پیام متنی ارسال می‌شود.
 */
async function sendMusicCoverMessage(
  ctx: Context,
  meta: MusicReplyMeta,
  replyToId: number,
  cover: CoverAssets
): Promise<{ messageId: number; coverFileId?: string }> {
  const caption = buildMusicCaptionHtml(meta);
  const photo: string | InputFile | undefined = cover.fileId
    ? cover.fileId
    : cover.full && cover.full.length > 0
      ? new InputFile(cover.full, "cover.jpg")
      : isSafeHttpUrl(meta.coverUrl)
        ? meta.coverUrl
        : undefined;

  if (photo) {
    try {
      const msg = await ctx.replyWithPhoto(photo, {
        caption,
        parse_mode: "HTML",
        reply_parameters: { message_id: replyToId },
      });
      const sizes = msg.photo?.length ? msg.photo : undefined;
      const fileId = sizes?.[sizes.length - 1]?.file_id;
      return { messageId: msg.message_id, coverFileId: typeof fileId === "string" ? fileId : undefined };
    } catch (err) {
      if (err instanceof UserError) throw err;
      if (
        err instanceof GrammyError &&
        (err.error_code === 401 || err.error_code === 403 || err.error_code === 429)
      ) {
        throw err;
      }
      // کاور خراب/بیش‌ازحد بزرگ: پیام اول به‌صورت متن ارسال می‌شود
      console.warn(
        "music cover photo failed, falling back to text:",
        err instanceof Error ? err.message : "unknown"
      );
    }
  }

  const textMsg = await ctx.reply(caption, {
    ...HTML,
    reply_parameters: { message_id: replyToId },
  });
  return { messageId: textMsg.message_id };
}

/** پیام دوم: فایل صوتی بدون هیچ کپشنی (title/performer/thumbnail روی خود فایل) */
async function sendMusicAudioMessage(
  ctx: Context,
  audio: string | InputFile,
  meta: MusicReplyMeta,
  thumb?: Buffer,
  replyToMessageId?: number,
  deliveryType: "audio" | "document" = "audio"
) {
  const reply = replyToMessageId ? { reply_parameters: { message_id: replyToMessageId } } : {};
  if (deliveryType === "document") {
    return await ctx.replyWithDocument(audio, {
      ...reply,
      caption: "این نسخه با فرمت اصلی برای حفظ فایل ارسال شده؛ ممکن است در بخش Music Player نمایش داده نشود.",
    });
  }
  return await ctx.replyWithAudio(audio, {
    title: meta.title.slice(0, 64),
    performer: meta.artist !== "Unknown Artist" ? meta.artist.slice(0, 64) : undefined,
    duration: meta.durationSec,
    thumbnail: thumb && thumb.length > 0 ? new InputFile(thumb, "cover.jpg") : undefined,
    ...reply,
  });
}

async function resolveCoverAssets(
  meta: MusicReplyMeta,
  extraCoverUrl?: string | null
): Promise<CoverAssets> {
  const coverUrl = meta.coverUrl ?? extraCoverUrl ?? null;
  const full = await fetchCoverBuffer(coverUrl ?? undefined, MAX_COVER_BYTES);
  const thumb = await prepareAudioThumbnail(full, meta.coverThumbUrl);
  return { full, thumb };
}

function applyId3v2ToMp3Buffer(buf: Buffer, meta: MusicReplyMeta, thumb?: Buffer): Buffer {
  const tag = buildId3v2Tag({ title: meta.title, artist: meta.artist, coverJpeg: thumb ?? null });
  const stripped = stripId3v2Tag(buf);
  if (!tag) return stripped === buf ? buf : stripped;
  return Buffer.concat([tag, stripped]);
}

/**
 * استریم فایل صوتی با بازنویسی هدر ID3v2 (حذف تگ تبلیغاتی + افزودن TIT2/TPE1/APIC استاندارد).
 */
export async function* createId3RewrittenMp3Stream(
  source: AsyncIterable<Uint8Array>,
  meta: MusicReplyMeta,
  thumb?: Buffer
): AsyncGenerator<Buffer> {
  const tag = buildId3v2Tag({ title: meta.title, artist: meta.artist, coverJpeg: thumb ?? null });
  let pending: Uint8Array | null = null;
  let headerChecked = false;
  let bytesToSkip = 0;
  let total = 0;

  for await (const raw of source) {
    if (!raw || raw.byteLength === 0) continue;
    let chunk = raw;

    if (!headerChecked) {
      pending = pending ? Buffer.concat([pending, chunk]) : chunk;
      if (pending.length < 10) {
        continue; // هنوز هدر کامل نشده
      }
      headerChecked = true;
      const bodySize = tag ? detectId3v2TagSize(pending) : 0;
      chunk = pending;
      pending = null;
      if (tag) {
        // تگ استاندارد تازه همیشه در ابتدای استریم می‌نشیند و هدر تبلیغاتی رد می‌شود
        yield tag;
      }
      if (bodySize > 0) {
        bytesToSkip = 10 + bodySize;
      }
    }

    if (bytesToSkip > 0) {
      if (chunk.byteLength <= bytesToSkip) {
        bytesToSkip -= chunk.byteLength;
        continue;
      }
      chunk = chunk.subarray(bytesToSkip);
      bytesToSkip = 0;
    }

    total += chunk.byteLength;
    if (total > MAX_TELEGRAM_AUDIO_URL_BYTES) {
      throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
    }
    yield Buffer.from(chunk);
  }

  if (!headerChecked && pending && pending.byteLength > 0) {
    const bodySize = tag ? detectId3v2TagSize(pending) : 0;
    const start = bodySize > 0 ? Math.min(pending.length, 10 + bodySize) : 0;
    if (tag) yield tag;
    const rest = pending.subarray(start);
    if (rest.byteLength > 0) {
      total += rest.byteLength;
      if (total > MAX_TELEGRAM_AUDIO_URL_BYTES) {
        throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
      }
      yield Buffer.from(rest);
    }
  }
}

/**
 * آماده‌سازی فایل صوتی برای آپلود سمت سرور (InputFile).
 * طبق مستندات تلگرام، ارسال با URL خام «thumbnail» را نادیده می‌گیرد و تگ‌های
 * تبلیغاتی MP3 مبدأ باقی می‌ماند؛ بنابراین بار اول همیشه بافر/استریم سرور آپلود می‌شود.
 */
type PreparedMusicUpload = {
  file: InputFile;
  deliveryType: "audio" | "document";
  evidence?: MusicAudioEvidence;
};

async function collectAudioResponse(response: Response): Promise<Buffer> {
  if (!response.ok || !response.body) throw new Error(`Stream fetch failed (${response.status})`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_TELEGRAM_AUDIO_URL_BYTES) {
    throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > MAX_TELEGRAM_AUDIO_URL_BYTES) {
        await reader.cancel().catch(() => {});
        throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** دریافت کامل و بررسی همان بایت‌هایی که به تلگرام آپلود می‌شوند؛ بدون encode مجدد. */
async function prepareAudioUpload(
  candidate: SourcedMp3,
  meta: MusicReplyMeta,
  _cover: CoverAssets
): Promise<PreparedMusicUpload> {
  if (!isSafeHttpUrl(candidate.mp3Url)) throw new Error("Unsafe audio URL");

  let bytes: Buffer;
  let contentType = "audio/mpeg";
  if (isHlsPlaylistUrl(candidate.mp3Url)) {
    bytes = await assembleHlsMp3Buffer(candidate.mp3Url, candidate.requestHeaders);
  } else {
    const response = await fetch(candidate.mp3Url, {
      redirect: "follow",
      signal: AbortSignal.timeout(STREAM_FALLBACK_TIMEOUT_MS),
      headers: { "User-Agent": DEFAULT_AUDIO_FETCH_UA, ...(candidate.requestHeaders ?? {}) },
    });
    contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (/mpegurl/.test(contentType)) {
      const finalUrl = response.url && isSafeHttpUrl(response.url) ? response.url : candidate.mp3Url;
      await response.body?.cancel().catch(() => {});
      bytes = await assembleHlsMp3Buffer(finalUrl, candidate.requestHeaders);
    } else {
      if (contentType.includes("text/html") || contentType.includes("application/json")) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Upstream returned non-audio (${contentType})`);
      }
      if (!response.ok || !response.body) throw new Error(`Stream fetch failed (${response.status})`);
      const reader = response.body.getReader();
      const first = await reader.read();
      if (first.done || !first.value || isBogusUpstreamPayload(first.value, contentType)) {
        await reader.cancel().catch(() => {});
        throw new Error("Upstream returned empty or non-audio payload");
      }
      const rest = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(first.value!);
          void (async () => {
            try {
              for (;;) {
                const part = await reader.read();
                if (part.done) break;
                if (part.value) controller.enqueue(part.value);
              }
              controller.close();
            } catch (error) { controller.error(error); }
            finally { reader.releaseLock(); }
          })();
        },
        cancel() { return reader.cancel(); },
      });
      bytes = await collectAudioResponse(new Response(rest, { headers: { "content-type": contentType } }));
    }
  }

  if (!bytes.length || isBogusUpstreamPayload(bytes.subarray(0, 512), contentType)) {
    throw new Error("Downloaded payload is empty or not audio");
  }
  if (bytes.length > MAX_TELEGRAM_AUDIO_URL_BYTES) {
    throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
  }
  const ext = detectAudioContainerExt(bytes.subarray(0, 64), contentType, candidate.fileExtension);
  const digest = createHash("sha256").update(bytes).digest("hex");
  let evidence: MusicAudioEvidence | undefined;
  let codec: string | null = null;
  let tempDir: string | undefined;
  try {
    tempDir = await mkdtemp(join(tmpdir(), "music-audio-probe-"));
    const inputPath = join(tempDir, `input.${ext}`);
    await writeFile(inputPath, bytes, { flag: "wx" });
    const info = await probeMedia(inputPath, { timeoutMs: 7_000 });
    if (!info.hasAudio || !info.audioCodec) throw new Error("Probe found no audio stream");
    codec = info.audioCodec.toLowerCase();
    const streamRate = info.audioBitRate;
    const estimatedRate = info.durationSec && info.durationSec > 0
      ? Math.round(bytes.length * 8 / info.durationSec)
      : null;
    evidence = {
      status: info.probeSource === "ffprobe" ? "probed" : "header-only",
      codec,
      container: info.containerFormat,
      sampleRate: info.audioSampleRate,
      channels: info.audioChannels,
      durationSec: info.durationSec,
      sizeBytes: bytes.length,
      encodedBitRate: streamRate ?? estimatedRate,
      bitRateMethod: streamRate ? "ffprobe-stream" : estimatedRate ? "container-average-estimate" : "unavailable",
      probeSource: info.probeSource,
      sha256: digest,
      transformation: "direct",
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    // Probe absence/failure does not block delivery, but the result is never marked verified/cached.
    console.warn("music file probe unavailable:", error instanceof Error ? error.message : "unknown");
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  // Telegram Audio compatibility is based on the actual probed codec, not a provider label.
  const deliveryType: "audio" | "document" = codec === "mp3" || (codec === "aac" && ext === "m4a") ? "audio" : "document";
  const file = new InputFile(bytes, safeAudioFilename(meta.artist, meta.title, ext));
  return { file, deliveryType, evidence };
}

async function sendSingleAudioCandidate(
  ctx: Context,
  candidate: SourcedMp3,
  meta: MusicReplyMeta,
  cover: CoverAssets,
  replyToMessageId?: number
) {
  const upload = await prepareAudioUpload(candidate, meta, cover);
  const sent = await sendMusicAudioMessage(
    ctx,
    upload.file,
    { ...meta, durationSec: meta.durationSec ?? candidate.durationSec },
    cover.thumb,
    replyToMessageId,
    upload.deliveryType
  );
  return { sent, deliveryType: upload.deliveryType, audioEvidence: upload.evidence };
}

function formatMp3NotFoundOutcome(track: {
  artist: string;
  title: string;
  youtubeUrl?: string;
}): { ok: false; errorText: string; youtubeUrl?: string } {
  const label =
    track.artist !== "Unknown Artist"
      ? `${escapeHtml(track.artist)} - ${escapeHtml(track.title)}`
      : escapeHtml(track.title);
  return {
    ok: false,
    errorText: `🎵 <b>${label}</b> رو پیدا کردم، ولی لینک MP3‌ش باز نشد.\n👇 از این لینک گوش بده`,
    youtubeUrl: track.youtubeUrl,
  };
}

async function deliverMusicResolution(
  ctx: Context,
  resolution: MusicResolution,
  replyToId: number,
  retryFresh?: () => Promise<MusicResolution>
): Promise<{ ok: boolean; errorText?: string; youtubeUrl?: string }> {
  const startedAt = Date.now();
  const kind = resolution.kind === "cache-hit" ? "cache" : "cold";
  const initialSource = resolution.kind === "sourced" ? resolution.mp3.source : undefined;
  try {
    const outcome = await deliverMusicResolutionInternal(ctx, resolution, replyToId, retryFresh);
    console.info(JSON.stringify({
      event: "music_delivery_timing",
      kind,
      ok: outcome.ok,
      elapsedMs: Date.now() - startedAt,
      source: initialSource,
      deliveryType: resolution.kind === "cache-hit" ? resolution.entry.deliveryType : undefined,
      at: new Date().toISOString(),
    }));
    return outcome;
  } catch (error) {
    console.info(JSON.stringify({
      event: "music_delivery_timing",
      kind,
      ok: false,
      elapsedMs: Date.now() - startedAt,
      source: initialSource,
      failed: true,
      at: new Date().toISOString(),
    }));
    throw error;
  }
}

async function deliverMusicResolutionInternal(
  ctx: Context,
  resolution: MusicResolution,
  replyToId: number,
  retryFresh?: () => Promise<MusicResolution>
): Promise<{ ok: boolean; errorText?: string; youtubeUrl?: string }> {
  if (resolution.kind === "unsupported_playlist") {
    return {
      ok: false,
      errorText:
        "🎵 این لینک پلی‌لیست/آلبومه و من فقط تک‌آهنگ دانلود می‌کنم.\nلینک مستقیم خودِ آهنگ رو بفرست، یا اسم خواننده و آهنگ رو بنویس.",
    };
  }

  if (resolution.kind === "not-found") {
    if (resolution.reason === "timeout") {
      return {
        ok: false,
        errorText:
          "⏱ جستجو این بار طول کشید و کامل نشد.\nیه بار دیگه امتحان کن؛ اگه باز هم نشد، اسم خواننده + آهنگ رو دقیق بنویس.",
      };
    }
    if (resolution.reason === "shazam_no_match") {
      return {
        ok: false,
        errorText:
          "🎧 از روی این صدا نتونستم آهنگ رو بشناسم.\nبخش واضح‌تر و بلندتری (۵ تا ۱۰ ثانیه) بفرست، یا اسم آهنگ و خواننده رو بنویس.",
      };
    }
    if (resolution.reason === "mp3_not_found" && resolution.track) {
      return formatMp3NotFoundOutcome(resolution.track);
    }
    return {
      ok: false,
      errorText:
        "🔎 این آهنگ رو پیدا نکردم.\nاسم آهنگ، اسم خواننده یا یه تیکه از شعر رو دقیق‌تر بنویس.",
    };
  }

  if (resolution.kind === "cache-hit") {
    const { entry } = resolution;
    const meta: MusicReplyMeta = {
      title: entry.title,
      artist: entry.artist,
      releaseDate: entry.releaseDate ?? null,
      durationSec: entry.durationSec ?? undefined,
      coverUrl: entry.coverUrl ?? null,
      coverThumbUrl: entry.coverThumbUrl ?? null,
    };

    // تامبنیل صوت از کش‌فایلید خوانده نمی‌شود (سایز تلگرام برای thumbnail محدود است)
    const cachedThumbSource = meta.coverThumbUrl
      ? undefined
      : await fetchCoverBuffer(entry.coverUrl ?? undefined, MAX_THUMB_BYTES).catch(() => undefined);
    const cover: CoverAssets = {
      fileId: entry.coverFileId ?? undefined,
      thumb: await prepareAudioThumbnail(cachedThumbSource, meta.coverThumbUrl),
    };

    let coverMessage: { messageId: number; coverFileId?: string } | null = null;
    try {
      // ۱) پیام اول: کاور + کپشن بولد  ۲) پیام دوم: فایل صوتی کش‌شده بدون کپشن
      coverMessage = await sendMusicCoverMessage(ctx, meta, replyToId, cover);
      await sendMusicAudioMessage(
        ctx,
        entry.telegramFileId,
        meta,
        cover.thumb,
        coverMessage.messageId,
        entry.deliveryType ?? "audio"
      );
      await recordMusicCacheHit(entry.cacheKey);
      return { ok: true };
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 400 && retryFresh) {
        console.warn("stale cached file_id invalidated:", entry.cacheKey);
        if (coverMessage && ctx.chat) {
          await ctx.api.deleteMessage(ctx.chat.id, coverMessage.messageId).catch(() => {});
        }
        await invalidateMusicCache(entry.cacheKey, entry.youtubeId, resolution.rawQuery);
        const fresh = await retryFresh();
        return await deliverMusicResolution(ctx, fresh, replyToId);
      }
      throw err;
    }
  }

  // resolution.kind === "sourced"
  const { mp3, fallbacks, rawQuery, allowLyricAlias } = resolution;
  let track = resolution.track;
  const candidateQueue: SourcedMp3[] = [mp3, ...(fallbacks ?? [])];
  let lazyFallbacksLoaded = Boolean(fallbacks && fallbacks.length > 0);
  let secondaryYoutubeLoaded = false;

  let replyMeta: MusicReplyMeta = {
    title: track.title,
    artist: track.artist,
    releaseDate: track.releaseDate ?? null,
    durationSec: track.durationSec,
    coverUrl: track.coverUrl ?? mp3.coverUrl ?? null,
    coverThumbUrl: track.coverThumbUrl ?? mp3.coverThumbUrl ?? null,
  };

  // کاور و تامبنیل یک‌بار ساخته و بین همهٔ نامزدها به اشتراک گذاشته می‌شوند
  const sharedCover: CoverAssets = await resolveCoverAssets(replyMeta, mp3.coverUrl);

  // پیام اول (کاور + کپشن بولد) پیش از آپلود صوت ارسال می‌شود
  let coverMessage = await sendMusicCoverMessage(ctx, replyMeta, replyToId, sharedCover);

  let sent: Awaited<ReturnType<typeof sendSingleAudioCandidate>>["sent"] | null = null;
  let deliveredEvidence: MusicAudioEvidence | undefined;
  let deliveredType: "audio" | "document" = "audio";
  let deliveredSource: SourcedMp3 = mp3;
  let idx = 0;
  let lastTooLargeError: UserError | null = null;

  while (idx < candidateQueue.length) {
    const current = candidateQueue[idx++];
    try {
      if (!sharedCover.full && !sharedCover.thumb && current.coverUrl && current.coverUrl !== replyMeta.coverUrl) {
        const extra = await resolveCoverAssets(
          { ...replyMeta, coverUrl: current.coverUrl, coverThumbUrl: current.coverThumbUrl },
          current.coverUrl
        );
        sharedCover.full = extra.full;
        sharedCover.thumb = extra.thumb;
      }
      const result = await sendSingleAudioCandidate(
        ctx,
        current,
        { ...replyMeta, durationSec: track.durationSec ?? current.durationSec },
        sharedCover,
        coverMessage.messageId
      );
      sent = result.sent;
      deliveredEvidence = result.audioEvidence;
      deliveredType = result.deliveryType;
      deliveredSource = current;
      break;
    } catch (err) {
      if (err instanceof UserError && !(err.message.includes("۵۰") || err.message.includes("50"))) {
        throw err;
      }
      // فایل بزرگ‌تر از سقف تلگرام (>۵۰MB) این نامزد را رد می‌کند، نه کل تحویل را؛
      // نامزدهای بعدی (و fallbackهای تنبل) شانس دارند فایل کوچک‌تری بدهند
      const isTooLarge =
        err instanceof UserError &&
        (err.message.includes("۵۰") || err.message.includes("50"));
      if (isTooLarge) lastTooLargeError = err;
      if (
        err instanceof GrammyError &&
        (err.error_code === 401 || err.error_code === 403 || err.error_code === 429)
      ) {
        throw err;
      }
      console.warn(
        `music candidate delivery failed (${current.source}):`,
        err instanceof Error ? err.message : "unknown"
      );

      // If primary persian/cobalt/soundcloud link was dead, lazily load multi-provider & secondary YT fallbacks
      if (!lazyFallbacksLoaded && idx >= candidateQueue.length) {
        lazyFallbacksLoaded = true;
        if (!track.youtubeUrl) {
          const ytMatch = await searchYoutubeTrack(
            `${track.artist !== "Unknown Artist" ? track.artist : ""} ${track.title}`.trim(),
            { expectedTitle: track.title, expectedArtist: track.artist }
          ).catch(() => null);
          if (ytMatch) {
            track = {
              ...track,
              youtubeId: ytMatch.youtubeId,
              youtubeUrl: ytMatch.youtubeUrl,
              durationSec: track.durationSec ?? ytMatch.durationSec,
              coverUrl: track.coverUrl ?? ytMatch.coverUrl,
            };
          }
        }
        const extra = await resolveMultiProviderAudio(track, { rawQuery }).catch(() => null);
        if (extra) {
          for (const item of [extra.primary, ...extra.fallbacks]) {
            if (!candidateQueue.some((c) => c.mp3Url === item.mp3Url)) {
              candidateQueue.push(item);
            }
          }
        }
      }

      if (!secondaryYoutubeLoaded && idx >= candidateQueue.length && track.youtubeUrl) {
        secondaryYoutubeLoaded = true;
        const secondaryHits = await fetchSecondaryYoutubeMp3(track.youtubeUrl, track.title).catch(
          () => []
        );
        for (const item of secondaryHits) {
          if (!candidateQueue.some((c) => c.mp3Url === item.mp3Url)) {
            candidateQueue.push(item);
          }
        }
      }
    }
  }

  if (!sent) {
    // هیچ منبعی فایل صوتی نداد؛ پیام کاور تنها می‌ماند و یتیم می‌شود، پس حتماً حذفش می‌کنیم
    if (ctx.chat && coverMessage) {
      await ctx.api.deleteMessage(ctx.chat.id, coverMessage.messageId).catch(() => {});
    }
    if (lastTooLargeError) {
      return { ok: false, errorText: lastTooLargeError.message };
    }
    return formatMp3NotFoundOutcome(track);
  }

  console.info(JSON.stringify({
    event: "music_audio_upload_accepted",
    provider: deliveredSource.source,
    deliveryType: deliveredType,
    telegramAccepted: true,
    bytes: deliveredEvidence?.sizeBytes,
    sha256: deliveredEvidence?.sha256,
    probeStatus: deliveredEvidence?.status ?? "unverified",
    at: new Date().toISOString(),
  }));

  const deliveredAudio = "audio" in sent ? sent.audio : undefined;
  const deliveredDocument = "document" in sent ? sent.document : undefined;
  const telegramFileId = deliveredAudio?.file_id ?? deliveredDocument?.file_id;
  if (telegramFileId && deliveredEvidence?.status === "probed") {
    await saveMusicCache(
      {
        cacheKey: track.cacheKey,
        title: track.title,
        artist: track.artist,
        source: deliveredSource.source,
        youtubeId: track.youtubeId ?? null,
        youtubeUrl: track.youtubeUrl ?? null,
        mp3Url: deliveredSource.mp3Url,
        telegramFileId,
        durationSec: deliveredAudio?.duration ?? deliveredEvidence.durationSec ?? track.durationSec ?? deliveredSource.durationSec ?? null,
        audioEvidence: deliveredEvidence,
        deliveryType: deliveredType,
        coverUrl: track.coverUrl ?? deliveredSource.coverUrl ?? null,
        coverThumbUrl: track.coverThumbUrl ?? deliveredSource.coverThumbUrl ?? null,
        coverFileId: coverMessage.coverFileId ?? null,
        releaseDate: replyMeta.releaseDate ?? deliveredSource.releaseDate ?? null,
      },
      rawQuery,
      { allowLyricAlias: Boolean(allowLyricAlias) }
    );
  }

  return { ok: true };
}

async function runWithSearchStatus(
  ctx: Context,
  replyToId: number,
  work: () => Promise<{ ok: boolean; errorText?: string; youtubeUrl?: string }>
) {
  const statusMsg = await ctx
    .reply("🎧 دارم می‌گردم…", {
      reply_parameters: { message_id: replyToId },
    })
    .catch(() => null);

  await ctx.replyWithChatAction("upload_voice").catch(() => {});

  try {
    const outcome = await work();
    if (outcome.ok) {
      if (statusMsg && ctx.chat) {
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
      }
      return;
    }

    const kb = outcome.youtubeUrl
      ? new InlineKeyboard().url("🎬 گوش دادن در یوتیوب", outcome.youtubeUrl)
      : undefined;
    const text = outcome.errorText ?? "🤔 چیزی پیدا نشد.";

    if (statusMsg && ctx.chat) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, text, {
          ...HTML,
          reply_markup: kb,
        })
        .catch(async () => {
          await ctx.reply(text, { ...HTML, reply_markup: kb });
        });
    } else {
      await ctx.reply(text, { ...HTML, reply_markup: kb });
    }
  } catch (err) {
    const userMessage =
      err instanceof UserError
        ? err.message
        : "😕 یه خطایی توی پردازش افتاد.\nچند لحظه دیگه دوباره امتحان کن.";

    if (!(err instanceof UserError)) {
      console.error("music handler error:", err instanceof Error ? err.message : "unknown");
      await logOperationalError("music.pipeline", err);
    }

    if (statusMsg && ctx.chat) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, userMessage)
        .catch(async () => {
          await ctx.reply(userMessage);
        });
    } else {
      await ctx.reply(userMessage);
    }
  }
}

async function ensureMusicEnabled(ctx: Context): Promise<boolean> {
  const uid = ctx.from?.id;
  if (!uid) return false;
  if ((await isFeatureEnabled("music")) || (await isAdminUser(uid))) return true;
  await ctx.reply("⏸ بخش موزیک فعلاً غیرفعاله.");
  return false;
}


/**
 * بالک ادمین: لینک آرتیست اسپاتیفای → دانلود یکی‌یکی آهنگ‌ها و ذخیره روی تلگرام.
 * هر فایل به چت ادمین ارسال می‌شود تا روی سرور تلگرام ذخیره شود، file_id در کش
 * ثبت و پیام بلافاصله حذف می‌شود؛ کاربران بعدی همان آهنگ را فوری از کش می‌گیرند.
 */
async function handleSpotifyArtistBulk(
  ctx: Context,
  artistId: string,
  replyToId: number
): Promise<void> {
  const userId = ctx.from?.id;
  if (!userId || !ctx.chat) return;

  if (!(await acquireBulkLock(userId))) {
    await ctx
      .reply("⏳ یک عملیات بالک دیگر در حال اجراست؛ صبر کن تموم بشه.", {
        reply_parameters: { message_id: replyToId },
      })
      .catch(() => {});
    return;
  }

  const statusMsg = await ctx
    .reply("🎧 دارم آهنگ‌های آرتیست رو از اسپاتیفای می‌گیرم…", {
      reply_parameters: { message_id: replyToId },
    })
    .catch(() => null);

  const editStatus = async (text: string) => {
    if (statusMsg && ctx.chat) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, text, { ...HTML })
        .catch(() => {});
    }
  };

  try {
    const fetched = await fetchSpotifyArtistTracks(artistId, 10).catch(() => null);
    if (!fetched || !fetched.tracks.length) {
      await editStatus("❌ آهنگی از این آرتیست پیدا نشد.");
      return;
    }

    const { artist, tracks } = fetched;
    let cachedCount = 0;
    let skipped = 0;
    let failed = 0;
    await editStatus(
      `🎧 بالک <b>${escapeHtml(artist)}</b>: ۰/${tracks.length} — در حال دانلود…`
    );

    for (let i = 0; i < tracks.length; i++) {
      const ref = tracks[i];
      try {
        const cacheKey = buildTrackCacheKey(ref.artist, ref.title);
        const existing = await lookupMusicCache({ cacheKey }).catch(() => null);
        if (existing) {
          skipped++;
        } else {
          const track: IdentifiedTrack = {
            title: ref.title,
            artist: ref.artist,
            cacheKey,
            isPersian:
              isPersianText(`${ref.artist} ${ref.title}`) ||
              isLikelyPersianTrack(ref.artist, ref.title),
            durationSec: ref.durationSec,
            coverUrl: ref.coverUrl,
            identifiedBy: "spotify",
          };
          const sourced = await sourceMp3ForTrack(track, {
            rawQuery: `${ref.artist} - ${ref.title}`,
          }).catch(() => null);

          let delivered: SourcedMp3 | null = null;
          let telegramFileId: string | null = null;
          let sentDuration: number | undefined;
          let sentEvidence: MusicAudioEvidence | undefined;
          let sentDeliveryType: "audio" | "document" = "audio";
          if (sourced) {
            const meta: MusicReplyMeta = {
              title: sourced.track.title,
              artist: sourced.track.artist,
              releaseDate: sourced.track.releaseDate ?? null,
              durationSec: sourced.track.durationSec ?? sourced.mp3.durationSec,
              coverUrl: sourced.track.coverUrl ?? sourced.mp3.coverUrl ?? null,
              coverThumbUrl: sourced.track.coverThumbUrl ?? sourced.mp3.coverThumbUrl ?? null,
            };
            const cover = await resolveCoverAssets(meta, sourced.mp3.coverUrl).catch(
              () => ({}) as CoverAssets
            );
            const queue = [sourced.mp3, ...(sourced.fallbacks ?? [])].slice(0, 3);
            for (const candidate of queue) {
              try {
                const result = await sendSingleAudioCandidate(ctx, candidate, meta, cover);
                const sent = result.sent;
                const audioMessage = "audio" in sent ? sent.audio : undefined;
                const documentMessage = "document" in sent ? sent.document : undefined;
                const fid = audioMessage?.file_id ?? documentMessage?.file_id;
                if (fid) {
                  telegramFileId = fid;
                  delivered = candidate;
                  sentDuration = audioMessage?.duration ?? result.audioEvidence?.durationSec ?? undefined;
                  sentEvidence = result.audioEvidence;
                  sentDeliveryType = result.deliveryType;
                  // پیام فایل در چت ادمین می‌ماند فقط تا ذخیره روی تلگرام؛ بعد حذفش می‌کنیم
                  await ctx.api.deleteMessage(ctx.chat.id, sent.message_id).catch(() => {});
                  break;
                }
              } catch {
                // نامزد بعدی را امتحان می‌کنیم
              }
            }
          }

          if (sourced && delivered && telegramFileId && sentEvidence?.status === "probed") {
            await saveMusicCache(
              {
                cacheKey: sourced.track.cacheKey,
                title: sourced.track.title,
                artist: sourced.track.artist,
                source: delivered.source,
                youtubeId: sourced.track.youtubeId ?? null,
                youtubeUrl: sourced.track.youtubeUrl ?? null,
                mp3Url: delivered.mp3Url,
                telegramFileId,
                durationSec:
                  sentDuration ?? sourced.track.durationSec ?? delivered.durationSec ?? null,
                audioEvidence: sentEvidence,
                deliveryType: sentDeliveryType,
                coverUrl: sourced.track.coverUrl ?? delivered.coverUrl ?? null,
                coverThumbUrl: sourced.track.coverThumbUrl ?? delivered.coverThumbUrl ?? null,
                coverFileId: null,
                releaseDate: sourced.track.releaseDate ?? delivered.releaseDate ?? null,
              },
              undefined
            ).catch(() => {});
            cachedCount++;
          } else {
            failed++;
          }
        }
      } catch {
        failed++;
      }

      await editStatus(
        `🎧 بالک <b>${escapeHtml(artist)}</b>: ${i + 1}/${tracks.length}\n` +
          `✅ کش‌شده: ${cachedCount} · ⏭ از قبل: ${skipped} · ❌ ناموفق: ${failed}\n` +
          `آخرین: ${escapeHtml(ref.title)}`
      );
    }

    await editStatus(
      `✅ بالک <b>${escapeHtml(artist)}</b> تمام شد (${tracks.length} آهنگ):\n` +
        `✅ کش‌شده: ${cachedCount} · ⏭ از قبل موجود: ${skipped} · ❌ ناموفق: ${failed}`
    );
  } finally {
    await releaseBulkLock(userId);
  }
}

export async function handleMusicText(ctx: Context): Promise<void> {
  const msg = ctx.message;
  const userId = ctx.from?.id;
  if (!msg || !("text" in msg) || !msg.text || !userId) return;

  if (!(await ensureMusicEnabled(ctx))) {
    await clearMode(userId);
    return;
  }

  const query = msg.text.trim();
  if (query.length < 2 || query.length > MAX_MUSIC_TEXT_CHARS) {
    await ctx.reply("🎵 اسم آهنگ، اسم خواننده، لینک یا یه تیکه از شعر رو بفرست (۲ تا ۲۰۰۰ نویسه).", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  // لینک آرتیست اسپاتیفای: ادمین ← بالک دانلود و کش روی تلگرام؛ کاربر عادی ← راهنما
  const parsedLink = parseMusicLink(query);
  if (parsedLink?.kind === "spotify_artist") {
    if (await isAdminUser(userId)) {
      await handleSpotifyArtistBulk(ctx, parsedLink.artistId, msg.message_id);
    } else {
      await ctx.reply(
        "🎵 این لینک صفحهٔ یک آرتیسته.\nاسم آهنگ و خواننده رو بفرست تا پیداش کنم.",
        { reply_parameters: { message_id: msg.message_id } }
      );
    }
    return;
  }

  if (!(await acquireMusicLock(userId))) {
    await ctx.reply("⏳ جستجوی قبلیت هنوز تموم نشده؛\nچند لحظه صبر کن.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  try {
    await runWithSearchStatus(ctx, msg.message_id, async () => {
      const resolution = await resolveMusicFromText(query);
      return await deliverMusicResolution(ctx, resolution, msg.message_id, () =>
        resolveMusicFromText(query, { bypassCache: true })
      );
    });
  } finally {
    await releaseMusicLock(userId);
  }
}

async function handleMusicMedia(
  ctx: Context,
  file: { fileId: string; fileSize?: number; durationSec?: number; filenameHint: string }
) {
  const msg = ctx.message;
  const userId = ctx.from?.id;
  if (!msg || !userId) return;

  if (!(await ensureMusicEnabled(ctx))) {
    await clearMode(userId);
    return;
  }

  if (file.fileSize !== undefined && file.fileSize > MAX_MUSIC_INPUT_BYTES) {
    await ctx.reply("📦 فایل صدا یا ویدیو نباید بیشتر از ۲۰ مگابایت باشه.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  if (!(await acquireMusicLock(userId))) {
    await ctx.reply("⏳ جستجوی قبلیت هنوز تموم نشده؛\nچند لحظه صبر کن.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  try {
    await runWithSearchStatus(ctx, msg.message_id, async () => {
      const buffer = await downloadTelegramFile(
        ctx.api,
        file.fileId,
        MAX_MUSIC_INPUT_BYTES,
        25_000
      );
      const resolution = await resolveMusicFromMedia(buffer, {
        durationSec: file.durationSec,
        filenameHint: file.filenameHint,
      });
      return await deliverMusicResolution(ctx, resolution, msg.message_id, () =>
        resolveMusicFromMedia(buffer, {
          durationSec: file.durationSec,
          filenameHint: file.filenameHint,
          bypassCache: true,
        })
      );
    });
  } finally {
    await releaseMusicLock(userId);
  }
}

export function registerMusic(
  bot: Bot,
  options?: { beforeEnter?: (ctx: Context) => Promise<void> }
) {
  const enterMusicMode = async (ctx: Context) => {
    const uid = ctx.from?.id;
    if (!uid) return;
    if (options?.beforeEnter) {
      await options.beforeEnter(ctx).catch(() => {});
    } else {
      await clearMode(uid).catch(() => {});
    }
    await setMusicMode(uid);
    if (await sendButtonIntro(ctx, "music", cancelMenu("اسم آهنگ، شعر، ویس یا لینک بفرست 🎵"))) return;
    await sendMusicGuide(ctx);
  };

  bot.hears(BTN.music, enterMusicMode);

  bot.callbackQuery("menu:music", async (ctx) => {
    await ctx.answerCallbackQuery();
    await enterMusicMode(ctx);
  });

  bot.callbackQuery("music:cancel", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "✖️ لغو شد" });
    await clearMode(ctx.from.id).catch(() => {});
    await ctx.deleteMessage().catch(async () => {
      await ctx.reply("🏠 برگشتی به منوی اصلی.", {
        reply_markup: mainMenu(await isAdminUser(ctx.from.id)),
      });
    });
  });

  bot.on("message:voice", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid || (await getMode(uid)) !== "music") return next();
    const voice = ctx.message.voice;
    await handleMusicMedia(ctx, {
      fileId: voice.file_id,
      fileSize: voice.file_size,
      durationSec: voice.duration,
      filenameHint: "voice.ogg",
    });
  });

  bot.on("message:audio", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid || (await getMode(uid)) !== "music") return next();
    const audio = ctx.message.audio;
    await handleMusicMedia(ctx, {
      fileId: audio.file_id,
      fileSize: audio.file_size,
      durationSec: audio.duration,
      filenameHint: audio.file_name || "audio.mp3",
    });
  });

  bot.on("message:video", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid || (await getMode(uid)) !== "music") return next();
    const video = ctx.message.video;
    await handleMusicMedia(ctx, {
      fileId: video.file_id,
      fileSize: video.file_size,
      durationSec: video.duration,
      filenameHint: video.file_name || "video.mp4",
    });
  });

  bot.on("message:video_note", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid || (await getMode(uid)) !== "music") return next();
    const note = ctx.message.video_note;
    await handleMusicMedia(ctx, {
      fileId: note.file_id,
      fileSize: note.file_size,
      durationSec: note.duration,
      filenameHint: "videonote.mp4",
    });
  });
}
