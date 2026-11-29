import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import ffmpegPath from "ffmpeg-static";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import { isFeatureEnabled } from "../adminControls";
import { isAdminUser } from "../admins";
import { UserError } from "../errors";
import { BTN, mainMenu } from "../menu";
import { clearMode, getMode, setMusicMode } from "../mode";
import { logOperationalError } from "../operationalErrors";
import { getRedis } from "../rateLimit";
import { downloadTelegramFile } from "../telegramFile";
import {
  invalidateMusicCache,
  recordMusicCacheHit,
  saveMusicCache,
} from "./cache";
import {
  resolveMusicFromMedia,
  resolveMusicFromText,
  type MusicResolution,
} from "./pipeline";
import {
  fetchSecondaryYoutubeMp3,
  resolveMultiProviderAudio,
} from "./providers";
import {
  isSafeHttpUrl,
  MAX_MUSIC_INPUT_BYTES,
  MAX_TELEGRAM_AUDIO_URL_BYTES,
  type MusicAudioExtension,
  type SourcedMp3,
} from "./types";
import { searchYoutubeTrack } from "./youtube";

const HTML = { parse_mode: "HTML" as const };
const STREAM_FALLBACK_TIMEOUT_MS = 25_000;
const LOCK_TTL_SEC = 45;
const MAX_HLS_SEGMENTS = 240;
const MAX_COVER_BYTES = 200 * 1024;
const COVER_FETCH_TIMEOUT_MS = 3_500;
const WEBM_TRANSCODE_TIMEOUT_MS = 20_000;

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
    "🎵 <b>موتور هوشمند موزیک و شزم</b>",
    "",
    "هر کدوم از این ورودی‌ها رو بفرست تا فایل صوتی اصلی رو با کیفیت بالا برات پیدا و ارسال کنم:",
    "▫️ <b>نام آهنگ یا خواننده</b> (فارسی، خارجی، بی‌کلام)",
    "▫️ <b>بخشی از متن شعر (Lyrics)</b> که یادته",
    "▫️ <b>لینک آهنگ</b> (YouTube، YouTube Music، Spotify یا SoundCloud)",
    "▫️ <b>ویس (Voice)</b> ضبط شده از محیط یا صدای خودت",
    "▫️ <b>ویدیو</b> (مثلاً کلیپ اینستاگرام، حداکثر ۲۰ مگابایت)",
    "",
    "<i>برای خروج از این بخش «🏠 منوی اصلی» را بزن.</i>",
  ].join("\n");
}

function musicGuideKeyboard() {
  return new InlineKeyboard()
    .text("❌ انصراف", "music:cancel")
    .text("🏠 منوی اصلی", "menu:home");
}

