import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import type { InlineKeyboardMarkup, Message } from "grammy/types";
import { isFeatureEnabled, sendButtonIntro } from "../adminControls";
import { isAdminUser } from "../admins";
import { UserError } from "../errors";
import { ffmpegBinary, FfprobeUnavailableError, runFfmpeg, runFfprobeJson } from "../ffmpeg";
import { BTN, mainMenu, musicMenu } from "../menu";
import {
  clearMode,
  getMode,
  getMusicQualityMode,
  setMusicMode,
  setMusicQualityMode,
  type MusicQualityMode,
} from "../mode";
import { logOperationalError } from "../operationalErrors";
import { getRedis } from "../rateLimit";
import { downloadTelegramFile } from "../telegramFile";
import {
  invalidateMusicCache,
  isDeliveredMusicDurationValid,
  lookupMusicCache,
  recordMusicCacheHit,
  saveMusicCache,
} from "./cache";
import { formatDeliveredQuality, isVerified320, measureFinalAudio } from "./deliveredQuality";
import { enqueueMasterUpgrade, saveMasterTelegramFile } from "./masterLibrary";
import {
  activeMusicDiagnostics,
  emitMusicEvent,
  emitMusicFailure,
  fileIdHash,
  hashMusicIdentifier,
  MusicRequestDiagnostics,
  runWithMusicDiagnostics,
  safeAudioExtension,
  safeFetchErrorFields,
} from "./musicDiagnostics";
import {
  MUSIC_RESOLVE_DEADLINE_MS,
  MUSIC_SEARCH_BUDGET_MS,
  resolveMusicFromMedia,
  resolveMusicFromText,
  sourceMp3ForTrack,
  type MusicResolution,
} from "./pipeline";
import { listenToAudio } from "./shazam";
import {
  buildSongTarget,
  compareSongs,
  heardAllCoversOfSong,
  heardAllCoversWithoutSinger,
  judgeHeard,
  type CreditedFile,
  type SongTarget,
} from "./songMatch";
import {
  fetchSpotifyArtistInfoForTrack,
  fetchSpotifyArtistTracks,
  fetchSpotifyTrackLyrics,
  resolveSpotifyLinkMeta,
} from "./providers";
import {
  buildTrackCacheKey,
  formatReleaseDateLabel,
  isGenericMusicArtist,
  isLikelyPersianTrack,
  isPersianText,
  isSafeHttpUrl,
  MAX_MUSIC_INPUT_BYTES,
  MAX_TELEGRAM_AUDIO_URL_BYTES,
  parseMusicLink,
  type DeliveredQuality,
  type IdentifiedTrack,
  type SongCredit,
  type MusicAudioExtension,
  type SourcedMp3,
} from "./types";
import { runSpotifyMusicVideo } from "./spotifyMusicVideo";
import { telegramErrorFields, textReplySignal } from "./telegramReply";

const HTML = { parse_mode: "HTML" as const };
const STREAM_FALLBACK_TIMEOUT_MS = 25_000;
/** از ۲۸ ثانیهٔ کل درخواست برای آپلود کنار می‌ماند؛ دانلود باید قبل از آن تمام شده باشد. */
const UPLOAD_RESERVE_MS = 4_000;
/** کمتر از این، دانلود یک نامزد دیگر فقط کاربر را بی‌نتیجه منتظر می‌گذارد. */
const MIN_CANDIDATE_BUDGET_MS = 4_000;
/** وقتی نسخهٔ درستِ دیگری هم هست، سرورِ کند حق ندارد زمان آن را هم مصرف کند. */
const FALLBACK_SHARE_MS = 6_000;
/** شزم دیرتر از این جواب بدهد، فایل بدون نظر آن فرستاده می‌شود. */
const SONG_CHECK_TIMEOUT_MS = 5_000;
/** زیر این بیت‌ریت، نسخهٔ جایگزین از یک ۳۲۰ِ احتمالاً بازکدگذاری‌شده بهتر نیست. */
const MIN_REENCODE_ALTERNATIVE_KBPS = 128;
// قفل هم‌زمانی کاربر باید کل بدترین مسیر را پوشش دهد: ۲۸ ثانیهٔ درخواست + آپلودی که
// وسط کار قطع نمی‌شود (I-02)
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

function qualityModeText(mode: MusicQualityMode): string {
  return mode === "strict"
    ? "🎚 کیفیت موزیک: <b>فقط ۳۲۰ واقعی</b>\nفایل فقط وقتی میاد که از نسخهٔ lossless تأییدشده ساخته شده باشه؛ وگرنه می‌گم موجود نیست."
    : "🎚 کیفیت موزیک: <b>بهترین نسخهٔ موجود</b>\nاگه ۳۲۰ واقعی نبود، بهترین نسخه‌ای که دارم رو با کیفیت واقعیش می‌فرستم.";
}

function qualityModeKeyboard(current: MusicQualityMode): InlineKeyboard {
  return current === "strict"
    ? new InlineKeyboard().text("🎧 بهترین نسخهٔ موجود", "music:quality:best")
    : new InlineKeyboard().text("💎 فقط ۳۲۰ واقعی", "music:quality:strict");
}

export async function sendMusicGuide(ctx: Context) {
  await ctx.reply(musicGuideText(), {
    ...HTML,
    reply_markup: musicMenu(),
  });
}

function withMusicRequestScope<T>(route: string, work: () => Promise<T>): Promise<T> {
  if (activeMusicDiagnostics()) return work();
  return runWithMusicDiagnostics(() => work(), { route, summarize: false });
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
    } catch (error) {
      // Fail-open to local lock if Redis temporarily fails
      emitMusicFailure({
        event: "music_request",
        stage: "lock",
        error,
        failureReason: "music_lock_redis_failed",
        details: { lock: "music", fallback: "local" },
      });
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
    await redis.del(`music:lock:${userId}`).catch((error: unknown) => {
      emitMusicFailure({
        event: "music_request",
        stage: "lock",
        error,
        failureReason: "music_lock_release_failed",
        details: { lock: "music" },
      });
    });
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
    } catch (error) {
      // Fail-open to local lock if Redis temporarily fails
      emitMusicFailure({
        event: "music_request",
        stage: "lock",
        error,
        failureReason: "music_bulk_lock_redis_failed",
        details: { lock: "bulk", fallback: "local" },
      });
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
    await redis.del(`music:bulk:${userId}`).catch((error: unknown) => {
      emitMusicFailure({
        event: "music_request",
        stage: "lock",
        error,
        failureReason: "music_bulk_lock_release_failed",
        details: { lock: "bulk" },
      });
    });
  }
}

/**
 * کپشن پیام اول (تصویر کاور) — کاملاً بولد و مطابق قالب:
 *   Artist : …
 *   Track : …
 *   Quality : MP3 320kbps (از FLAC)   ← فقط بعد از سنجش خودِ فایل نهایی
 *
 *   Release date: YYYY-MM-DD
 */