export async function sendMusicGuide(ctx: Context) {
  await ctx.reply(musicGuideText(), {
    ...HTML,
    reply_markup: musicGuideKeyboard(),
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

function buildAudioCaption(artist: string, title: string, quality?: string) {
  const displayArtist = artist && artist !== "Unknown Artist" ? `${escapeHtml(artist)} — ` : "";
  const badge = quality ? `\n🎧 کیفیت: <code>${escapeHtml(quality)}</code>` : "";
  return `🎵 <b>${displayArtist}${escapeHtml(title)}</b>${badge}`;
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
        throw new UserError("📦 حجم فایل صوتی بیشتر از سقف ۵۰ مگابایت تلگرام است.");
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

export async function fetchCoverBuffer(coverUrl?: string): Promise<Buffer | undefined> {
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
    if (declared > MAX_COVER_BYTES) {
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
        if (total > MAX_COVER_BYTES) {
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

function resolveHandlerFfmpegBinary(): string | null {
  if (_transcodeFfmpegOverride) return "__test_ffmpeg__";
  if (ffmpegPath && existsSync(ffmpegPath)) return ffmpegPath;
  return null;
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

async function streamUrlToTelegramAudio(
  ctx: Context,
  candidate: SourcedMp3,
  meta: {
    title: string;
    artist: string;
    durationSec?: number;
    caption: string;
    replyToId: number;
    coverBuffer?: Buffer;
  }
) {
  const mp3Url = candidate.mp3Url;
  if (!isSafeHttpUrl(mp3Url)) {
    throw new Error("Unsafe MP3 URL");
  }

  const thumbInput = meta.coverBuffer ? new InputFile(meta.coverBuffer, "cover.jpg") : undefined;

  const sendBufferedAudio = async (buf: Buffer, ext: MusicAudioExtension) => {
    let finalBuf = buf;
    let finalExt = ext;
    if (ext === "webm") {
      const m4a = await transcodeWebmToM4a(buf);
      if (m4a) {
        finalBuf = m4a;
        finalExt = "m4a";
      }
    }
    const file = new InputFile(finalBuf, safeAudioFilename(meta.artist, meta.title, finalExt));
    return await ctx.replyWithAudio(file, {
      title: meta.title.slice(0, 64),
      performer: meta.artist !== "Unknown Artist" ? meta.artist.slice(0, 64) : undefined,
      duration: meta.durationSec,
      caption: meta.caption,
      parse_mode: "HTML",
      thumbnail: thumbInput,
      reply_parameters: { message_id: meta.replyToId },
    });
  };

  if (isHlsPlaylistUrl(mp3Url)) {
    const hlsBuffer = await assembleHlsMp3Buffer(mp3Url, candidate.requestHeaders);
    const hlsExt = detectAudioContainerExt(hlsBuffer, "audio/mpeg", candidate.fileExtension);
    return await sendBufferedAudio(hlsBuffer, hlsExt);
  }

  const headers: Record<string, string> = {
    "User-Agent": DEFAULT_AUDIO_FETCH_UA,
    ...(candidate.requestHeaders ?? {}),
  };

  const response = await fetch(mp3Url, {
    redirect: "follow",
    signal: AbortSignal.timeout(STREAM_FALLBACK_TIMEOUT_MS),
    headers,
  });
  if (!response.ok || !response.body) {
    throw new Error(`Stream fetch failed (${response.status})`);
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (
    contentType.includes("application/vnd.apple.mpegurl") ||
    contentType.includes("application/x-mpegurl")
  ) {
    const finalPlaylistUrl = response.url && isSafeHttpUrl(response.url) ? response.url : mp3Url;
    await response.body.cancel().catch(() => {});
    const hlsBuffer = await assembleHlsMp3Buffer(finalPlaylistUrl, candidate.requestHeaders);
    const hlsExt = detectAudioContainerExt(hlsBuffer, "audio/mpeg", candidate.fileExtension);
    return await sendBufferedAudio(hlsBuffer, hlsExt);
  }
  if (contentType.includes("text/html") || contentType.includes("application/json")) {
    throw new Error(`Upstream returned non-audio (${contentType})`);
  }

  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > MAX_TELEGRAM_AUDIO_URL_BYTES) {
    throw new UserError("📦 حجم فایل صوتی بیشتر از سقف ۵۰ مگابایت تلگرام است.");
  }

  const webStream = response.body as unknown as WebReadableStream<Uint8Array>;
  const reader = webStream.getReader();
  const firstRead = await reader.read();

  if (firstRead.done || !firstRead.value || isBogusUpstreamPayload(firstRead.value, contentType)) {
    await reader.cancel().catch(() => {});
    throw new Error("Upstream returned empty or HTML/error payload instead of audio");
  }

  const firstChunk = firstRead.value;
  const detectedExt = detectAudioContainerExt(firstChunk, contentType, candidate.fileExtension);

  // If container is .webm, buffer & transcode to .m4a (if ffmpeg-static exists) for native Telegram playback
  if (detectedExt === "webm") {
    const webmChunks: Buffer[] = [Buffer.from(firstChunk)];
    let totalBytes = firstChunk.byteLength;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_TELEGRAM_AUDIO_URL_BYTES) {
            await reader.cancel().catch(() => {});
            throw new UserError("📦 حجم فایل صوتی بیشتر از سقف ۵۰ مگابایت تلگرام است.");
          }
          webmChunks.push(Buffer.from(value));
        }
      }
    } finally {
      reader.releaseLock();
    }
    return await sendBufferedAudio(Buffer.concat(webmChunks, totalBytes), "webm");
  }

  async function* audioChunkGenerator() {
    let transferred = firstChunk.byteLength;
    yield Buffer.from(firstChunk);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          transferred += value.byteLength;
          if (transferred > MAX_TELEGRAM_AUDIO_URL_BYTES) {
            throw new UserError("📦 حجم فایل صوتی بیشتر از سقف ۵۰ مگابایت تلگرام است.");
          }
          yield Buffer.from(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  const streamFile = new InputFile(
    Readable.from(audioChunkGenerator()),
    safeAudioFilename(meta.artist, meta.title, detectedExt)
  );

  return await ctx.replyWithAudio(streamFile, {
    title: meta.title.slice(0, 64),
    performer: meta.artist !== "Unknown Artist" ? meta.artist.slice(0, 64) : undefined,
    duration: meta.durationSec,
    caption: meta.caption,
    parse_mode: "HTML",
    thumbnail: thumbInput,
    reply_parameters: { message_id: meta.replyToId },
  });
}

async function sendSingleAudioCandidate(
  ctx: Context,
  candidate: SourcedMp3,
  meta: {
    title: string;
    artist: string;
    durationSec?: number;
    coverUrl?: string;
    coverBuffer?: Buffer;
    replyToId: number;
  }
) {
  const caption = buildAudioCaption(meta.artist, meta.title, candidate.qualityLabel);
  const coverBuffer =
    meta.coverBuffer ?? (await fetchCoverBuffer(meta.coverUrl ?? candidate.coverUrl));
  const directAllowed = !candidate.preferStreamUpload && !isHlsPlaylistUrl(candidate.mp3Url);

  if (directAllowed) {
    try {
      return await ctx.replyWithAudio(candidate.mp3Url, {
        title: meta.title.slice(0, 64),
        performer: meta.artist !== "Unknown Artist" ? meta.artist.slice(0, 64) : undefined,
        duration: meta.durationSec,
        caption,
        parse_mode: "HTML",
        thumbnail: coverBuffer ? new InputFile(coverBuffer, "cover.jpg") : undefined,
        reply_parameters: { message_id: meta.replyToId },
      });
    } catch (err) {
      if (
        !(err instanceof GrammyError) ||
        err.error_code === 401 ||
        err.error_code === 403 ||
        err.error_code === 429
      ) {
        throw err;
      }
      // Fall through to server-side stream upload (handles Referer/IP-bound CDNs & >20MB direct URL limit)
    }
  }

  return await streamUrlToTelegramAudio(ctx, candidate, {
    ...meta,
    coverBuffer,
    caption,
  });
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
    errorText: `⚠️ آهنگ «<b>${label}</b>» شناسایی شد، اما در حال حاضر لینک مستقیم MP3 از منبع دریافت نشد.`,
    youtubeUrl: track.youtubeUrl,
  };
}

async function deliverMusicResolution(
  ctx: Context,
  resolution: MusicResolution,
  replyToId: number,
  retryFresh?: () => Promise<MusicResolution>
): Promise<{ ok: boolean; errorText?: string; youtubeUrl?: string }> {
  if (resolution.kind === "not-found") {
    if (resolution.reason === "shazam_no_match") {
      return {
        ok: false,
        errorText:
          "🎧 متأسفانه نتوانستم آهنگ را از روی این صدا تشخیص دهم. لطفاً بخش واضح‌تری از آهنگ (حداقل ۵ تا ۱۰ ثانیه) بفرست یا نام/بخشی از متن شعر را بنویس.",
      };
    }
    if (resolution.reason === "mp3_not_found" && resolution.track) {
      return formatMp3NotFoundOutcome(resolution.track);
    }
    return {
      ok: false,
      errorText:
        "🔎 آهنگی با این مشخصات پیدا نشد. لطفاً نام آهنگ، نام خواننده یا بخش دقیق‌تری از متن شعر را بفرست.",
    };
  }

  if (resolution.kind === "cache-hit") {
    const { entry } = resolution;
    const caption = buildAudioCaption(entry.artist, entry.title);
    try {
      await ctx.replyWithAudio(entry.telegramFileId, {
        title: entry.title.slice(0, 64),
        performer: entry.artist !== "Unknown Artist" ? entry.artist.slice(0, 64) : undefined,
        duration: entry.durationSec ?? undefined,
        caption,
        parse_mode: "HTML",
        reply_parameters: { message_id: replyToId },
      });
      await recordMusicCacheHit(entry.cacheKey);
      return { ok: true };
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 400 && retryFresh) {
        console.warn("stale cached file_id invalidated:", entry.cacheKey);
        await invalidateMusicCache(entry.cacheKey, entry.youtubeId, resolution.rawQuery);
        const fresh = await retryFresh();
        return await deliverMusicResolution(ctx, fresh, replyToId);
      }
      throw err;
    }
  }

  // resolution.kind === "sourced"
  const { mp3, fallbacks, rawQuery } = resolution;
  let track = resolution.track;
  const candidateQueue: SourcedMp3[] = [mp3, ...(fallbacks ?? [])];
  let lazyFallbacksLoaded = Boolean(fallbacks && fallbacks.length > 0);
  let secondaryYoutubeLoaded = false;

  const initialCoverUrl = track.coverUrl ?? mp3.coverUrl;
  let sharedCoverBuffer = initialCoverUrl
    ? await fetchCoverBuffer(initialCoverUrl)
    : undefined;

  let sent = null;
  let deliveredSource: SourcedMp3 = mp3;
  let idx = 0;

  while (idx < candidateQueue.length) {
    const current = candidateQueue[idx++];
    try {
      if (!sharedCoverBuffer && current.coverUrl && current.coverUrl !== initialCoverUrl) {
        sharedCoverBuffer = await fetchCoverBuffer(current.coverUrl);
      }
      sent = await sendSingleAudioCandidate(ctx, current, {
        title: track.title,
        artist: track.artist,
        durationSec: track.durationSec ?? current.durationSec,
        coverUrl: track.coverUrl ?? current.coverUrl,
        coverBuffer: sharedCoverBuffer,
        replyToId,
      });
      deliveredSource = current;
      break;
    } catch (err) {
      if (err instanceof UserError) throw err;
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
            `${track.artist !== "Unknown Artist" ? track.artist : ""} ${track.title}`.trim()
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
    return formatMp3NotFoundOutcome(track);
  }

  const telegramFileId = sent.audio?.file_id;
  if (telegramFileId) {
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
        durationSec: sent.audio?.duration ?? track.durationSec ?? deliveredSource.durationSec ?? null,
        coverUrl: track.coverUrl ?? deliveredSource.coverUrl ?? null,
      },
      rawQuery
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
    .reply("در حال جستجو... 🎧", {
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
      ? new InlineKeyboard().url("🎬 مشاهده در یوتیوب", outcome.youtubeUrl)
      : undefined;
    const text = outcome.errorText ?? "🔎 نتیجه‌ای پیدا نشد.";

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
        : "⚠️ خطایی در پردازش موزیک رخ داد. لطفاً کمی بعد دوباره امتحان کن.";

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
  await ctx.reply("⏸ قابلیت موزیک و شزم موقتاً غیرفعال است.");
  return false;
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
  if (query.length < 2 || query.length > 600) {
    await ctx.reply("🎵 لطفاً نام آهنگ، لینک، نام خواننده یا بخش کوتاه‌تری از متن شعر (۲ تا ۶۰۰ نویسه) بفرست.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  if (!(await acquireMusicLock(userId))) {
    await ctx.reply("⏳ درخواست قبلی‌ات هنوز در حال جستجو است. چند لحظه صبر کن.", {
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
    await ctx.reply("📦 حجم فایل ویدیو یا صدا نباید بیشتر از ۲۰ مگابایت باشد.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  if (!(await acquireMusicLock(userId))) {
    await ctx.reply("⏳ درخواست قبلی‌ات هنوز در حال جستجو است. چند لحظه صبر کن.", {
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
    await sendMusicGuide(ctx);
  };

  bot.hears(BTN.music, enterMusicMode);

  bot.callbackQuery("menu:music", async (ctx) => {
    await ctx.answerCallbackQuery();
    await enterMusicMode(ctx);
  });

  bot.callbackQuery("music:cancel", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "لغو شد" });
    await clearMode(ctx.from.id).catch(() => {});
    await ctx.deleteMessage().catch(async () => {
      await ctx.reply("🏠 بازگشت به منوی اصلی.", {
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