export function buildMusicCaptionHtml(meta: {
  artist: string;
  title: string;
  releaseDate?: string | null;
  quality?: DeliveredQuality | null;
  attribution?: string;
}): string {
  const artist = escapeHtml(meta.artist && meta.artist !== "Unknown Artist" ? meta.artist : "Unknown Artist");
  const title = escapeHtml(meta.title && meta.title !== "Unknown Track" ? meta.title : "Unknown Track");
  const release = escapeHtml(formatReleaseDateLabel(meta.releaseDate));
  const lines = [`Artist : ${artist}`, `Track : ${title}`];
  if (meta.quality) lines.push(`Quality : ${escapeHtml(formatDeliveredQuality(meta.quality))}`);
  if (meta.attribution) lines.push(`Source : ${escapeHtml(meta.attribution)}`);
  lines.push("", `Release date: ${release}`);
  return `<b>${lines.join("\n")}</b>`;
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

/** سقف خود عملیات یا زمان باقی‌ماندهٔ درخواست، هرکدام زودتر برسد. */
function remainingWithin(limitMs: number, deadlineAt?: number): number {
  const remaining = deadlineAt === undefined ? limitMs : deadlineAt - UPLOAD_RESERVE_MS - Date.now();
  return Math.max(1, Math.min(limitMs, remaining));
}
const downloadSignal = (limitMs: number, deadlineAt?: number) => AbortSignal.timeout(remainingWithin(limitMs, deadlineAt));

async function assembleHlsMp3Buffer(
  playlistUrl: string,
  customHeaders?: Record<string, string>,
  deadlineAt?: number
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
    signal: downloadSignal(8_000, deadlineAt),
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
          signal: downloadSignal(8_000, deadlineAt),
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
  const startedAt = Date.now();
  const skip = (failureReason: string, extra: Record<string, unknown> = {}) => {
    emitMusicEvent({
      event: "music_cover",
      stage: "cover_fetch",
      status: "empty",
      failureReason,
      startedAt,
      details: { ...extra },
    });
    return undefined;
  };
  try {
    const res = await fetch(coverUrl, {
      redirect: "follow",
      headers: { "User-Agent": DEFAULT_AUDIO_FETCH_UA },
      signal: AbortSignal.timeout(COVER_FETCH_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) {
      return skip(res.ok ? "cover_body_missing" : "cover_http_error", {
        httpStatus: res.status,
        maxBytes,
      });
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (
      contentType.includes("text/") ||
      contentType.includes("json") ||
      contentType.includes("xml")
    ) {
      await res.body.cancel().catch(() => {});
      return skip("cover_non_image_content", { httpStatus: res.status });
    }

    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) {
      await res.body.cancel().catch(() => {});
      return skip("cover_too_large", { httpStatus: res.status, declaredBytes: declared, maxBytes });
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
          return skip("cover_too_large", { httpStatus: res.status, bytesRead: total, maxBytes });
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }

    if (total === 0) return skip("cover_empty", { httpStatus: res.status });
    const buffer = Buffer.concat(chunks, total);
    if (!isValidImageChunk(buffer, contentType)) {
      return skip("cover_invalid_image", { httpStatus: res.status, bytesRead: total });
    }
    emitMusicEvent({
      event: "music_cover",
      stage: "cover_fetch",
      status: "success",
      startedAt,
      details: { bytes: total },
    });
    return buffer;
  } catch (error) {
    const safe = safeFetchErrorFields(error);
    emitMusicEvent({
      event: "music_cover",
      stage: "cover_fetch",
      status: "failure",
      failureReason: safe.errorType === "timeout" || safe.errorType === "aborted"
        ? "cover_fetch_timeout"
        : "cover_fetch_failed",
      startedAt,
      details: { ...safe },
    });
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
  // ID3v2.3 encoding 1 uses UTF-16 with BOM; use it consistently for Android compatibility.
  return Buffer.concat([Buffer.from([0x01, 0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

function id3Frame(id: string, payload: Buffer, version = 3): Buffer {
  const header = Buffer.alloc(10);
  header.write(id, 0, "ascii");
  if (version === 4) synchsafe(payload.length).copy(header, 4);
  else header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

/**
 * تگ استاندارد ID3v2.3 با فریم‌های TIT2 (عنوان)، TPE1 (خواننده) و APIC (کاور JPEG).
 * null برمی‌گرداند اگر چیزی برای نوشتن نباشد.
 */
export function buildId3v2Tag(meta: {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  year?: string;
  trackNumber?: number;
  coverJpeg?: Buffer | null;
}): Buffer | null {
  const artist = (meta.artist ?? "Unknown Artist").trim() || "Unknown Artist";
  const titleRaw = (meta.title ?? "Unknown Track").trim() || "Unknown Track";
  const title = normalizeEmbeddedTitle(titleRaw, artist);
  const album = (meta.album ?? "").trim() || title;
  const albumArtist = (meta.albumArtist ?? "").trim() || artist;
  const year = (meta.year ?? "").match(/\d{4}/)?.[0];
  const trackNumber = Number.isInteger(meta.trackNumber) && (meta.trackNumber ?? 0) > 0 ? meta.trackNumber : 1;
  const fields: Array<[string, string]> = [
    ["TIT2", title], ["TPE1", artist], ["TALB", album], ["TPE2", albumArtist],
    ["TRCK", String(trackNumber)],
  ];
  if (year) fields.push(["TYER", year], ["TDRC", year]);
  const frames = fields.map(([id, value]) => id3Frame(id, encodeId3Text(value.slice(0, 180))));
  const cover = meta.coverJpeg;
  if (cover && cover.length > 0 && cover.length <= 500 * 1024 && isJpegBuffer(cover)) {
    const payload = Buffer.concat([
      Buffer.from([0x01]), Buffer.from("image/jpeg", "latin1"), Buffer.from([0x00, 0x03, 0xff, 0xfe, 0x00, 0x00]), cover,
    ]);
    frames.push(id3Frame("APIC", payload));
  }
  const body = Buffer.concat(frames);
  const header = Buffer.alloc(10);
  header.write("ID3", 0, "ascii");
  header[3] = 0x03; // ID3v2.3
  synchsafe(body.length).copy(header, 6);
  return Buffer.concat([header, body]);
}

/** تبدیل/کوچک‌سازی کاور به JPEG با ابعاد حداکثر maxPx (خروجی موقت در /tmp) */
export async function scaleCoverToJpeg(
  input: Buffer,
  maxPx = THUMB_MAX_PX,
  quality = 3,
  maxBytes = MAX_COVER_BYTES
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
      `scale=${maxPx}:${maxPx}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${maxPx}:${maxPx}:(ow-iw)/2:(oh-ih)/2`,
      "-q:v",
      String(Math.max(2, Math.min(31, quality))),
      "-f",
      "image2",
      outputPath,
    ], COVER_FETCH_TIMEOUT_MS);

    if (!existsSync(outputPath)) return null;
    const out = await readFile(outputPath);
    if (out.length === 0 || out.length > maxBytes) return null;
    return out;
  } catch (err) {
    emitMusicFailure({
      event: "music_cover",
      stage: "thumbnail",
      error: err,
      failureReason: "cover_thumbnail_ffmpeg_failed",
      details: { maxPx },
    });
    return null;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function prepareEmbeddedCover(source?: Buffer): Promise<Buffer | undefined> {
  if (!source?.length) return undefined;
  for (const quality of [4, 9]) {
    const jpeg = await scaleCoverToJpeg(source, 800, quality, 500 * 1024);
    if (jpeg && jpeg.length <= 500 * 1024 && isJpegBuffer(jpeg)) return jpeg;
  }
  emitMusicEvent({
    event: "music_cover", stage: "embedded_cover", status: "failure",
    failureReason: "embedded_cover_unavailable", level: "warn",
    details: { fallback: "audio_without_embedded_cover" },
  });
  return undefined;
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
  try { return ffmpegBinary(); } catch { return null; }
}

function runHandlerFfmpeg(binary: string, args: string[], timeoutMs = WEBM_TRANSCODE_TIMEOUT_MS): Promise<void> {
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
    }, timeoutMs);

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

/** بیت‌ریت خروجی هیچ‌وقت از ورودی بالاتر نمی‌رود؛ عدد بزرگ‌تر فقط کیفیت ساختگی نشان می‌دهد. */
async function m4aBitrateFor(inputPath: string): Promise<string> {
  const kbps = await runFfprobeJson(inputPath, { timeoutMs: 5_000 })
    .then(({ json }) => {
      const probe = json as { streams?: { bit_rate?: string }[]; format?: { bit_rate?: string } };
      return Math.floor(Number(probe.streams?.[0]?.bit_rate ?? probe.format?.bit_rate) / 1000);
    })
    .catch(() => NaN);
  return `${Number.isFinite(kbps) && kbps > 0 ? Math.min(192, Math.max(32, kbps)) : 64}k`;
}

export async function transcodeWebmToM4a(
  webmBuffer: Buffer,
  inputExt: "webm" | "ogg" = "webm",
  timeoutMs = WEBM_TRANSCODE_TIMEOUT_MS
): Promise<Buffer | null> {
  if (!webmBuffer.length) return null;
  const binary = resolveHandlerFfmpegBinary();
  if (!binary) return null;

  let tempDir: string | null = null;
  try {
    tempDir = await mkdtemp(join(tmpdir(), "music-webm-"));
    const inputPath = join(tempDir, `input.${inputExt}`);
    const outputPath = join(tempDir, "output.m4a");
    await writeFile(inputPath, webmBuffer, { flag: "wx" });

    await runHandlerFfmpeg(binary, [
      "-i",
      inputPath,
      "-vn",
      "-c:a",
      "aac",
      "-b:a",
      await m4aBitrateFor(inputPath),
      "-movflags",
      "+faststart",
      outputPath,
    ], timeoutMs);

    if (!existsSync(outputPath)) return null;
    const out = await readFile(outputPath);
    if (out.length === 0 || out.length > MAX_TELEGRAM_AUDIO_URL_BYTES) return null;
    return out;
  } catch (err) {
    emitMusicFailure({
      event: "music_prepare_audio",
      stage: "transcode",
      error: err,
      failureReason: "webm_to_m4a_transcode_failed",
      details: { inputBytes: webmBuffer.length },
    });
    return null;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Raised when the tagging tooling (ffmpeg/ffprobe) is missing or cannot execute
 * in this runtime. Unlike a verification failure this says nothing about the
 * audio bytes themselves: the pristine provider buffer is exactly what a
 * no-tagging pipeline would deliver, so callers may fall back to it instead of
 * failing the whole candidate (see {@link tagNonMp3AudioOrKeepOriginal}).
 */
export class AudioTagToolUnavailableError extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
    this.name = "AudioTagToolUnavailableError";
  }
}

/** Metadata in the MP4 container is separate from Telegram's sendAudio fields. */
export async function tagNonMp3Audio(
  buf: Buffer, ext: MusicAudioExtension,
  meta: Pick<MusicReplyMeta, "title" | "artist" | "album" | "albumArtist" | "trackNumber" | "releaseDate">, cover?: Buffer
): Promise<Buffer> {
  const binary = resolveHandlerFfmpegBinary();
  if (!binary) throw new AudioTagToolUnavailableError("Cannot tag audio: ffmpeg unavailable");
  const dir = await mkdtemp(join(tmpdir(), "music-tags-"));
  try {
    const input = join(dir, `input.${ext}`);
    const output = join(dir, `output.${ext}`);
    await writeFile(input, buf, { flag: "wx" });
    if (ext !== "m4a" && ext !== "mp4") {
      await runHandlerFfmpeg(binary, ["-i", input, "-map", "0:a:0", "-c:a", "copy",
        "-metadata", `title=${meta.title}`, "-metadata", `artist=${meta.artist}`, output]);
    } else {
      type AudioProbe = {
        format?: { tags?: Record<string, string> };
        streams?: { index: number; codec_type?: string; codec_name?: string; nb_read_packets?: string; tags?: Record<string, string>; disposition?: { attached_pic?: number } }[];
      };
      const inspect = async (path: string): Promise<AudioProbe> => {
        try {
          return (await runFfprobeJson(path, { timeoutMs: WEBM_TRANSCODE_TIMEOUT_MS, countPackets: true })).json as AudioProbe;
        } catch (error) {
          if (error instanceof FfprobeUnavailableError) {
            throw new AudioTagToolUnavailableError(
              `Cannot safely preserve M4A metadata: ffprobe unavailable (${error.detail})`,
              error.detail
            );
          }
          throw error;
        }
      };
      const info = await inspect(input);
      const audioStreams = info.streams?.filter(s => s.codec_type === "audio") ?? [];
      const artworkStreams = info.streams?.filter(s => s.codec_type === "video" && s.disposition?.attached_pic === 1) ?? [];
      if (audioStreams.length !== 1 || artworkStreams.length > 1 ||
          info.streams?.length !== audioStreams.length + artworkStreams.length ||
          !(Number(audioStreams[0].nb_read_packets) > 0)) {
        throw new Error("Cannot safely preserve M4A streams");
      }
      // A valid header or successful remux alone does not establish decodability.
      // Decode the complete input and output, failing on any decoding error.
      const verifyAudio = (path: string) => runFfmpeg([
        "-xerror", "-err_detect", "explode", "-i", path, "-map", "0:a:0", "-f", "null", "-",
      ], { timeoutMs: WEBM_TRANSCODE_TIMEOUT_MS });
      await verifyAudio(input);
      const sourceArt = info.streams?.find(s => s.codec_type === "video" && s.disposition?.attached_pic === 1);
      const useCover = Boolean(cover && cover.length <= 500 * 1024 && isJpegBuffer(cover));
      const existingArt = useCover ? undefined : sourceArt;
      const args = ["-i", input];
      if (useCover) {
        const coverPath = join(dir, "cover.jpg");
        await writeFile(coverPath, cover!);
        args.push("-i", coverPath);
      }
      args.push("-map", "0:a:0", "-map_metadata", "-1");
      if (existingArt) args.push("-map", `0:${existingArt.index}`);
      else if (useCover) args.push("-map", "1:v:0");
      args.push("-c:a", "copy");
      if (existingArt || useCover) args.push("-c:v", "copy", "-disposition:v:0", "attached_pic");
      const cleanTitle = normalizeEmbeddedTitle(meta.title, meta.artist);
      const album = meta.album?.trim() || cleanTitle;
      const albumArtist = meta.albumArtist?.trim() || meta.artist.trim();
      const year = meta.releaseDate?.match(/\d{4}/)?.[0];
      const trackNumber = Number.isInteger(meta.trackNumber) && (meta.trackNumber ?? 0) > 0 ? meta.trackNumber : 1;
      const supplied: Record<string, string> = {
        title: cleanTitle,
        artist: meta.artist.trim() || "Unknown Artist",
        album,
        album_artist: albumArtist || "Unknown Artist",
        track: String(trackNumber),
      };
      if (year) supplied.date = year;
      for (const [key, value] of Object.entries(supplied)) {
        args.push("-metadata", `${key}=${value}`);
      }
      // The MOV muxer's use_metadata_tags mode writes generic mdta atoms and, in
      // FFmpeg 4.x, silently drops attached_pic streams. Use its native iTunes
      // atom mapping (©nam/©ART/©alb/aART/©day/trkn/covr) instead.
      args.push(output);
      await runHandlerFfmpeg(binary, args);
      const result = await inspect(output);
      await verifyAudio(output);
      const outputAudio = result.streams?.filter(s => s.codec_type === "audio") ?? [];
      const outputArt = result.streams?.filter(s => s.codec_type === "video" && s.disposition?.attached_pic === 1) ?? [];
      if (outputAudio.length !== 1 || outputAudio[0].codec_name !== audioStreams[0].codec_name ||
          outputArt.length !== (existingArt || useCover ? 1 : 0) ||
          result.streams?.length !== outputAudio.length + outputArt.length) {
        throw new Error(`M4A output stream verification failed: ${JSON.stringify({ inputStreams: info.streams?.map(s => ({ type: s.codec_type, codec: s.codec_name, packets: s.nb_read_packets, attached: s.disposition?.attached_pic })), outputStreams: result.streams?.map(s => ({ type: s.codec_type, codec: s.codec_name, packets: s.nb_read_packets, attached: s.disposition?.attached_pic })), expectedArtwork: Boolean(existingArt || useCover) })}`);
      }
      const outTags = Object.fromEntries(Object.entries(result.format?.tags ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const expectedDate = supplied.date;
      const outputYear = outTags.date?.match(/\d{4}/)?.[0] ?? outTags.year;
      const expectedTags: Record<string, string> = {
        title: cleanTitle,
        artist: supplied.artist,
        album: album,
        album_artist: supplied.album_artist,
        track: supplied.track,
      };
      if (expectedDate) expectedTags.date = expectedDate;
      for (const [key, expected] of Object.entries(expectedTags)) {
        const actual = outTags[key];
        const validTrack = key === "track" && typeof actual === "string" && actual.split("/", 1)[0] === expected;
        if (actual !== expected && !validTrack) throw new Error(`M4A output metadata verification failed: ${key}`);
      }
      if (expectedDate && outputYear !== expectedDate) throw new Error("M4A output metadata verification failed: date");
      const extractArt = async (path: string) => (await runFfmpeg([
        "-i", path, "-map", "0:v:0", "-c", "copy", "-f", "image2pipe", "pipe:1",
      ], { timeoutMs: WEBM_TRANSCODE_TIMEOUT_MS })).stdout;
      const outputCover = outputArt.length ? await extractArt(output) : undefined;
      if (useCover && (!outputCover?.length || !outputCover.equals(cover!))) {
        throw new Error("M4A output cover verification failed");
      }
      if (existingArt) {
        if (!outputCover || !(await extractArt(input)).equals(outputCover)) throw new Error("M4A artwork verification failed");
      }
      emitMusicEvent({
        event: "music_metadata",
        stage: "output_verified",
        status: "success",
        details: {
          format: ext,
          title: outTags.title ?? null,
          artist: outTags.artist ?? null,
          album: outTags.album ?? null,
          albumArtist: outTags.album_artist ?? null,
          year: outputYear ?? null,
          trackNumber: outTags.track ?? null,
          hasCover: Boolean(outputCover?.length),
          coverBytes: outputCover?.length ?? 0,
        },
      });
    }
    const tagged = await readFile(output);
    if (!tagged.length || tagged.length > MAX_TELEGRAM_AUDIO_URL_BYTES) throw new Error("Tagged audio has invalid size");
    return tagged;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Delivery-level resilience wrapper around {@link tagNonMp3Audio}.
 *
 * When the ffmpeg/ffprobe tooling is unavailable in the runtime, the pristine
 * provider buffer is delivered untagged instead of failing the candidate:
 * Telegram's sendAudio `title`/`performer` fields still carry the artist info,
 * so a missing binary can never take the whole music delivery down again.
 * Failures that say something about the file itself (verification, corrupt
 * input) still fail closed and let the candidate loop try the next source.
 */
export async function tagNonMp3AudioOrKeepOriginal(
  buf: Buffer, ext: MusicAudioExtension,
  meta: Pick<MusicReplyMeta, "title" | "artist" | "album" | "albumArtist" | "trackNumber" | "releaseDate">, cover?: Buffer,
  source?: string
): Promise<Buffer> {
  let firstError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await tagNonMp3Audio(buf, ext, meta, cover);
    } catch (error) {
      if (error instanceof AudioTagToolUnavailableError) {
        emitMusicFailure({
          event: "music_prepare_audio", stage: "tag_audio", error,
          failureReason: "audio_tag_tools_unavailable",
          details: { source: source ?? null, format: safeAudioExtension(ext), fallback: "untagged_upload" },
        });
        console.error("audio tagging tools unavailable; falling back to original bytes");
        return buf;
      }
      if (!(error instanceof Error) || !/verification failed/i.test(error.message)) throw error;
      firstError ??= error;
      if (attempt === 1) {
        emitMusicEvent({
          event: "music_metadata", stage: "verification_retry", status: "failure",
          failureReason: "audio_metadata_verification_failed",
          details: { source: source ?? null, format: safeAudioExtension(ext), attempt },
        });
        continue;
      }
      emitMusicFailure({
        event: "music_prepare_audio", stage: "tag_audio_fallback", error,
        failureReason: "audio_metadata_preservation_failed",
        details: { source: source ?? null, format: safeAudioExtension(ext), fallback: "original_bytes", attempts: 2 },
      });
      console.error("audio metadata verification failed twice; falling back to original bytes", {
        source: source ?? null, format: ext,
        firstError: firstError instanceof Error ? firstError.message : "unknown",
        retryError: error.message,
      });
      return buf;
    }
  }
  return buf;
}

export type MusicReplyMeta = {
  title: string;
  artist: string;
  album?: string | null;
  albumArtist?: string | null;
  trackNumber?: number;
  releaseDate?: string | null;
  durationSec?: number;
  coverUrl?: string | null;
  coverThumbUrl?: string | null;
  /** کیفیت اندازه‌گیری‌شده از خودِ فایل نهایی */
  quality?: DeliveredQuality | null;
  /** ذکر منبع الزامی برای آثار Creative Commons */
  attribution?: string;
};

type CoverAssets = {
  /** کاور باکیفیت برای پیام اول (تا سقف 2MB) */
  full?: Buffer;
  /** JPEG حداکثر 320x320 و کمتر از 200KB برای thumbnail فایل صوتی */
  thumb?: Buffer;
  /** file_id تلگرام کاور (برای ارسال فوری در مراجعات کش‌شده) */
  fileId?: string;
};

type CoverMessageRef = {
  messageId: number;
  coverFileId?: string;
  /** کاور ارسال نشده و پیام اول متنی است */
  isText?: boolean;
  /** دکمه‌های کارت؛ ویرایش کپشن بدون فرستادن دوبارهٔ آن‌ها حذفشان می‌کند */
  replyMarkup?: InlineKeyboardMarkup;
};
type DeliveryOptions = {
  existingCoverMessage?: CoverMessageRef;
  /** حالت ۳۲۰: هیچ منبعی جز مستر، حتی به‌عنوان fallback */
  masterOnly: boolean;
  /** پایان ۲۸ ثانیهٔ کل درخواست */
  deadlineAt?: number;
};
type DeliveryOutcome = {
  ok: boolean;
  errorText?: string;
  youtubeUrl?: string;
  /** دکمهٔ «بهترین نسخهٔ موجود» زیر پیام «۳۲۰ موجود نیست» */
  offerBestAvailable?: boolean;
};

/**
 * پیام اول: تصویر کاور با کپشن بولد.
 * اگر کاوری پیدا نشود (یا تلگرام بپذیرد نشود) همان کپشن به‌صورت پیام متنی ارسال می‌شود.
 */
async function sendMusicCoverMessage(
  ctx: Context,
  meta: MusicReplyMeta,
  replyToId: number,
  cover: CoverAssets,
  replyMarkup?: InlineKeyboard
): Promise<CoverMessageRef> {
  const caption = buildMusicCaptionHtml(meta);
  const photo: string | InputFile | undefined = cover.fileId
    ? cover.fileId
    : cover.full && cover.full.length > 0
      ? new InputFile(cover.full, "cover.jpg")
      : isSafeHttpUrl(meta.coverUrl)
        ? meta.coverUrl
        : undefined;

  if (photo) {
    const coverStartedAt = Date.now();
    try {
      const msg = await ctx.replyWithPhoto(photo, {
        caption,
        parse_mode: "HTML",
        reply_parameters: { message_id: replyToId },
        reply_markup: replyMarkup,
      });
      const sizes = msg.photo?.length ? msg.photo : undefined;
      const fileId = sizes?.[sizes.length - 1]?.file_id;
      emitMusicEvent({
        event: "music_cover",
        stage: "cover_message",
        status: "success",
        startedAt: coverStartedAt,
        details: {
          photoSource: cover.fileId ? "cached_file_id" : cover.full ? "uploaded_file" : "remote_url",
          coverFileIdHash: fileIdHash(typeof fileId === "string" ? fileId : null),
        },
      });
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
      const safe = safeFetchErrorFields(err);
      emitMusicEvent({
        event: "music_cover",
        stage: "cover_message",
        status: "failure",
        failureReason: safe.failureReason,
        startedAt: coverStartedAt,
        details: {
          fallback: "text",
          photoSource: cover.fileId ? "cached_file_id" : cover.full ? "uploaded_file" : "remote_url",
          ...safe,
        },
      });
      console.warn(
        "music cover photo failed, falling back to text:",
        err instanceof Error ? err.message : "unknown"
      );
    }
  }

  const textMsg = await ctx.reply(caption, {
    ...HTML,
    reply_parameters: { message_id: replyToId },
    reply_markup: replyMarkup,
  });
  return { messageId: textMsg.message_id, isText: true };
}

/**
 * کپشن کاور بعد از سنجش فایل نهایی کامل می‌شود؛ کاور قبل از دانلود فرستاده شده و
 * تا آن لحظه کیفیت واقعی معلوم نیست. شکست ویرایش بی‌اثر است: کپشن قبلی سر جایش
 * می‌ماند و فقط خط Quality را ندارد.
 */
export async function updateCoverCaption(
  ctx: Context,
  cover: CoverMessageRef,
  meta: MusicReplyMeta
): Promise<void> {
  if (!ctx.chat) return;
  const caption = buildMusicCaptionHtml(meta);
  const options = { parse_mode: "HTML" as const, reply_markup: cover.replyMarkup };
  try {
    if (cover.isText) await ctx.api.editMessageText(ctx.chat.id, cover.messageId, caption, options);
    else await ctx.api.editMessageCaption(ctx.chat.id, cover.messageId, { caption, ...options });
    emitMusicEvent({
      event: "music_cover",
      stage: "cover_caption_edit",
      status: "success",
      details: { operation: "edit_caption" },
    });
  } catch (error) {
    if (error instanceof GrammyError && String(error.description ?? "").includes("message is not modified")) return;
    const safe = safeFetchErrorFields(error);
    emitMusicEvent({
      event: "music_cover",
      stage: "cover_caption_edit",
      status: "failure",
      failureReason: safe.failureReason,
      details: { operation: "edit_caption", ...safe },
    });
  }
}

/** پیام دوم: فایل صوتی بدون هیچ کپشنی (title/performer/thumbnail روی خود فایل) */
export async function sendMusicAudioMessage(
  ctx: Context,
  audio: string | InputFile,
  meta: MusicReplyMeta,
  thumb?: Buffer,
  replyToMessageId?: number
) {
  return await ctx.replyWithAudio(audio, {
    title: meta.title.slice(0, 64),
    performer: meta.artist !== "Unknown Artist" ? meta.artist.slice(0, 64) : undefined,
    duration: meta.durationSec,
    thumbnail: thumb && thumb.length > 0 ? new InputFile(thumb, "cover.jpg") : undefined,
    reply_parameters: replyToMessageId ? { message_id: replyToMessageId } : undefined,
  });
}

async function resolveCoverAssets(
  meta: MusicReplyMeta,
  extraCoverUrl?: string | null
): Promise<CoverAssets> {
  const candidates = [...new Set([meta.coverUrl, extraCoverUrl, meta.coverThumbUrl].filter((url): url is string => Boolean(url)))];
  let full: Buffer | undefined;
  for (const url of candidates.slice(0, 3)) {
    full = await fetchCoverBuffer(url, MAX_COVER_BYTES);
    if (full) break;
  }
  const thumb = await prepareAudioThumbnail(full, meta.coverThumbUrl);
  if (!full) {
    emitMusicEvent({
      event: "music_cover", stage: "embedded_cover", status: "empty",
      failureReason: "all_cover_sources_unavailable", level: "warn",
      details: { sourcesTried: Math.min(candidates.length, 3) },
    });
  }
  return { full, thumb };
}

function normalizeEmbeddedTitle(title: string, artist: string): string {
  const cleanTitle = title.trim() || "Unknown Track";
  const cleanArtist = artist.trim();
  if (!cleanArtist || cleanArtist === "Unknown Artist") return cleanTitle;
  const prefix = cleanTitle.slice(0, cleanArtist.length);
  if (prefix.toLocaleLowerCase() !== cleanArtist.toLocaleLowerCase()) return cleanTitle;
  return cleanTitle.slice(cleanArtist.length).replace(/^\s*[-–—:]\s*/, "").trim() || cleanTitle;
}

function isPlaceholderOrAdTag(value: string): boolean {
  return !value.trim() || /^(unknown(?: track| artist)?|download(?:\s+from)?\s+music(?:[- ]?fa)?(?:\.[a-z]{2,})?|music[- ]?fa(?:\.[a-z]{2,})?)$/i.test(value.trim());
}

function readId3TextFrame(frame: Buffer): string | null {
  if (frame.length < 11 || frame[8] !== 0) return null;
  const encoding = frame[10];
  const payload = frame.subarray(11);
  try {
    if (encoding === 0) return payload.toString("latin1").replace(/\0+$/g, "").trim();
    if (encoding === 3) return payload.toString("utf8").replace(/\0+$/g, "").trim();
    if (encoding === 1 || encoding === 2) {
      let data = payload;
      if (encoding === 1 && data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) data = data.subarray(2);
      else if (encoding === 1 && data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
        data = Buffer.from(data.subarray(2));
        for (let i = 0; i + 1 < data.length; i += 2) [data[i], data[i + 1]] = [data[i + 1], data[i]];
      }
      return data.toString("utf16le").replace(/\0+$/g, "").trim();
    }
  } catch { /* malformed upstream frame: preserve it, don't treat it as reliable metadata */ }
  return null;
}

/** Replace source tags with a complete trusted ID3v2.3 tag; never retain a bad provider title. */
function mergeId3v2Tag(existing: Buffer, meta: MusicReplyMeta, thumb?: Buffer): { tag?: Buffer; consumed: number } {
  const bodySize = detectId3v2TagSize(existing);
  const consumed = bodySize > 0 ? 10 + bodySize : 0;
  const generated = buildId3v2Tag({
    title: meta.title,
    artist: meta.artist,
    album: meta.album ?? undefined,
    albumArtist: meta.albumArtist ?? undefined,
    year: meta.releaseDate ?? undefined,
    trackNumber: meta.trackNumber,
    coverJpeg: thumb ?? null,
  });
  return { tag: generated ?? undefined, consumed };
}

export function inspectId3v23Output(buf: Buffer): {
  title: string | null; artist: string | null; album: string | null; albumArtist: string | null;
  year: string | null; trackNumber: string | null; hasCover: boolean; coverBytes: number;
} {
  const fields = new Map<string, string>();
  let hasCover = false;
  let coverBytes = 0;
  const bodySize = detectId3v2TagSize(buf);
  if (bodySize <= 0 || buf[3] !== 3) throw new Error("ID3v2.3 output tag missing");
  const end = 10 + bodySize;
  for (let offset = 10; offset + 10 <= end;) {
    const id = buf.toString("ascii", offset, offset + 4);
    const frameSize = buf.readUInt32BE(offset + 4);
    const frameEnd = offset + 10 + frameSize;
    if (!frameSize || frameEnd > end) break;
    const frame = buf.subarray(offset, frameEnd);
    if (["TIT2", "TPE1", "TALB", "TPE2", "TYER", "TDRC", "TRCK"].includes(id)) {
      const value = readId3TextFrame(frame);
      if (value !== null) fields.set(id, value);
    } else if (id === "APIC" && frameSize > 15) {
      const payloadStart = offset + 10;
      const mimeEnd = buf.indexOf(0, payloadStart + 1);
      const pictureType = mimeEnd >= 0 ? mimeEnd + 1 : -1;
      if (mimeEnd > payloadStart && buf.toString("ascii", payloadStart + 1, mimeEnd) === "image/jpeg" &&
          pictureType >= 0 && buf[pictureType] === 3) {
        hasCover = true;
        const descStart = pictureType + 1;
        let imageStart = descStart;
        if (buf[payloadStart] === 1) {
          for (let i = descStart + 2; i + 1 < frameEnd; i += 2) {
            if (buf[i] === 0 && buf[i + 1] === 0) { imageStart = i + 2; break; }
          }
        }
        coverBytes = Math.max(0, frameEnd - imageStart);
      }
    }
    offset = frameEnd;
  }
  const verified = {
    title: fields.get("TIT2") ?? null, artist: fields.get("TPE1") ?? null,
    album: fields.get("TALB") ?? null, albumArtist: fields.get("TPE2") ?? null,
    year: fields.get("TYER") ?? fields.get("TDRC") ?? null, trackNumber: fields.get("TRCK") ?? null,
    hasCover, coverBytes,
  };
  return verified;
}

export function applyId3v2ToMp3Buffer(buf: Buffer, meta: MusicReplyMeta, thumb?: Buffer): Buffer {
  const merged = mergeId3v2Tag(buf, meta, thumb);
  const audio = merged.consumed ? buf.subarray(merged.consumed) : buf;
  if (!merged.tag) throw new Error("Could not generate ID3v2.3 metadata");
  const output = Buffer.concat([merged.tag, audio]);
  const actual = inspectId3v23Output(output);
  const expectedTitle = normalizeEmbeddedTitle(meta.title, meta.artist);
  const expectedAlbum = meta.album?.trim() || expectedTitle;
  const expectedArtist = meta.artist.trim() || "Unknown Artist";
  const expectedYear = meta.releaseDate?.match(/\d{4}/)?.[0] ?? null;
  const expectedTrack = String(Number.isInteger(meta.trackNumber) && (meta.trackNumber ?? 0) > 0 ? meta.trackNumber : 1);
  if (actual.title !== expectedTitle || actual.artist !== expectedArtist || actual.album !== expectedAlbum ||
      actual.albumArtist !== (meta.albumArtist?.trim() || expectedArtist) || actual.trackNumber !== expectedTrack ||
      (expectedYear && actual.year !== expectedYear) || (thumb && (!actual.hasCover || actual.coverBytes !== thumb.length))) {
    throw new Error(`MP3 output metadata verification failed: ${JSON.stringify({ actual, expectedTitle, expectedArtist, expectedAlbum, expectedAlbumArtist: meta.albumArtist?.trim() || expectedArtist, expectedYear, expectedTrack, expectedCoverBytes: thumb?.length ?? 0 })}`);
  }
  emitMusicEvent({ event: "music_metadata", stage: "output_verified", status: "success", details: { format: "mp3", ...actual } });
  return output;
}

function tagMp3WithRetryOrOriginal(buf: Buffer, meta: MusicReplyMeta, cover?: Buffer): Buffer {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return applyId3v2ToMp3Buffer(buf, meta, cover);
    } catch (error) {
      if (!(error instanceof Error) || !/metadata verification failed|ID3v2.3 output tag missing/i.test(error.message)) throw error;
      lastError = error;
      emitMusicEvent({
        event: "music_metadata", stage: "verification_retry", status: "failure",
        failureReason: "audio_metadata_verification_failed",
        details: { format: "mp3", attempt },
      });
    }
  }
  emitMusicFailure({
    event: "music_prepare_audio", stage: "tag_audio_fallback", error: lastError,
    failureReason: "audio_metadata_preservation_failed",
    details: { format: "mp3", fallback: "original_bytes", attempts: 2 },
  });
  console.error("MP3 metadata verification failed twice; falling back to original bytes");
  return buf;
}

/** MP3 stream tagging preserves all parseable source frames and adds only trusted missing fields. */
export async function* createId3RewrittenMp3Stream(
  source: AsyncIterable<Uint8Array>,
  meta: MusicReplyMeta,
  thumb?: Buffer
): AsyncGenerator<Buffer> {
  const iterator = source[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  let initialized = false;
  let total = 0;
  const emit = (chunk: Uint8Array): Buffer => {
    total += chunk.byteLength;
    if (total > MAX_TELEGRAM_AUDIO_URL_BYTES) throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
    return Buffer.from(chunk);
  };
  while (!initialized) {
    const next = await iterator.next();
    if (next.done) break;
    if (!next.value?.byteLength) continue;
    pending = Buffer.concat([pending, Buffer.from(next.value)]);
    if (pending.length < 10) continue;
    const bodySize = detectId3v2TagSize(pending);
    if (!bodySize) {
      initialized = true;
      const merged = mergeId3v2Tag(pending, meta, thumb);
      if (merged.tag) yield emit(merged.tag);
      if (pending.length) yield emit(pending);
      pending = Buffer.alloc(0);
      break;
    }
    const totalTagSize = 10 + bodySize;
    if (pending.length < totalTagSize) continue;
    const merged = mergeId3v2Tag(pending, meta, thumb);
    if (merged.tag) yield emit(merged.tag);
    else yield emit(pending.subarray(0, totalTagSize));
    pending = pending.subarray(totalTagSize);
    if (pending.length) yield emit(pending);
    initialized = true;
  }
  if (!initialized && pending.length) {
    const merged = mergeId3v2Tag(pending, meta, thumb);
    if (merged.tag) yield emit(merged.tag);
    const rest = merged.consumed ? pending.subarray(merged.consumed) : pending;
    if (rest.length) yield emit(rest);
  } else if (!initialized) {
    const tag = buildId3v2Tag({ title: meta.title, artist: meta.artist, coverJpeg: thumb ?? null });
    if (tag) yield emit(tag);
  }
  while (true) {
    const next = await iterator.next();
    if (next.done) break;
    if (next.value?.byteLength) yield emit(next.value);
  }
}

type PreparedUpload = { file: InputFile; quality: DeliveredQuality | null };

/**
 * آخرین دروازه قبل از تلگرام: همان بایت‌هایی که آپلود می‌شوند سنجیده می‌شوند. فایلی که
 * «مستر» معرفی شده ولی ۳۲۰ CBR نیست خطای معمولی می‌دهد تا این نامزد کنار گذاشته شود.
 */
async function finalizeUpload(
  buffer: Buffer,
  ext: MusicAudioExtension,
  candidate: SourcedMp3,
  meta: MusicReplyMeta
): Promise<PreparedUpload> {
  const quality = await measureFinalAudio(buffer, ext, { masterCodec: candidate.master?.codec });
  if (candidate.source === "master" && !isVerified320(quality)) {
    throw new Error("master delivery failed the final 320kbps check");
  }
  return { file: new InputFile(buffer, safeAudioFilename(meta.artist, meta.title, ext)), quality };
}

/**
 * آماده‌سازی فایل صوتی برای آپلود سمت سرور (InputFile).
 * طبق مستندات تلگرام، ارسال با URL خام «thumbnail» را نادیده می‌گیرد و تگ‌های
 * تبلیغاتی MP3 مبدأ باقی می‌ماند؛ بنابراین بار اول همیشه بافر/استریم سرور آپلود می‌شود.
 */
async function prepareAudioUpload(
  candidate: SourcedMp3,
  meta: MusicReplyMeta,
  cover: CoverAssets,
  deadlineAt?: number,
  onDownloaded?: (audio: Buffer) => void
): Promise<PreparedUpload> {
  const startedAt = Date.now();
  const mp3Url = candidate.mp3Url;
  emitMusicEvent({
    event: "music_prepare_audio",
    stage: "prepare_audio",
    status: "success",
    details: {
      phase: "started",
      source: candidate.source,
      qualityLabel: candidate.qualityLabel ?? null,
      fileExtension: safeAudioExtension(candidate.fileExtension),
      hasCover: Boolean(cover.thumb),
      isHls: isHlsPlaylistUrl(mp3Url),
    },
  });
  if (!isSafeHttpUrl(mp3Url)) {
    emitMusicEvent({
      event: "music_prepare_audio",
      stage: "prepare_audio",
      status: "failure",
      failureReason: "unsafe_audio_url",
      startedAt,
      details: { source: candidate.source },
    });
    throw new Error("Unsafe MP3 URL");
  }

  const bufferedToFile = async (buf: Buffer, ext: MusicAudioExtension): Promise<PreparedUpload> => {
    onDownloaded?.(buf);
    let finalBuf = buf;
    let finalExt = ext;
    const embeddedCover = await prepareEmbeddedCover(cover.full ?? cover.thumb);
    if (finalExt === "webm" || finalExt === "ogg") {
      const m4a = await transcodeWebmToM4a(buf, finalExt, remainingWithin(WEBM_TRANSCODE_TIMEOUT_MS, deadlineAt));
      if (!m4a) throw new Error(`Could not normalize ${finalExt} into a tagged M4A`);
      finalBuf = m4a;
      finalExt = "m4a";
    }
    if (finalExt === "mp3") {
      finalBuf = tagMp3WithRetryOrOriginal(finalBuf, meta, embeddedCover);
    } else {
      // Tagging tools missing at runtime must not fail the candidate: deliver
      // the untagged original (title/performer still ride on sendAudio fields).
      finalBuf = await tagNonMp3AudioOrKeepOriginal(finalBuf, finalExt, meta, embeddedCover, candidate.source);
    }
    activeMusicDiagnostics()?.recordPreparedAudio({
      format: finalExt,
      bytes: finalBuf.length,
      streamed: false,
    });
    return await finalizeUpload(finalBuf, finalExt, candidate, meta);
  };

  if (isHlsPlaylistUrl(mp3Url)) {
    const hlsBuffer = await assembleHlsMp3Buffer(mp3Url, candidate.requestHeaders, deadlineAt);
    const hlsExt = detectAudioContainerExt(hlsBuffer, "audio/mpeg", candidate.fileExtension);
    return await bufferedToFile(hlsBuffer, hlsExt);
  }

  const headers: Record<string, string> = {
    "User-Agent": DEFAULT_AUDIO_FETCH_UA,
    ...(candidate.requestHeaders ?? {}),
  };

  let response: Response;
  try {
    response = await fetch(mp3Url, {
      redirect: "follow",
      signal: downloadSignal(STREAM_FALLBACK_TIMEOUT_MS, deadlineAt),
      headers,
    });
  } catch (error) {
    const safe = safeFetchErrorFields(error);
    emitMusicEvent({
      event: "music_prepare_audio",
      stage: "stream_fetch",
      status: "failure",
      failureReason: safe.errorType === "timeout" || safe.errorType === "aborted"
        ? "audio_upstream_timeout"
        : "audio_upstream_fetch_failed",
      startedAt,
      details: { source: candidate.source, ...safe },
    });
    throw error;
  }
  if (!response.ok || !response.body) {
    emitMusicEvent({
      event: "music_prepare_audio",
      stage: "stream_fetch",
      status: "failure",
      failureReason: "audio_upstream_http_error",
      startedAt,
      details: {
        source: candidate.source,
        attempt: "stream_fetch",
        httpStatus: response.status,
        contentType: response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? null,
      },
    });
    throw new Error(`Stream fetch failed (${response.status})`);
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (
    contentType.includes("application/vnd.apple.mpegurl") ||
    contentType.includes("application/x-mpegurl")
  ) {
    const finalPlaylistUrl = response.url && isSafeHttpUrl(response.url) ? response.url : mp3Url;
    await response.body.cancel().catch(() => {});
    const hlsBuffer = await assembleHlsMp3Buffer(finalPlaylistUrl, candidate.requestHeaders, deadlineAt);
    const hlsExt = detectAudioContainerExt(hlsBuffer, "audio/mpeg", candidate.fileExtension);
    const file = await bufferedToFile(hlsBuffer, hlsExt);
    emitMusicEvent({
      event: "music_prepare_audio",
      stage: "prepare_audio",
      status: "success",
      startedAt,
      details: {
        source: candidate.source,
        format: hlsExt,
        bytes: hlsBuffer.length,
        streamed: false,
        hls: true,
      },
    });
    return file;
  }
  if (contentType.includes("text/html") || contentType.includes("application/json")) {
    emitMusicEvent({
      event: "music_prepare_audio",
      stage: "stream_fetch",
      status: "failure",
      failureReason: "audio_upstream_non_audio_content",
      startedAt,
      details: { source: candidate.source, httpStatus: response.status },
    });
    throw new Error(`Upstream returned non-audio (${contentType})`);
  }

  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > MAX_TELEGRAM_AUDIO_URL_BYTES) {
    emitMusicEvent({
      event: "music_prepare_audio",
      stage: "stream_fetch",
      status: "failure",
      failureReason: "audio_file_too_large",
      startedAt,
      details: {
        source: candidate.source,
        httpStatus: response.status,
        declaredBytes: Number.isFinite(contentLength) ? contentLength : null,
      },
      level: "warn",
    });
    throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
  }

  const webStream = response.body as unknown as WebReadableStream<Uint8Array>;
  const reader = webStream.getReader();
  const firstRead = await reader.read();

  if (firstRead.done || !firstRead.value || isBogusUpstreamPayload(firstRead.value, contentType)) {
    await reader.cancel().catch(() => {});
    emitMusicEvent({
      event: "music_prepare_audio",
      stage: "stream_fetch",
      status: "failure",
      failureReason: firstRead.done || !firstRead.value
        ? "audio_upstream_empty_body"
        : "audio_upstream_invalid_payload",
      startedAt,
      details: { source: candidate.source, httpStatus: response.status },
    });
    throw new Error("Upstream returned empty or HTML/error payload instead of audio");
  }

  const firstChunk = firstRead.value;
  const detectedExt = detectAudioContainerExt(firstChunk, contentType, candidate.fileExtension);

  async function* restOfStream(): AsyncGenerator<Buffer> {
    try {
      yield Buffer.from(firstChunk);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) yield Buffer.from(value);
      }
    } finally {
      reader.releaseLock();
    }
  }

  // Non-MP3 containers need embedded tags too; buffer them for lossless remuxing.
  if (detectedExt !== "mp3") {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const part of restOfStream()) {
        totalBytes += part.length;
        if (totalBytes > MAX_TELEGRAM_AUDIO_URL_BYTES) {
          emitMusicEvent({
            event: "music_prepare_audio",
            stage: "stream_fetch",
            status: "failure",
            failureReason: "audio_file_too_large",
            startedAt,
            details: { source: candidate.source, bytesRead: totalBytes },
          });
          throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
        }
        chunks.push(part);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const buffered = Buffer.concat(chunks, totalBytes);
    const file = await bufferedToFile(buffered, detectedExt);
    emitMusicEvent({
      event: "music_prepare_audio",
      stage: "prepare_audio",
      status: "success",
      startedAt,
      details: {
        source: candidate.source,
        format: safeAudioExtension(detectedExt),
        bytes: buffered.length,
        streamed: false,
      },
    });
    return file;
  }

  if (detectedExt === "mp3") {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const part of restOfStream()) {
        totalBytes += part.length;
        if (totalBytes > MAX_TELEGRAM_AUDIO_URL_BYTES) throw new UserError("📦 حجم فایل صوتی از ۵۰ مگابایت تلگرام بیشتره.");
        chunks.push(part);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const original = Buffer.concat(chunks, totalBytes);
    onDownloaded?.(original);
    const embeddedCover = await prepareEmbeddedCover(cover.full ?? cover.thumb);
    const tagged = tagMp3WithRetryOrOriginal(original, meta, embeddedCover);
    const prepared = await finalizeUpload(tagged, "mp3", candidate, meta);
    activeMusicDiagnostics()?.recordPreparedAudio({ format: "mp3", bytes: tagged.length, streamed: false });
    emitMusicEvent({
      event: "music_prepare_audio", stage: "prepare_audio", status: "success", startedAt,
      details: { source: candidate.source, format: "mp3", bytes: tagged.length, streamed: false },
    });
    return prepared;
  }

  emitMusicEvent({
    event: "music_prepare_audio",
    stage: "prepare_audio",
    status: "failure",
    failureReason: "unsupported_audio_container",
    startedAt,
    details: { source: candidate.source },
  });
  throw new Error("Unsupported audio container");
}

/** طیف فایل می‌گوید «۳۲۰» احتمالاً از نسخهٔ کم‌کیفیت‌تر ساخته شده و نسخهٔ درست دیگری هم هست. */
class ReencodedAudioError extends Error {
  constructor() {
    super("audio looks re-encoded from a lower bitrate");
    this.name = "ReencodedAudioError";
  }
}

/** شزم صریحاً آهنگ یا نسخهٔ دیگری را اسم برده است. */
class WrongSongError extends Error {
  readonly reason: "shazam_named_another_song" | "shazam_heard_only_covers";
  constructor(reason: WrongSongError["reason"] = "shazam_named_another_song") {
    super(reason === "shazam_heard_only_covers" ? "every Shazam clip named a cover of the requested song" : "the downloaded audio is another recording");
    this.name = "WrongSongError";
    this.reason = reason;
  }
}

/** فایل آهنگ یا نسخهٔ دیگری است؛ null یعنی چیزی ثابت نشد. */
async function wrongSongOf(
  audio: Buffer,
  candidate: SourcedMp3,
  target: SongTarget,
  durationSec: number | undefined,
  deadlineAt?: number,
  fileCredit?: SongCredit
): Promise<WrongSongError["reason"] | null> {
  if (candidate.source === "master") return null;
  const startedAt = Date.now();
  const clips = await listenToAudio(audio, {
    durationSec,
    timeoutMs: remainingWithin(SONG_CHECK_TIMEOUT_MS, deadlineAt),
    enough: (heard) => judgeHeard(target, heard).verdict === "same",
  });
  const judged = judgeHeard(target, clips);
  const { verdict, heard } = judged;
  // خودِ فایل یا آپلودش نام خواننده را می‌گوید؛ «Hello» بدون «Adele» هم درست شناخته می‌شود
  const credited: CreditedFile = {
    title: candidate.title,
    artist: candidate.artist,
    ...fileCredit,
  };
  const onlyCovers = verdict === "other" ? Boolean(judged.coversOnly)
    : heardAllCoversWithoutSinger(judged) || heardAllCoversOfSong(target, clips, credited);
  const reason = verdict === "same" ? null : verdict === "other" || onlyCovers
    ? (onlyCovers ? "shazam_heard_only_covers" as const : "shazam_named_another_song" as const)
    : null;
  emitMusicEvent({
    event: "music_download",
    stage: "song_check",
    status: verdict === "same" ? "success" : reason ? "skipped" : "empty",
    failureReason: verdict === "same" ? null : reason ?? "shazam_not_sure",
    startedAt,
    details: { source: candidate.source, answeredClips: clips.length, heardHash: heard ? hashMusicIdentifier(`${heard.artist} ${heard.title}`) : null },
  });
  return reason;
}

/** نتیجهٔ درستِ بعدیِ همان جستجو را در صف، به ترتیب کیفیت، می‌گذارد. */
async function queueNextVersion(
  queue: SourcedMp3[],
  at: number,
  rejected: SourcedMp3,
  options: { before?: SourcedMp3 | null; timeoutMs?: number } = {}
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = await Promise.race([
    rejected.next?.() ?? null,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), options.timeoutMs ?? STREAM_FALLBACK_TIMEOUT_MS); }),
  ]).catch(() => null).finally(() => clearTimeout(timer));
  if (!next) return false;
  const worse = queue.findIndex((other, i) => i >= at && (other === options.before || compareSongs(next, other) < 0));
  queue.splice(worse < 0 ? queue.length : worse, 0, next);
  return true;
}

async function sendSingleAudioCandidate(
  ctx: Context,
  candidate: SourcedMp3,
  meta: MusicReplyMeta,
  cover: CoverAssets,
  replyToMessageId?: number,
  options: { deadlineAt?: number; rejectReencoded?: boolean; target?: SongTarget; credit?: SongCredit } = {}
) {
  const uploadMeta = { ...meta, releaseDate: meta.releaseDate ?? candidate.releaseDate };
  const { target, deadlineAt } = options;
  // شزم هم‌زمان با تگ‌زدن و سنجش کیفیت گوش می‌دهد تا زمان کمتری به درخواست اضافه شود
  let anotherSong: Promise<WrongSongError["reason"] | null> | undefined;
  const upload = await prepareAudioUpload(candidate, uploadMeta, cover, deadlineAt, (audio) => {
    if (target) anotherSong = wrongSongOf(audio, candidate, target, candidate.durationSec ?? meta.durationSec, deadlineAt, options.credit).catch(() => null);
  });
  const wrong = await anotherSong;
  if (wrong) throw new WrongSongError(wrong);
  if (options.rejectReencoded && upload.quality?.origin === "reencoded") throw new ReencodedAudioError();
  const message = await sendMusicAudioMessage(
    ctx,
    upload.file,
    { ...uploadMeta, durationSec: meta.durationSec ?? candidate.durationSec },
    cover.thumb,
    replyToMessageId
  );
  return { message, quality: upload.quality };
}

function formatMp3NotFoundOutcome(track: {
  artist: string;
  title: string;
  youtubeUrl?: string;
}, onlyWrongSongs = false): { ok: false; errorText: string; youtubeUrl?: string } {
  const label =
    !isGenericMusicArtist(track.artist)
      ? `${escapeHtml(track.artist)} - ${escapeHtml(track.title)}`
      : escapeHtml(track.title);
  return {
    ok: false,
    errorText: onlyWrongSongs
      ? `🎵 <b>${label}</b> رو شناختم، ولی فایل‌هایی که پیدا شد نسخهٔ خودِ این آهنگ نبود.\n👇 از این لینک گوش بده`
      : `🎵 <b>${label}</b> رو پیدا کردم، ولی لینک MP3‌ش باز نشد.\n👇 از این لینک گوش بده`,
    youtubeUrl: track.youtubeUrl,
  };
}

function formatMasterUnavailableOutcome(track: { artist: string; title: string }): DeliveryOutcome {
  const label = !isGenericMusicArtist(track.artist)
    ? `${escapeHtml(track.artist)} - ${escapeHtml(track.title)}`
    : escapeHtml(track.title);
  return {
    ok: false,
    errorText:
      `🎵 <b>${label}</b> رو شناختم، ولی <b>۳۲۰ موجود نیست</b>.\n` +
      "هنوز نسخهٔ lossless تأییدشده‌ای ازش ندارم و فایل ۳۲۰ غیرواقعی نمی‌فرستم.",
    offerBestAvailable: true,
  };
}

const SEARCH_TIMEOUT_TEXT =
  "⏱ جستجو این بار طول کشید و کامل نشد.\nیه بار دیگه امتحان کن؛ اگه باز هم نشد، اسم خواننده + آهنگ رو دقیق بنویس.";

async function deliverMusicResolution(
  ctx: Context,
  resolution: MusicResolution,
  replyToId: number,
  retryFresh: () => Promise<MusicResolution>,
  options: DeliveryOptions
): Promise<DeliveryOutcome> {
  const startedAt = Date.now();
  const emitDelivery = (
    status: "success" | "failure" | "empty" | "skipped" | "partial_failure",
    failureReason: string | null,
    details: Record<string, unknown> = {}
  ) =>
    emitMusicEvent({
      event: "music_delivery",
      stage: "delivery",
      status,
      failureReason,
      startedAt,
      details: {
        resolutionKind: resolution.kind,
        ...details,
      },
    });

  if (resolution.kind === "unsupported_playlist") {
    emitDelivery("skipped", "unsupported_playlist", { provider: resolution.provider });
    return {
      ok: false,
      errorText:
        "🎵 این لینک پلی‌لیست/آلبومه و من فقط تک‌آهنگ دانلود می‌کنم.\nلینک مستقیم خودِ آهنگ رو بفرست، یا اسم خواننده و آهنگ رو بنویس.",
    };
  }

  if (resolution.kind === "not-found") {
    emitDelivery("empty", resolution.reason, {
      identifiedBy: resolution.track?.identifiedBy ?? null,
    });
    if (resolution.reason === "timeout") {
      return {
        ok: false,
        errorText: SEARCH_TIMEOUT_TEXT,
      };
    }
    if (resolution.reason === "shazam_no_match") {
      return {
        ok: false,
        errorText:
          "🎧 از روی این صدا نتونستم آهنگ رو بشناسم.\nبخش واضح‌تر و بلندتری (۵ تا ۱۰ ثانیه) بفرست، یا اسم آهنگ و خواننده رو بنویس.",
      };
    }
    if (resolution.reason === "master_not_found" && resolution.track) {
      return formatMasterUnavailableOutcome(resolution.track);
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
      quality: entry.quality ?? null,
      attribution: entry.master?.attribution,
    };

    // تامبنیل صوت از کش‌فایلید خوانده نمی‌شود (سایز تلگرام برای thumbnail محدود است)
    const cachedThumbSource = meta.coverThumbUrl
      ? undefined
      : await fetchCoverBuffer(entry.coverUrl ?? undefined, MAX_THUMB_BYTES).catch((error: unknown) => {
          emitMusicFailure({
            event: "music_cover",
            stage: "thumbnail",
            error,
            failureReason: "cover_thumbnail_fetch_failed",
            details: { cached: true },
          });
          return undefined;
        });
    const cover: CoverAssets = {
      fileId: entry.coverFileId ?? undefined,
      thumb: await prepareAudioThumbnail(cachedThumbSource, meta.coverThumbUrl),
    };

    let coverMessage: CoverMessageRef | null = options.existingCoverMessage ?? null;
    const coverWasCreated = !coverMessage;
    try {
      // اگر کارت از قبل در پیام لینک اسپاتیفای هست، فقط فایل صوتی را به همان پیام وصل می‌کنیم.
      if (!coverMessage) coverMessage = await sendMusicCoverMessage(ctx, meta, replyToId, cover);
      const cachedAudio = await sendMusicAudioMessage(
        ctx,
        entry.telegramFileId,
        meta,
        cover.thumb,
        coverMessage.messageId
      );
      if (!isDeliveredMusicDurationValid(cachedAudio.audio?.duration, entry.durationSec)) {
        emitDelivery("failure", "cached_audio_duration_mismatch", {
          cached: true,
          source: entry.source,
          expectedDurationSec: entry.durationSec ?? null,
          actualDurationSec: cachedAudio.audio?.duration ?? null,
          fileIdHash: fileIdHash(cachedAudio.audio?.file_id ?? entry.telegramFileId),
        });
        console.warn("cached Telegram audio duration mismatch; invalidating:", entry.cacheKey);
        if (ctx.chat) {
          await ctx.api.deleteMessage(ctx.chat.id, cachedAudio.message_id).catch((error: unknown) => {
            const safe = safeFetchErrorFields(error);
            emitMusicEvent({
              event: "music_delivery",
              stage: "cleanup",
              status: "failure",
              failureReason: safe.failureReason,
              details: { operation: "delete_mismatched_audio", ...safe },
            });
          });
          if (coverWasCreated) {
            await ctx.api.deleteMessage(ctx.chat.id, coverMessage.messageId).catch(() => {});
          }
        }
        await invalidateMusicCache(entry.cacheKey, entry.youtubeId, resolution.rawQuery);
        return await deliverMusicResolution(ctx, await retryFresh(), replyToId, retryFresh, options);
      }
      if (!coverWasCreated && meta.quality) await updateCoverCaption(ctx, coverMessage, meta);
      await recordMusicCacheHit(entry.cacheKey);
      const deliveredFileId = cachedAudio.audio?.file_id ?? entry.telegramFileId;
      activeMusicDiagnostics()?.recordDelivery({
        cached: true,
        source: entry.source,
        fileSizeBytes: cachedAudio.audio?.file_size ?? null,
        mediaDurationSec: cachedAudio.audio?.duration ?? null,
        fileIdHash: fileIdHash(deliveredFileId),
      });
      emitMusicEvent({
        event: "music_telegram_upload",
        stage: "telegram_upload",
        status: "success",
        startedAt,
        details: {
          cached: true,
          source: entry.source,
          format: safeAudioExtension(entry.quality?.codec === "AAC" ? "m4a" : "mp3"),
          fileSizeBytes: cachedAudio.audio?.file_size ?? null,
          mediaDurationSec: cachedAudio.audio?.duration ?? null,
          fileIdHash: fileIdHash(deliveredFileId),
        },
      });
      emitDelivery("success", null, {
        cached: true,
        source: entry.source,
        format: safeAudioExtension(entry.quality?.codec === "AAC" ? "m4a" : "mp3"),
        fileSizeBytes: cachedAudio.audio?.file_size ?? null,
        mediaDurationSec: cachedAudio.audio?.duration ?? null,
        fileIdHash: fileIdHash(deliveredFileId),
      });
      return { ok: true };
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 400) {
        emitDelivery("failure", "stale_cached_file_id", {
          cached: true,
          source: entry.source,
          fileIdHash: fileIdHash(entry.telegramFileId),
          telegramErrorCode: err.error_code,
        });
        console.warn("stale cached file_id invalidated:", entry.cacheKey);
        if (coverWasCreated && coverMessage && ctx.chat) {
          await ctx.api.deleteMessage(ctx.chat.id, coverMessage.messageId).catch(() => {});
        }
        await invalidateMusicCache(entry.cacheKey, entry.youtubeId, resolution.rawQuery);
        const fresh = await retryFresh();
        return await deliverMusicResolution(ctx, fresh, replyToId, retryFresh, options);
      }
      const safe = safeFetchErrorFields(err);
      emitMusicEvent({
        event: "music_telegram_upload",
        stage: "telegram_upload",
        status: "failure",
        failureReason: safe.failureReason,
        startedAt,
        details: {
          cached: true,
          source: entry.source,
          fileIdHash: fileIdHash(entry.telegramFileId),
          ...safe,
        },
      });
      throw err;
    }
  }

  // resolution.kind === "sourced"
  const { mp3, rawQuery, track } = resolution;
  const candidateQueue: SourcedMp3[] = [mp3, ...(resolution.alternatives ?? [])];
  const triedSources = new Set<SourcedMp3["source"]>();
  const { deadlineAt } = options;
  const remainingMs = () => (deadlineAt === undefined ? Infinity : deadlineAt - UPLOAD_RESERVE_MS - Date.now());
  const target = buildSongTarget(track, rawQuery);
  /** آنچه فایلِ انتخاب‌شده دربارهٔ هنرمندش می‌گوید؛ تگ‌های خودِ فایل بعد از دانلود کامل‌تر می‌شود.
   *  شناسایی از جستجو نامش را از خودِ فایل گرفته؛ در متن کاربرِ بدون نام خواننده آن نام خواننده نیست. */
  const singerInText = target.requests.every((request) => request.singers.length);
  const fileCredit = (candidate: SourcedMp3): SongCredit => {
    // هر نامزد کاور/ریمیکسِ خودش را دارد؛ creditِ نامزد انتخاب‌شده نباید روی نامزد بعدی بنشیند.
    const sourceCredit = candidate.credit ?? (candidate === mp3 ? track.credit : undefined);
    const { artist: listedArtist, ...listed } = sourceCredit ?? {};
    return {
      title: candidate.title ?? listed.title ?? track.title,
      artist: candidate.credit?.artist ?? (singerInText ? candidate.artist ?? track.artist : undefined),
      ...listed,
      ...(listedArtist && singerInText ? { artist: candidate.credit?.artist ?? listedArtist } : {}),
    };
  };
  /** ۳۲۰ِ مشکوکی که کنار گذاشته شد؛ اگر جایگزین نرسید همان را با کپشن صادقانه می‌فرستیم. */
  let suspect: SourcedMp3 | null = null;
  const expectedDuration = (candidate: SourcedMp3) =>
    candidate.match ? candidate.durationSec ?? track.durationSec : track.durationSec;

  const replyMeta: MusicReplyMeta = {
    title: track.title,
    artist: track.artist,
    releaseDate: track.releaseDate ?? null,
    durationSec: track.durationSec,
    coverUrl: track.coverUrl ?? mp3.coverUrl ?? null,
    coverThumbUrl: track.coverThumbUrl ?? mp3.coverThumbUrl ?? null,
  };

  // کاور و تامبنیل یک‌بار ساخته و بین همهٔ نامزدها به اشتراک گذاشته می‌شوند
  const sharedCover: CoverAssets = await resolveCoverAssets(replyMeta, mp3.coverUrl);

  // کارت Spotify از قبل ارسال شده باشد، همان کارت حفظ می‌شود و دوباره کاور نمی‌فرستیم.
  const coverWasCreated = !options.existingCoverMessage;
  const coverMessage =
    options.existingCoverMessage ??
    (await sendMusicCoverMessage(ctx, replyMeta, replyToId, sharedCover));

  let sent: Message.AudioMessage | null = null;
  let deliveredQuality: DeliveredQuality | null = null;
  let deliveredSource: SourcedMp3 = mp3;
  let deliveredCandidateIndex = 0;
  let idx = 0;
  let lastTooLargeError: UserError | null = null;
  let wrongSongs = 0;
  const failures: Array<Record<string, unknown>> = [];

  while (idx < candidateQueue.length) {
    if (idx > 0 && remainingMs() < MIN_CANDIDATE_BUDGET_MS) break;
    const current = candidateQueue[idx++];
    const attemptStartedAt = Date.now();
    // نسخهٔ درستِ منبع دیگر؛ فایل‌های سایت‌های فارسی معمولاً کپی یکدیگرند
    const replacementAt = suspect || remainingMs() < 2 * MIN_CANDIDATE_BUDGET_MS ? -1 : candidateQueue.findIndex((next, i) =>
      i >= idx && next.source !== current.source && next.match?.basis === current.match?.basis &&
      (next.match?.confidence ?? 0) >= (current.match?.confidence ?? 0) && (next.kbps ?? 0) >= MIN_REENCODE_ALTERNATIVE_KBPS);
    const keepsFallback = idx < candidateQueue.length && remainingMs() >= 2 * FALLBACK_SHARE_MS;
    const attemptDeadline = deadlineAt !== undefined && keepsFallback ? deadlineAt - FALLBACK_SHARE_MS : deadlineAt;
    try {
      if (!sharedCover.full && !sharedCover.thumb && current.coverUrl && current.coverUrl !== replyMeta.coverUrl) {
        const extra = await resolveCoverAssets(
          { ...replyMeta, coverUrl: current.coverUrl, coverThumbUrl: current.coverThumbUrl },
          current.coverUrl
        );
        sharedCover.full = extra.full;
        sharedCover.thumb = extra.thumb;
      }
      const delivery = await sendSingleAudioCandidate(
        ctx,
        current,
        { ...replyMeta, durationSec: expectedDuration(current) ?? current.durationSec },
        sharedCover,
        coverMessage.messageId,
        { deadlineAt: attemptDeadline, rejectReencoded: replacementAt >= 0, target, credit: fileCredit(current) }
      );
      sent = delivery.message;
      deliveredQuality = delivery.quality;
      if (!isDeliveredMusicDurationValid(sent.audio?.duration, expectedDuration(current))) {
        const mismatchedMessageId = sent.message_id;
        const actualDuration = sent.audio?.duration;
        sent = null;
        if (ctx.chat) {
          await ctx.api.deleteMessage(ctx.chat.id, mismatchedMessageId).catch(() => {});
        }
        throw new Error(
          `Telegram audio duration mismatch: expected ${expectedDuration(current) ?? "unknown"}, received ${actualDuration ?? "unknown"}`
        );
      }
      deliveredCandidateIndex = idx - 1;
      deliveredSource = current;
      emitMusicEvent({
        event: "music_download",
        stage: "candidate_delivery",
        status: "success",
        startedAt: attemptStartedAt,
        details: {
          attemptIndex: idx - 1,
          candidateCount: candidateQueue.length,
          source: current.source,
          qualityLabel: current.qualityLabel ?? null,
        },
      });
      break;
    } catch (err) {
      if (err instanceof ReencodedAudioError) {
        emitMusicEvent({
          event: "music_download",
          stage: "candidate_delivery",
          status: "skipped",
          failureReason: "suspected_reencode",
          startedAt: attemptStartedAt,
          details: { attemptIndex: idx - 1, source: current.source, kbps: current.kbps ?? null },
        });
        suspect = current;
        const [replacement] = candidateQueue.splice(replacementAt, 1);
        candidateQueue.splice(idx, 0, replacement, current);
        continue;
      }
      if (err instanceof UserError && !(err.message.includes("۵۰") || err.message.includes("50"))) {
        const safe = safeFetchErrorFields(err);
        emitMusicEvent({
          event: "music_download",
          stage: "candidate_delivery",
          status: "failure",
          failureReason: safe.failureReason,
          startedAt: attemptStartedAt,
          level: "error",
          details: { attemptIndex: idx - 1, source: current.source, fatal: true, ...safe },
        });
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
        const safe = safeFetchErrorFields(err);
        emitMusicEvent({
          event: "music_download",
          stage: "candidate_delivery",
          status: "failure",
          failureReason: safe.failureReason,
          startedAt: attemptStartedAt,
          level: "error",
          details: { attemptIndex: idx - 1, source: current.source, fatal: true, ...safe },
        });
        throw err;
      }
      const wrongSong = err instanceof WrongSongError;
      if (wrongSong) wrongSongs++;
      const safe = safeFetchErrorFields(err, undefined);
      const failureReason = isTooLarge
        ? "audio_file_too_large"
        : wrongSong
        ? err.reason
        : err instanceof Error && err.message.startsWith("Telegram audio duration mismatch")
          ? "telegram_audio_duration_mismatch"
          : safe.failureReason;
      failures.push({
        attemptIndex: idx - 1,
        source: current.source,
        failureReason,
        httpStatus: safe.httpStatus,
        telegramErrorCode: safe.telegramErrorCode,
        errorName: safe.errorName,
        errorType: safe.errorType,
      });
      emitMusicEvent({
        event: "music_download",
        stage: "candidate_delivery",
        status: "failure",
        failureReason,
        startedAt: attemptStartedAt,
        details: {
          attemptIndex: idx - 1,
          candidateCount: candidateQueue.length,
          source: current.source,
          ...safe,
        },
      });
      console.warn(
        `music candidate delivery failed (${current.source}):`,
        err instanceof Error ? err.message : "unknown"
      );

      // فقط همین فایل اشتباه بود، نه کل منبع
      const nextWithinMs = remainingMs() - MIN_CANDIDATE_BUDGET_MS;
      if (wrongSong && nextWithinMs > 0 &&
        await queueNextVersion(candidateQueue, idx, current, { before: suspect, timeoutMs: Math.min(nextWithinMs, STREAM_FALLBACK_TIMEOUT_MS) })) continue;

      // فایل این منبع تحویل‌پذیر نبود؛ منبع بعدیِ مجاز برای همین حالت پرسیده می‌شود.
      triedSources.add(current.source);
      if (idx >= candidateQueue.length && remainingMs() > 2 * MIN_CANDIDATE_BUDGET_MS) {
        const next = await sourceMp3ForTrack(track, {
          rawQuery,
          masterOnly: options.masterOnly,
          exclude: triedSources,
          signal: deadlineAt === undefined ? undefined : AbortSignal.timeout(Math.floor(remainingMs() - MIN_CANDIDATE_BUDGET_MS)),
        }).catch((error: unknown) => {
          const safeNext = safeFetchErrorFields(error);
          emitMusicEvent({
            event: "music_download",
            stage: "lazy_fallback",
            status: "failure",
            failureReason: safeNext.failureReason,
            details: { operation: "sourceMp3ForTrack", ...safeNext },
          });
          return null;
        });
        if (next) candidateQueue.push(next.mp3, ...next.alternatives);
      }
    }
  }

  if (!sent) {
    // کاوری که همین عملیات ساخته باشد حذف می‌شود؛ کارت انتخاب اسپاتیفای متعلق به کاربر است و می‌ماند.
    if (coverWasCreated && ctx.chat) {
      await ctx.api.deleteMessage(ctx.chat.id, coverMessage.messageId).catch(() => {});
    }
    emitDelivery("failure", lastTooLargeError ? "audio_file_too_large" : "all_candidates_failed", {
      cached: false,
      candidateCount: candidateQueue.length,
      attemptedCandidates: idx,
      attempts: failures,
    });
    if (lastTooLargeError) {
      return { ok: false, errorText: lastTooLargeError.message };
    }
    if (remainingMs() < MIN_CANDIDATE_BUDGET_MS) return { ok: false, errorText: SEARCH_TIMEOUT_TEXT };
    if (options.masterOnly) {
      // مستر هست ولی به کاربر نرسید؛ «موجود نیست» گفتن این‌جا نادرست است.
      return { ok: false, errorText: "😕 نسخهٔ ۳۲۰ این آهنگ رو دارم، ولی الان ارسالش نشد. چند دقیقه دیگه دوباره امتحان کن." };
    }
    return formatMp3NotFoundOutcome(track, wrongSongs > 0 && wrongSongs === failures.length);
  }

  if (deliveredQuality) {
    await updateCoverCaption(ctx, coverMessage, {
      ...replyMeta,
      quality: deliveredQuality,
      attribution: deliveredSource.master?.attribution,
    });
  }

  const telegramFileId = sent.audio?.file_id;
  const actualDurationSec = sent.audio?.duration;
  const expectedDurationSec = expectedDuration(deliveredSource);
  const durationValidated = isDeliveredMusicDurationValid(actualDurationSec, expectedDurationSec);
  const candidateYoutubeId = track.youtubeId;
  // A late fallback's YouTube ID is transport metadata, not a reason to alter
  // the locked cache identity. Persist it only when the existing cache key stays
  // canonical with that secondary ID attached.
  const cacheYoutubeId =
    candidateYoutubeId &&
    buildTrackCacheKey(track.artist, track.title, candidateYoutubeId, track.spotifyId) ===
      track.cacheKey
      ? candidateYoutubeId
      : null;
  if (telegramFileId && durationValidated && deliveredSource.master) {
    await saveMasterTelegramFile(deliveredSource.master.deliveryId, telegramFileId);
  } else if (telegramFileId && durationValidated && track.identifiedBy !== "filename_hint") {
    await saveMusicCache(
      {
        cacheKey: track.cacheKey,
        title: track.title,
        artist: track.artist,
        source: deliveredSource.source,
        spotifyId: track.spotifyId ?? null,
        youtubeId: cacheYoutubeId,
        youtubeUrl: cacheYoutubeId ? track.youtubeUrl ?? null : null,
        mp3Url: deliveredSource.mp3Url,
        telegramFileId,
        durationSec: actualDurationSec,
        coverUrl: track.coverUrl ?? deliveredSource.coverUrl ?? null,
        coverThumbUrl: track.coverThumbUrl ?? deliveredSource.coverThumbUrl ?? null,
        coverFileId: coverMessage.coverFileId ?? null,
        releaseDate: replyMeta.releaseDate ?? deliveredSource.releaseDate ?? null,
        quality: deliveredQuality,
      },
      rawQuery,
      {
        identifiedBy: track.identifiedBy,
        confidence: track.confidence,
        expectedDurationSec,
        expectedIdentity: { artist: track.artist, title: track.title, durationSec: expectedDurationSec },
      }
    );
    emitMusicEvent({
      event: "music_cache",
      stage: "cache_save",
      status: "success",
      details: { cached: true, source: deliveredSource.source },
    });
  } else if (telegramFileId) {
    emitDelivery("partial_failure", "cache_save_skipped_unvalidated_duration", {
      cached: false,
      source: deliveredSource.source,
      expectedDurationSec: expectedDurationSec ?? null,
      actualDurationSec: actualDurationSec ?? null,
      identifiedBy: track.identifiedBy,
    });
    console.warn("music cache save skipped: delivered duration/identity was not validated", {
      cacheKey: track.cacheKey,
      actualDurationSec,
      expectedDurationSec,
      identifiedBy: track.identifiedBy,
    });
  }

  const finalFormat = safeAudioExtension(deliveredSource.fileExtension ?? null);
  const fileSizeBytes = sent.audio?.file_size ?? null;
  activeMusicDiagnostics()?.recordDelivery({
    cached: false,
    source: deliveredSource.source,
    format: finalFormat,
    fileSizeBytes,
    mediaDurationSec: actualDurationSec ?? null,
    fileIdHash: fileIdHash(telegramFileId ?? null),
    qualityLabel: deliveredSource.qualityLabel ?? null,
    attemptIndex: deliveredCandidateIndex,
  });
  emitMusicEvent({
    event: "music_telegram_upload",
    stage: "telegram_upload",
    status: "success",
    startedAt,
    details: {
      cached: false,
      source: deliveredSource.source,
      format: finalFormat,
      fileSizeBytes,
      mediaDurationSec: actualDurationSec ?? null,
      fileIdHash: fileIdHash(telegramFileId ?? null),
      attemptIndex: deliveredCandidateIndex,
    },
  });
  emitDelivery("success", null, {
    cached: false,
    source: deliveredSource.source,
    format: finalFormat,
    fileSizeBytes,
    mediaDurationSec: actualDurationSec ?? null,
    fileIdHash: fileIdHash(telegramFileId ?? null),
    attemptIndex: deliveredCandidateIndex,
    failedAttempts: failures.length,
  });
  return { ok: true };
}

async function runWithSearchStatus(
  ctx: Context,
  replyToId: number,
  work: () => Promise<DeliveryOutcome>,
  options: { route?: string } = {}
) {
  const execute = async () => {
      const diagnostics = activeMusicDiagnostics() ?? new MusicRequestDiagnostics();
      const statusMsg = await ctx
        .reply(
          "🎧 دارم می‌گردم…",
          { reply_parameters: { message_id: replyToId } },
          textReplySignal()
        )
        .catch((error: unknown) => {
          const safe = safeFetchErrorFields(error);
          emitMusicEvent({
            event: "music_request",
            stage: "status_message",
            status: "failure",
            failureReason: safe.failureReason,
            details: { operation: "send_status", ...safe },
          });
          return null;
        });

      await ctx.replyWithChatAction("upload_voice").catch((error: unknown) => {
        const safe = safeFetchErrorFields(error);
        emitMusicEvent({
          event: "music_request",
          stage: "status_message",
          status: "failure",
          failureReason: safe.failureReason,
          details: { operation: "chat_action", ...safe },
        });
      });

      try {
        const outcome = await work();
        if (outcome.ok) {
          if (statusMsg && ctx.chat) {
            await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch((error: unknown) => {
              const safe = safeFetchErrorFields(error);
              emitMusicEvent({
                event: "music_request",
                stage: "status_message",
                status: "failure",
                failureReason: safe.failureReason,
                details: { operation: "delete_status", ...safe },
              });
            });
          }
          emitMusicEvent({
            event: "music_request",
            stage: "request",
            status: "success",
            details: { phase: "handled", route: options.route ?? "music" },
          });
          diagnostics.finish("delivered");
          return;
        }

        const kb = outcome.youtubeUrl
          ? new InlineKeyboard().url("گوش دادن در یوتیوب", outcome.youtubeUrl)
          : outcome.offerBestAvailable
            ? new InlineKeyboard().text("🎧 بهترین نسخهٔ موجود رو می‌خوام", "music:quality:best")
            : undefined;
        const text = outcome.errorText ?? "🤔 چیزی پیدا نشد.";

        if (statusMsg && ctx.chat) {
          await ctx.api
            .editMessageText(
              ctx.chat.id,
              statusMsg.message_id,
              text,
              { ...HTML, reply_markup: kb },
              textReplySignal()
            )
            .catch(async (editError: unknown) => {
              const safe = safeFetchErrorFields(editError);
              emitMusicEvent({
                event: "music_request",
                stage: "status_message",
                status: "failure",
                failureReason: safe.failureReason,
                details: { operation: "edit_status_result", fallback: "reply", ...safe },
              });
              await ctx.reply(text, { ...HTML, reply_markup: kb }, textReplySignal()).catch(() => {});
            });
        } else {
          await ctx.reply(text, { ...HTML, reply_markup: kb });
        }
        diagnostics.finish("not_found");
      } catch (err) {
        const userMessage =
          err instanceof UserError
            ? err.message
            : "😕 یه خطایی توی پردازش افتاد.\nچند لحظه دیگه دوباره امتحان کن.";

        if (!(err instanceof UserError)) {
          const safe = safeFetchErrorFields(err);
          emitMusicEvent({
            event: "music_request",
            stage: "request",
            status: "failure",
            failureReason: safe.failureReason,
            level: "error",
            details: { phase: "threw", route: options.route ?? "music", ...safe },
          });
          console.error("music handler error:", err instanceof Error ? err.message : "unknown");
          await logOperationalError("music.pipeline", err);
          diagnostics.finish("failed", safe.failureReason);
        } else {
          emitMusicEvent({
            event: "music_request",
            stage: "request",
            status: "failure",
            failureReason: "user_error",
            details: { phase: "rejected", route: options.route ?? "music", errorName: err.name },
          });
          diagnostics.finish("failed", "user_error");
        }

        if (statusMsg && ctx.chat) {
          await ctx.api
            .editMessageText(ctx.chat.id, statusMsg.message_id, userMessage, undefined, textReplySignal())
            .catch(async (editError: unknown) => {
              const safe = safeFetchErrorFields(editError);
              emitMusicEvent({
                event: "music_request",
                stage: "status_message",
                status: "failure",
                failureReason: safe.failureReason,
                details: { operation: "edit_status_error", fallback: "reply", ...safe },
              });
              await ctx.reply(userMessage, undefined, textReplySignal()).catch(() => {});
            });
        } else {
          await ctx.reply(userMessage);
        }
      }
  };
  if (activeMusicDiagnostics()) return execute();
  return runWithMusicDiagnostics(execute, { route: options.route ?? "music" });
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

  const chat = ctx.chat;
  return withMusicRequestScope("spotify_artist_bulk", async () => {
    const startedAt = Date.now();
    const artistHash = hashMusicIdentifier(artistId);
    emitMusicEvent({
      event: "music_request",
      stage: "request",
      status: "success",
      details: { phase: "received", route: "spotify_artist_bulk", artistHash },
    });

    if (!(await acquireBulkLock(userId))) {
      emitMusicEvent({
        event: "spotify.artist.tracks",
        stage: "artist_bulk",
        status: "skipped",
        failureReason: "bulk_lock_busy",
        startedAt,
        details: { artistHash },
      });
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
      .catch((error: unknown) => {
        const safe = safeFetchErrorFields(error);
        emitMusicEvent({
          event: "spotify.artist.tracks",
          stage: "status_message",
          status: "failure",
          failureReason: safe.failureReason,
          details: { artistHash, operation: "send_status", ...safe },
        });
        return null;
      });

    const editStatus = async (text: string) => {
      if (statusMsg && ctx.chat) {
        await ctx.api
          .editMessageText(ctx.chat.id, statusMsg.message_id, text, { ...HTML })
          .catch((error: unknown) => {
            const safe = safeFetchErrorFields(error);
            emitMusicEvent({
              event: "spotify.artist.tracks",
              stage: "status_message",
              status: "failure",
              failureReason: safe.failureReason,
              details: { artistHash, operation: "edit_status", ...safe },
            });
          });
      }
    };

    let totalTracks = 0;
    let cachedCount = 0;
    let skipped = 0;
    let failed = 0;
    try {
      const fetched = await fetchSpotifyArtistTracks(artistId, 10).catch((error: unknown) => {
        const safe = safeFetchErrorFields(error);
        emitMusicEvent({
          event: "spotify.artist.tracks",
          stage: "artist_bulk",
          status: "failure",
          failureReason: safe.failureReason,
          startedAt,
          level: "warn",
          details: { artistHash, operation: "fetchSpotifyArtistTracks", ...safe },
        });
        return null;
      });
      if (!fetched || !fetched.tracks.length) {
        emitMusicEvent({
          event: "spotify.artist.tracks",
          stage: "artist_bulk",
          status: "empty",
          failureReason: "artist_has_no_tracks",
          startedAt,
          details: { artistHash, hasResponse: Boolean(fetched) },
        });
        await editStatus("❌ آهنگی از این آرتیست پیدا نشد.");
        return;
      }

      const { artist, tracks } = fetched;
      totalTracks = tracks.length;
      await editStatus(
        `🎧 بالک <b>${escapeHtml(artist)}</b>: ۰/${tracks.length} — در حال دانلود…`
      );

      for (let i = 0; i < tracks.length; i++) {
        const ref = tracks[i];
        const itemStartedAt = Date.now();
        const itemHash = hashMusicIdentifier(ref.spotifyId ?? `${ref.artist}|${ref.title}`);
        try {
          const cacheKey = buildTrackCacheKey(ref.artist, ref.title, undefined, ref.spotifyId);
          const existing = await lookupMusicCache({
            cacheKey,
            spotifyId: ref.spotifyId,
            expectedDurationSec: ref.durationSec,
          }).catch((error: unknown) => {
            const safe = safeFetchErrorFields(error);
            emitMusicEvent({
              event: "music_cache",
              stage: "cache_lookup",
              status: "failure",
              failureReason: safe.failureReason,
              startedAt: itemStartedAt,
              details: { artistBulk: true, trackHash: itemHash, ...safe },
            });
            return null;
          });
          if (existing) {
            skipped++;
            emitMusicEvent({
              event: "music_cache",
              stage: "cache_lookup",
              status: "hit",
              startedAt: itemStartedAt,
              details: { artistBulk: true, trackHash: itemHash, source: existing.source },
            });
          } else {
            const track: IdentifiedTrack = {
              title: ref.title,
              artist: ref.artist,
              spotifyId: ref.spotifyId,
              cacheKey,
              isPersian:
                isPersianText(`${ref.artist} ${ref.title}`) ||
                isLikelyPersianTrack(ref.artist, ref.title),
              durationSec: ref.durationSec,
              coverUrl: ref.coverUrl,
              identifiedBy: "spotify",
              confidence: "high",
            };
            const sourced = await sourceMp3ForTrack(track, {}).catch((error: unknown) => {
              const safe = safeFetchErrorFields(error);
              emitMusicEvent({
                event: "music_resolve",
                stage: "source_mp3",
                status: "failure",
                failureReason: safe.failureReason,
                startedAt: itemStartedAt,
                details: { artistBulk: true, trackHash: itemHash, ...safe },
              });
              return null;
            });
            if (sourced?.mp3.source !== "master") await enqueueMasterUpgrade(track);

            let delivered: SourcedMp3 | null = null;
            let deliveredQuality: DeliveredQuality | null = null;
            let telegramFileId: string | null = null;
            let sentDuration: number | undefined;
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
                (error: unknown) => {
                  const safe = safeFetchErrorFields(error);
                  emitMusicEvent({
                    event: "music_cover",
                    stage: "cover_assets",
                    status: "failure",
                    failureReason: safe.failureReason,
                    startedAt: itemStartedAt,
                    details: { artistBulk: true, trackHash: itemHash, ...safe },
                  });
                  return {} as CoverAssets;
                }
              );
              const queue = [sourced.mp3, ...sourced.alternatives];
              const target = buildSongTarget(sourced.track);
              for (let i = 0; i < queue.length; i++) {
                const candidate = queue[i];
                try {
                  const { message: sent, quality } = await sendSingleAudioCandidate(ctx, candidate, meta, cover, undefined, { target });
                  const fid = sent.audio?.file_id;
                  const candidateDuration = sent.audio?.duration;
                  if (fid && isDeliveredMusicDurationValid(candidateDuration, sourced.track.durationSec)) {
                    telegramFileId = fid;
                    delivered = candidate;
                    deliveredQuality = quality;
                    sentDuration = candidateDuration;
                    // پیام فایل در چت ادمین می‌ماند فقط تا ذخیره روی تلگرام؛ بعد حذفش می‌کنیم
                    await ctx.api.deleteMessage(chat.id, sent.message_id).catch(() => {});
                    break;
                  }
                  if (fid) {
                    await ctx.api.deleteMessage(chat.id, sent.message_id).catch(() => {});
                  }
                  emitMusicEvent({
                    event: "music_download",
                    stage: "candidate_delivery",
                    status: "failure",
                    failureReason: fid ? "telegram_audio_duration_mismatch" : "telegram_audio_missing",
                    startedAt: itemStartedAt,
                    details: {
                      artistBulk: true,
                      trackHash: itemHash,
                      source: candidate.source,
                      expectedDurationSec: sourced.track.durationSec ?? null,
                      actualDurationSec: candidateDuration ?? null,
                    },
                  });
                } catch (error: unknown) {
                  // نامزد بعدی را امتحان می‌کنیم
                  if (error instanceof WrongSongError) await queueNextVersion(queue, i + 1, candidate);
                  const safe = safeFetchErrorFields(error);
                  emitMusicEvent({
                    event: "music_download",
                    stage: "candidate_delivery",
                    status: "failure",
                    failureReason: safe.failureReason,
                    startedAt: itemStartedAt,
                    details: {
                      artistBulk: true,
                      trackHash: itemHash,
                      source: candidate.source,
                      ...safe,
                    },
                  });
                }
              }
            }

            const durationValidated = isDeliveredMusicDurationValid(
              sentDuration,
              sourced?.track.durationSec
            );
            if (sourced && delivered && telegramFileId && durationValidated) {
              if (delivered.master) await saveMasterTelegramFile(delivered.master.deliveryId, telegramFileId);
              else await saveMusicCache(
                {
                  cacheKey: sourced.track.cacheKey,
                  title: sourced.track.title,
                  artist: sourced.track.artist,
                  source: delivered.source,
                  spotifyId: sourced.track.spotifyId ?? null,
                  youtubeId: sourced.track.youtubeId ?? null,
                  youtubeUrl: sourced.track.youtubeUrl ?? null,
                  mp3Url: delivered.mp3Url,
                  telegramFileId,
                  durationSec: sentDuration ?? null,
                  coverUrl: sourced.track.coverUrl ?? delivered.coverUrl ?? null,
                  coverThumbUrl: sourced.track.coverThumbUrl ?? delivered.coverThumbUrl ?? null,
                  coverFileId: null,
                  releaseDate: sourced.track.releaseDate ?? delivered.releaseDate ?? null,
                  quality: deliveredQuality,
                },
                undefined,
                {
                  identifiedBy: sourced.track.identifiedBy,
                  confidence: sourced.track.confidence,
                  expectedDurationSec: sourced.track.durationSec,
                  expectedIdentity: {
                    artist: sourced.track.artist,
                    title: sourced.track.title,
                    durationSec: sourced.track.durationSec,
                  },
                }
              ).catch((error: unknown) => {
                const safe = safeFetchErrorFields(error);
                emitMusicEvent({
                  event: "music_cache",
                  stage: "cache_save",
                  status: "failure",
                  failureReason: safe.failureReason,
                  startedAt: itemStartedAt,
                  details: { artistBulk: true, trackHash: itemHash, ...safe },
                });
              });
              cachedCount++;
              emitMusicEvent({
                event: "music_delivery",
                stage: "artist_bulk_item",
                status: "success",
                startedAt: itemStartedAt,
                details: {
                  artistBulk: true,
                  trackHash: itemHash,
                  cached: false,
                  source: delivered.source,
                  format: safeAudioExtension(delivered.fileExtension ?? null),
                  mediaDurationSec: sentDuration ?? null,
                  fileIdHash: fileIdHash(telegramFileId),
                  attemptIndex: i,
                },
              });
            } else {
              failed++;
              emitMusicEvent({
                event: "music_delivery",
                stage: "artist_bulk_item",
                status: "failure",
                failureReason: sourced ? "delivery_not_validated" : "mp3_not_sourced",
                startedAt: itemStartedAt,
                details: {
                  artistBulk: true,
                  trackHash: itemHash,
                  attemptIndex: i,
                  hasSourced: Boolean(sourced),
                  hasDelivered: Boolean(delivered),
                  durationValidated,
                },
              });
            }
          }
        } catch (error: unknown) {
          failed++;
          const safe = safeFetchErrorFields(error);
          emitMusicEvent({
            event: "music_delivery",
            stage: "artist_bulk_item",
            status: "failure",
            failureReason: safe.failureReason,
            startedAt: itemStartedAt,
            level: "error",
            details: { artistBulk: true, trackHash: itemHash, attemptIndex: i, ...safe },
          });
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
      emitMusicEvent({
        event: "spotify.artist.tracks",
        stage: "artist_bulk",
        status: failed === 0 && cachedCount + skipped > 0 ? "success" : "partial_failure",
        failureReason: failed > 0 ? "some_tracks_failed" : null,
        startedAt,
        details: {
          artistHash,
          totalTracks,
          cachedCount,
          skippedCount: skipped,
          failedCount: failed,
        },
      });
      await releaseBulkLock(userId);
    }
  });
}

async function wantsMasterOnly(userId: number): Promise<boolean> {
  return (await getMusicQualityMode(userId)) === "strict";
}

/** سهم جستجو از زمان باقی‌مانده؛ جستجوی دوباره (کش کهنه) از همان ۲۸ ثانیه کم می‌کند، نه از نو. */
function searchBudget(deadlineAt: number): number {
  const deliveryShare = MUSIC_RESOLVE_DEADLINE_MS - MUSIC_SEARCH_BUDGET_MS;
  return Math.max(1_000, Math.min(MUSIC_SEARCH_BUDGET_MS, deadlineAt - deliveryShare - Date.now()));
}

async function resolveAndDeliverText(
  ctx: Context,
  userId: number,
  query: string,
  replyToId: number,
  existingCoverMessage?: CoverMessageRef
): Promise<DeliveryOutcome> {
  const deadlineAt = Date.now() + MUSIC_RESOLVE_DEADLINE_MS;
  const masterOnly = await wantsMasterOnly(userId);
  const resolve = (bypassCache: boolean) =>
    resolveMusicFromText(query, { bypassCache, masterOnly, deadlineMs: searchBudget(deadlineAt) });
  return await deliverMusicResolution(ctx, await resolve(false), replyToId, () => resolve(true), {
    masterOnly,
    existingCoverMessage,
    deadlineAt,
  });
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
    emitMusicEvent({
      event: "music_request",
      stage: "validation",
      status: "failure",
      failureReason: "query_length_out_of_range",
      level: "warn",
      details: { queryLength: query.length, minChars: 2, maxChars: MAX_MUSIC_TEXT_CHARS },
    });
    await ctx.reply("🎵 اسم آهنگ، اسم خواننده، لینک یا یه تیکه از شعر رو بفرست (۲ تا ۲۰۰۰ نویسه).", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  return withMusicRequestScope("music_text", async () => {
  emitMusicEvent({
    event: "music_request",
    stage: "request",
    status: "success",
    details: {
      phase: "received",
      route: "music_text",
      linkKind: parseMusicLink(query)?.kind ?? "text_query",
      queryLength: query.length,
    },
  });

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

  if (parsedLink?.kind === "spotify") {
    if (!(await acquireMusicLock(userId))) {
      await ctx.reply("⏳ جستجوی قبلیت هنوز تموم نشده؛\nچند لحظه صبر کن.", {
        reply_parameters: { message_id: msg.message_id },
      });
      return;
    }

    try {
      await ctx.replyWithChatAction("typing").catch(() => {});
      const track = await resolveSpotifyLinkMeta(parsedLink);
      if (track?.spotifyId && /^[A-Za-z0-9]{22}$/.test(track.spotifyId)) {
        const meta: MusicReplyMeta = {
          title: track.title,
          artist: track.artist,
          releaseDate: track.releaseDate ?? null,
          durationSec: track.durationSec,
          coverUrl: track.coverUrl ?? null,
          coverThumbUrl: track.coverThumbUrl ?? null,
        };
        // «موزیک ویدیو» برای همهٔ کاربران نمایش داده می‌شود؛ «اطلاعات خواننده» فعلاً فقط برای ادمین‌ها.
        // چیدمان: ردیف ۱ «دانلود» و «متن» کنار هم، ردیف ۲ «موزیک ویدیو»، ردیف ۳ «اطلاعات خواننده».
        const isAdmin = await isAdminUser(userId);
        const keyboard = new InlineKeyboard()
          .text("دانلود", `music:spotify:download:${track.spotifyId}`)
          .text("متن", `music:spotify:lyrics:${track.spotifyId}`)
          .row()
          .text("موزیک ویدیو", `music:spotify:musicvideo:${track.spotifyId}`);
        if (isAdmin) {
          keyboard
            .row()
            .text("اطلاعات خواننده", `music:spotify:artist:${track.spotifyId}`);
        }
        const cover = await resolveCoverAssets(meta, meta.coverUrl);
        await sendMusicCoverMessage(ctx, meta, msg.message_id, cover, keyboard);
      } else {
        // اگر متادیتای Spotify در دسترس نبود، رفتار قدیمیِ دانلود مستقیم حفظ می‌شود.
        await runWithSearchStatus(ctx, msg.message_id, async () => {
          return await resolveAndDeliverText(ctx, userId, query, msg.message_id);
        });
      }
    } catch (err) {
      const userMessage =
        err instanceof UserError
          ? err.message
          : "😕 نتونستم اطلاعات این آهنگ اسپاتیفای رو بگیرم. یه بار دیگه امتحان کن.";
      if (!(err instanceof UserError)) {
        const safe = safeFetchErrorFields(err);
        emitMusicEvent({
          event: "music_request",
          stage: "spotify_preview",
          status: "failure",
          failureReason: safe.failureReason,
          level: "error",
          details: { ...safe },
        });
        console.error("Spotify preview failed:", err instanceof Error ? err.message : "unknown");
        await logOperationalError("music.spotify_preview", err);
      } else {
        emitMusicEvent({
          event: "music_request",
          stage: "spotify_preview",
          status: "failure",
          failureReason: "user_error",
          details: { errorName: err.name },
        });
      }
      await ctx.reply(userMessage, { reply_parameters: { message_id: msg.message_id } }).catch((error: unknown) => {
        const safe = safeFetchErrorFields(error);
        emitMusicEvent({
          event: "music_request",
          stage: "request",
          status: "failure",
          failureReason: safe.failureReason,
          details: { operation: "reply_spotify_preview_error", ...safe },
        });
      });
    } finally {
      await releaseMusicLock(userId);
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
      return await resolveAndDeliverText(ctx, userId, query, msg.message_id);
    }, { route: "music_text" });
  } finally {
    await releaseMusicLock(userId);
  }
  });
}

async function handleMusicMedia(
  ctx: Context,
  file: {
    fileId: string;
    fileSize?: number;
    durationSec?: number;
    filenameHint: string;
    fullTrack?: boolean;
  }
) {
  const msg = ctx.message;
  const userId = ctx.from?.id;
  if (!msg || !userId) return;

  if (!(await ensureMusicEnabled(ctx))) {
    await clearMode(userId);
    return;
  }

  if (file.fileSize !== undefined && file.fileSize > MAX_MUSIC_INPUT_BYTES) {
    if (activeMusicDiagnostics()) {
      emitMusicEvent({
        event: "music_request",
        stage: "validation",
        status: "failure",
        failureReason: "input_file_too_large",
        level: "warn",
        details: { fileSizeBytes: file.fileSize, maxBytes: MAX_MUSIC_INPUT_BYTES },
      });
    }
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

  return withMusicRequestScope("music_media", async () => {
  emitMusicEvent({
    event: "music_request",
    stage: "request",
    status: "success",
    details: {
      phase: "received",
      route: "music_media",
      fileSizeBytes: file.fileSize ?? null,
      mediaDurationSec: file.durationSec ?? null,
      fullTrack: Boolean(file.fullTrack),
      hasFilenameHint: Boolean(file.filenameHint),
    },
  });
  try {
    await runWithSearchStatus(ctx, msg.message_id, async () => {
      const deadlineAt = Date.now() + MUSIC_RESOLVE_DEADLINE_MS;
      const buffer = await downloadTelegramFile(
        ctx.api,
        file.fileId,
        MAX_MUSIC_INPUT_BYTES,
        12_000
      );
      emitMusicEvent({
        event: "music_download",
        stage: "telegram_download",
        status: "success",
        details: { operation: "downloadTelegramFile", bytes: buffer.length },
      });
      const masterOnly = await wantsMasterOnly(userId);
      const resolve = (bypassCache: boolean) =>
        resolveMusicFromMedia(buffer, {
          durationSec: file.durationSec,
          filenameHint: file.filenameHint,
          fullTrack: file.fullTrack,
          bypassCache,
          masterOnly,
          deadlineMs: searchBudget(deadlineAt),
        });
      return await deliverMusicResolution(ctx, await resolve(false), msg.message_id, () => resolve(true), { masterOnly, deadlineAt });
    }, { route: "music_media" });
  } finally {
    await releaseMusicLock(userId);
  }
  });
}

function callbackMessageId(ctx: Context): number | undefined {
  const message = ctx.callbackQuery?.message;
  return message && "message_id" in message ? message.message_id : undefined;
}

function callbackCoverMessage(ctx: Context): CoverMessageRef | undefined {
  const message = ctx.callbackQuery?.message;
  if (!message || !("message_id" in message)) return undefined;
  const photos = "photo" in message ? message.photo : undefined;
  const fileId = photos?.length ? photos[photos.length - 1]?.file_id : undefined;
  const replyMarkup = "reply_markup" in message ? message.reply_markup : undefined;
  return { messageId: message.message_id, coverFileId: fileId, isText: !photos?.length, replyMarkup };
}

function splitTelegramText(text: string, maxLength = 3900): string[] {
  const chunks: string[] = [];
  let remaining = text.trim();
  while (remaining.length > maxLength) {
    let cut = remaining.lastIndexOf("\n", maxLength);
    if (cut < maxLength / 2) cut = maxLength;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

async function handleSpotifyDownloadButton(ctx: Context, trackId: string) {
  const userId = ctx.from?.id;
  if (!userId || !(await ensureMusicEnabled(ctx))) return;
  const replyToId = callbackMessageId(ctx);
  if (!replyToId) {
    await ctx.reply("این پیام دیگه در دسترس نیست.");
    return;
  }
  if (!(await acquireMusicLock(userId))) {
    await ctx.reply("⏳ یک جستجو در حال انجامه.", { reply_parameters: { message_id: replyToId } });
    return;
  }
  const spotifyUrl = `https://open.spotify.com/track/${trackId}`;
  const existingCoverMessage = callbackCoverMessage(ctx);
  try {
    await withMusicRequestScope("spotify_download", async () => {
      emitMusicEvent({
        event: "music_request",
        stage: "request",
        status: "success",
        details: {
          phase: "received",
          route: "spotify_download",
          trackHash: hashMusicIdentifier(trackId),
          hasExistingCoverMessage: Boolean(existingCoverMessage),
        },
      });
      await runWithSearchStatus(ctx, replyToId, async () => {
        return await resolveAndDeliverText(ctx, userId, spotifyUrl, replyToId, existingCoverMessage);
      }, { route: "spotify_download" });
    });
  } finally {
    await releaseMusicLock(userId);
  }
}

async function handleSpotifyLyricsButton(ctx: Context, trackId: string) {
  const userId = ctx.from?.id;
  if (!userId || !(await ensureMusicEnabled(ctx))) return;
  const replyToId = callbackMessageId(ctx);
  if (!replyToId) {
    await ctx.reply("این پیام دیگه در دسترس نیست.");
    return;
  }
  return withMusicRequestScope("spotify_lyrics", async () => {
  const startedAt = Date.now();
  const trackHash = hashMusicIdentifier(trackId);
  emitMusicEvent({
    event: "music_request",
    stage: "request",
    status: "success",
    details: { phase: "received", route: "spotify_lyrics", trackHash },
  });
  const status = await ctx
    .reply(
      "🔎 دارم متن آهنگ رو پیدا می‌کنم…",
      { reply_parameters: { message_id: replyToId } },
      textReplySignal()
    )
    .catch((error: unknown) => {
      const safe = safeFetchErrorFields(error);
      emitMusicEvent({
        event: "music_request",
        stage: "status_message",
        status: "failure",
        failureReason: safe.failureReason,
        details: { operation: "send_status", ...safe },
      });
      return null;
    });

  try {
    const spotifyUrl = `https://open.spotify.com/track/${trackId}`;
    const track = await resolveSpotifyLinkMeta({
      kind: "spotify",
      url: spotifyUrl,
      originalUrl: spotifyUrl,
      trackId,
    });
    const lyrics = track ? await fetchSpotifyTrackLyrics(track) : null;
    const text = lyrics && track
      ? `🎵 ${track.title} — ${track.artist}\n\n${lyrics}`
      : "متن این آهنگ در منبع متن پیدا نشد.";
    const chunks = splitTelegramText(text);
    emitMusicEvent({
      event: "music_metadata",
      stage: "lyrics",
      status: lyrics ? "success" : "empty",
      failureReason: lyrics ? null : track ? "lyrics_not_found" : "track_metadata_unavailable",
      startedAt,
      details: {
        trackHash,
        hasTrack: Boolean(track),
        lyricsChars: lyrics ? lyrics.length : 0,
        chunks: chunks.length,
      },
    });

    if (status && ctx.chat) {
      await ctx.api.editMessageText(ctx.chat.id, status.message_id, chunks[0], undefined, textReplySignal());
      for (const chunk of chunks.slice(1)) {
        await ctx.reply(chunk, { reply_parameters: { message_id: status.message_id } });
      }
    } else {
      await ctx.reply(chunks[0], { reply_parameters: { message_id: replyToId } });
      for (const chunk of chunks.slice(1)) {
        await ctx.reply(chunk, { reply_parameters: { message_id: replyToId } });
      }
    }
  } catch (err) {
    const safe = safeFetchErrorFields(err);
    emitMusicEvent({
      event: "music_metadata",
      stage: "lyrics",
      status: "failure",
      failureReason: "lyrics_lookup_failed",
      startedAt,
      level: "error",
      details: { trackHash, ...safe },
    });
    console.warn("Spotify lyrics lookup failed:", err instanceof Error ? err.message : "unknown");
    const errorText = "😕 نتونستم متن این آهنگ رو دریافت کنم. بعداً دوباره امتحان کن.";
    if (status && ctx.chat) {
      await ctx.api
        .editMessageText(ctx.chat.id, status.message_id, errorText, undefined, textReplySignal())
        .catch((deliveryError: unknown) => {
          const deliverySafe = safeFetchErrorFields(deliveryError);
          emitMusicEvent({
            event: "music_request",
            stage: "request",
            status: "failure",
            failureReason: deliverySafe.failureReason,
            details: { operation: "edit_error_message", ...deliverySafe },
          });
        });
    } else {
      await ctx.reply(errorText, { reply_parameters: { message_id: replyToId } }, textReplySignal()).catch((deliveryError: unknown) => {
        const deliverySafe = safeFetchErrorFields(deliveryError);
        emitMusicEvent({
          event: "music_request",
          stage: "request",
          status: "failure",
          failureReason: deliverySafe.failureReason,
          details: { operation: "reply_error_message", ...deliverySafe },
        });
      });
    }
  }
  });
}

const musicVideoUserLocks = new Set<string>();

async function handleSpotifyMusicVideoButton(ctx: Context, trackId: string) {
  const userId = ctx.from?.id;
  if (!userId || !(await ensureMusicEnabled(ctx))) return;
  const replyToId = callbackMessageId(ctx);
  if (!replyToId) {
    await ctx.reply("این پیام دیگه در دسترس نیست.").catch(() => {});
    return;
  }
  return withMusicRequestScope("spotify_music_video", async () => {
    emitMusicEvent({
      event: "music_request",
      stage: "request",
      status: "success",
      details: {
        phase: "received",
        route: "spotify_music_video",
        trackHash: hashMusicIdentifier(trackId),
      },
    });
    await runSpotifyMusicVideo(ctx, trackId, replyToId);
  });
}

async function handleSpotifyArtistButton(ctx: Context, trackId: string) {
  const userId = ctx.from?.id;
  if (!userId || !(await ensureMusicEnabled(ctx))) return;
  const replyToId = callbackMessageId(ctx);
  if (!replyToId) {
    console.warn("spotify.artist.delivery", {
      trackHash: hashMusicIdentifier(trackId),
      result: "missing-reply-message",
    });
    await ctx.reply("این پیام دیگه در دسترس نیست.").catch(() => {});
    return;
  }

  return withMusicRequestScope("spotify_artist", async () => {
    const startedAt = Date.now();
    const trackHash = hashMusicIdentifier(trackId);
    console.info("spotify.artist.request", { trackHash, stage: "started" });
    const status = await ctx
      .reply(
        "🔎 دارم اطلاعات خواننده رو می‌گیرم…",
        { reply_parameters: { message_id: replyToId } },
        textReplySignal()
      )
      .catch((error) => {
        console.warn("spotify.artist.delivery", {
          trackHash,
          stage: "status-message",
          result: "failed",
          ...telegramErrorFields(error),
        });
        return null;
      });
    if (status) {
      console.info("spotify.artist.delivery", {
        trackHash,
        stage: "status-message",
        result: "sent",
      });
    }

    try {
      const artist = await fetchSpotifyArtistInfoForTrack(trackId);
      if (!artist) {
        console.warn("spotify.artist.request", { trackHash, stage: "complete", result: "no-data" });
        emitMusicEvent({
          event: "spotify.artist.request",
          stage: "artist_info",
          status: "empty",
          failureReason: "artist_info_unavailable",
          startedAt,
          level: "warn",
          details: { trackHash, result: "no-data" },
        });
        const text = "اطلاعات این خواننده فعلاً از هیچ منبعی (Spotify یا کاتالوگ عمومی) در دسترس نیست.";
        if (status && ctx.chat) {
          await ctx.api.editMessageText(ctx.chat.id, status.message_id, text, undefined, textReplySignal());
        } else {
          await ctx.reply(text, { reply_parameters: { message_id: replyToId } }, textReplySignal());
        }
        console.info("spotify.artist.delivery", { trackHash, result: "unavailable-message-sent" });
        return;
      }

      const isFallback = artist.source === "deezer";
      const compactCount = new Intl.NumberFormat("en", {
        notation: "compact",
        maximumFractionDigits: 2,
      });
      const details = [
        `🎤 ${artist.name} ❞`,
        typeof artist.followers === "number"
          ? `🔗 Followers: ${compactCount.format(artist.followers)} ❞`
          : null,
        artist.genres.length ? `🎼 Genres: ${artist.genres.join(", ")} ❞` : null,
        typeof artist.popularity === "number" ? `⭐ Popularity: ${artist.popularity}/100 ❞` : null,
      ].filter((line): line is string => Boolean(line));
      const text = details.join("\n");
      const keyboard = new InlineKeyboard().url(
        isFallback ? "جستجوی خواننده در Spotify" : "باز کردن صفحه در Spotify",
        artist.spotifyUrl
      );
      let deliveredWithPhoto = false;
      if (artist.imageUrl) {
        try {
          await ctx.replyWithPhoto(
            artist.imageUrl,
            {
              caption: text,
              reply_parameters: { message_id: replyToId },
              reply_markup: keyboard,
            },
            textReplySignal()
          );
          deliveredWithPhoto = true;
          if (status && ctx.chat) {
            await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
          }
        } catch (error) {
          console.warn("spotify.artist.delivery", {
            trackHash,
            stage: "profile-photo",
            result: "failed",
            ...telegramErrorFields(error),
          });
        }
      }
      if (!deliveredWithPhoto) {
        if (status && ctx.chat) {
          await ctx.api.editMessageText(ctx.chat.id, status.message_id, text, { reply_markup: keyboard }, textReplySignal());
        } else {
          await ctx.reply(
            text,
            { reply_parameters: { message_id: replyToId }, reply_markup: keyboard },
            textReplySignal()
          );
        }
      }
      console.info("spotify.artist.delivery", {
        trackHash,
        result: "sent",
        detailLines: details.length,
        hadStatusMessage: Boolean(status),
        deliveredWithPhoto,
      });
      emitMusicEvent({
        event: "spotify.artist.request",
        stage: "artist_info",
        status: "success",
        startedAt,
        details: {
          trackHash,
          detailLines: details.length,
          hadStatusMessage: Boolean(status),
          hasFollowers: typeof artist.followers === "number",
          hasGenres: artist.genres.length > 0,
          hasPopularity: typeof artist.popularity === "number",
          deliveredWithPhoto,
        },
      });
    } catch (err) {
      console.warn("spotify.artist.delivery", {
        trackHash,
        result: "failed",
        ...telegramErrorFields(err),
      });
      const safe = safeFetchErrorFields(err);
      emitMusicEvent({
        event: "spotify.artist.request",
        stage: "artist_info",
        status: "failure",
        failureReason: safe.failureReason,
        startedAt,
        level: "error",
        details: { trackHash, ...safe },
      });
      const errorText = "😕 نتونستم اطلاعات خواننده رو دریافت کنم. بعداً دوباره امتحان کن.";
      if (status && ctx.chat) {
        await ctx.api
          .editMessageText(ctx.chat.id, status.message_id, errorText, undefined, textReplySignal())
          .catch((editError: unknown) => {
            const editSafe = safeFetchErrorFields(editError);
            emitMusicEvent({
              event: "spotify.artist.request",
              stage: "artist_delivery",
              status: "failure",
              failureReason: editSafe.failureReason,
              level: "warn",
              details: { trackHash, operation: "edit_error_message", ...editSafe },
            });
          });
      } else {
        await ctx.reply(errorText, { reply_parameters: { message_id: replyToId } }, textReplySignal()).catch((replyError: unknown) => {
          const replySafe = safeFetchErrorFields(replyError);
          emitMusicEvent({
            event: "spotify.artist.request",
            stage: "artist_delivery",
            status: "failure",
            failureReason: replySafe.failureReason,
            level: "warn",
            details: { trackHash, operation: "reply_error_message", ...replySafe },
          });
        });
      }
    }
  });
}

export function registerMusic(
  bot: Bot,
  options?: { beforeEnter?: (ctx: Context) => Promise<void> }
) {
  const enterMusicMode = async (ctx: Context) => {
    const uid = ctx.from?.id;
    if (!uid) return;
    const logHookFailure = (operation: string) => (error: unknown) => {
      emitMusicFailure({
        event: "music_request",
        stage: "mode",
        error,
        failureReason: "music_mode_transition_failed",
        details: { operation },
      });
    };
    if (options?.beforeEnter) {
      await options.beforeEnter(ctx).catch(logHookFailure("before_enter"));
    } else {
      await clearMode(uid).catch(logHookFailure("clear_mode"));
    }
    await setMusicMode(uid);
    if (await sendButtonIntro(ctx, "music", musicMenu())) return;
    await sendMusicGuide(ctx);
  };

  bot.hears(BTN.music, enterMusicMode);

  bot.callbackQuery("menu:music", async (ctx) => {
    await ctx.answerCallbackQuery();
    await enterMusicMode(ctx);
  });

  bot.hears(BTN.musicQuality, async (ctx) => {
    if (!ctx.from) return;
    const mode = await getMusicQualityMode(ctx.from.id);
    await ctx.reply(qualityModeText(mode), { ...HTML, reply_markup: qualityModeKeyboard(mode) });
  });

  bot.callbackQuery(/^music:quality:(strict|best)$/, async (ctx) => {
    const mode: MusicQualityMode = ctx.match[1] === "best" ? "best" : "strict";
    await setMusicQualityMode(ctx.from.id, mode);
    await ctx.answerCallbackQuery({ text: "✅ ذخیره شد" }).catch(() => {});
    const text = `${qualityModeText(mode)}\n\nحالا اسم یا لینک آهنگ رو دوباره بفرست.`;
    const options = { ...HTML, reply_markup: qualityModeKeyboard(mode) };
    await ctx.editMessageText(text, options).catch(() => ctx.reply(text, options));
  });

  bot.callbackQuery("music:cancel", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "✖️ لغو شد" });
    await clearMode(ctx.from.id).catch((error: unknown) => {
      emitMusicFailure({
        event: "music_request",
        stage: "mode",
        error,
        failureReason: "music_mode_transition_failed",
        details: { operation: "clear_mode" },
      });
    });
    await ctx.deleteMessage().catch(async (error: unknown) => {
      const safe = safeFetchErrorFields(error);
      emitMusicEvent({
        event: "music_request",
        stage: "menu",
        status: "failure",
        failureReason: safe.failureReason,
        details: { operation: "delete_menu_message", ...safe },
      });
      await ctx.reply("🏠 برگشتی به منوی اصلی.", {
        reply_markup: mainMenu(await isAdminUser(ctx.from.id)),
      });
    });
  });

  bot.callbackQuery(/^music:spotify:(download|lyrics|artist|musicvideo):([A-Za-z0-9]{22})$/, async (ctx) => {
    const match = /^music:spotify:(download|lyrics|artist|musicvideo):([A-Za-z0-9]{22})$/.exec(ctx.callbackQuery.data);
    if (!match) { await ctx.answerCallbackQuery().catch(() => {}); return; }
    const [, action, trackId] = match;
    // اطلاعات خواننده فعلاً ادمین‌محور است؛ دکمهٔ قدیمیِ باقی‌مانده هم
    // برای کاربر عادی اجرا نمی‌شود. (موزیک ویدیو برای همه باز است.)
    if (action === "artist") {
      const requesterId = ctx.from?.id;
      if (!requesterId || !(await isAdminUser(requesterId))) {
        await ctx.answerCallbackQuery({ text: "این قابلیت فعلاً فقط برای مدیران فعال است." }).catch(() => {});
        return;
      }
    }
    if (action === "musicvideo") {
      const lockKey = `${ctx.chat?.id}:${ctx.from.id}:${trackId}`;
      if (musicVideoUserLocks.has(lockKey)) {
        await ctx.answerCallbackQuery({ text: "درخواست موزیک ویدیو در حال انجام است." }).catch(() => {});
        return;
      }
      musicVideoUserLocks.add(lockKey);
      try {
        await ctx.answerCallbackQuery().catch(() => {});
        await handleSpotifyMusicVideoButton(ctx, trackId);
      } finally {
        musicVideoUserLocks.delete(lockKey);
      }
      return;
    }
    await ctx.answerCallbackQuery().catch(() => {});
    if (action === "download") await handleSpotifyDownloadButton(ctx, trackId);
    else if (action === "lyrics") await handleSpotifyLyricsButton(ctx, trackId);
    else await handleSpotifyArtistButton(ctx, trackId);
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
      fullTrack: true,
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
