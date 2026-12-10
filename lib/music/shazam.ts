import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { ffmpegBinary as getFfmpegBinary } from "../ffmpeg";
import { Shazam, s16LEToSamplesArray, type ShazamRoot } from "node-shazam";
import {
  buildTrackCacheKey,
  cleanMediaTitle,
  isLikelyPersianTrack,
  isPersianText,
  isSafeHttpUrl,
  normalizeMusicText,
  normalizeReleaseDate,
  toLargeCoverUrl,
  toSmallCoverUrl,
  type IdentifiedTrack,
} from "./types";

const SHAZAM_FFMPEG_TIMEOUT_MS = 18_000;
const SHAZAM_API_TIMEOUT_MS = 12_000;

export interface ShazamClientLike {
  recognise(path: string, language?: string, minimal?: boolean): Promise<ShazamRoot | null>;
  recognizeSong?(samples: number[], language?: string): Promise<ShazamRoot | null>;
}

type ShazamFactory = () => ShazamClientLike;
type FfmpegRunnerLike = (args: string[]) => Promise<void>;

let _shazamFactory: ShazamFactory | null = null;
let _ffmpegRunnerOverride: FfmpegRunnerLike | null = null;

/** فقط برای تست‌های خودکار */
export function setShazamFactoryForTests(factory: ShazamFactory | null) {
  _shazamFactory = factory;
}

/** فقط برای تست‌های خودکار */
export function setShazamFfmpegForTests(runner: FfmpegRunnerLike | null) {
  _ffmpegRunnerOverride = runner;
}

function resolveFfmpegBinary(): string | null {
  if (_ffmpegRunnerOverride) return "__test_ffmpeg__";
  try {
    const binary = getFfmpegBinary();
    return existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

function runFfmpeg(binary: string, args: string[]): Promise<void> {
  if (_ffmpegRunnerOverride) {
    return _ffmpegRunnerOverride(args);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("ffmpeg audio extract timed out"));
    }, SHAZAM_FFMPEG_TIMEOUT_MS);

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString("utf8").slice(0, 2000 - stderr.length);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg extract failed (${code}): ${stderr.slice(-500)}`));
    });
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function extractYoutubeUrlFromShazam(root: ShazamRoot): string | undefined {
  const sections = root.track?.sections;
  if (!Array.isArray(sections)) return undefined;
  for (const section of sections) {
    if (section.youtubeurl && isSafeHttpUrl(section.youtubeurl)) {
      return section.youtubeurl;
    }
  }
  return undefined;
}

function extractShazamReleaseDate(root: ShazamRoot | null | undefined): string | undefined {
  const sections = root?.track?.sections;
  if (!Array.isArray(sections)) return undefined;
  for (const section of sections) {
    const metadata = section?.metadata;
    if (!Array.isArray(metadata)) continue;
    for (const entry of metadata) {
      const label = String(entry?.title ?? "").trim().toLowerCase();
      if (label === "released" || label === "release date" || label === "released on") {
        const parsed = normalizeReleaseDate(entry?.text);
        if (parsed) return parsed;
      }
    }
  }
  return undefined;
}

export function mapShazamResult(root: ShazamRoot | null | undefined): IdentifiedTrack | null {
  const track = root?.track;
  if (!track || !track.title || !track.subtitle) return null;

  const title = cleanMediaTitle(track.title) || normalizeMusicText(track.title);
  const artist = cleanMediaTitle(track.subtitle) || normalizeMusicText(track.subtitle);
  if (!title || !artist) return null;

  const rawCover = track.images?.coverarthq || track.images?.coverart;
  const coverUrl = isSafeHttpUrl(rawCover) ? toLargeCoverUrl(rawCover) ?? rawCover : undefined;
  const coverThumbUrl = toSmallCoverUrl(rawCover);
  const youtubeUrl = extractYoutubeUrlFromShazam(root);

  return {
    title,
    artist,
    cacheKey: buildTrackCacheKey(artist, title),
    isPersian:
      isPersianText(title) || isPersianText(artist) || isLikelyPersianTrack(artist, title),
    youtubeUrl,
    coverUrl,
    coverThumbUrl,
    releaseDate: extractShazamReleaseDate(root),
    identifiedBy: "shazam",
  };
}

async function recognizeWav(
  shazam: ShazamClientLike,
  wavPath: string
): Promise<ShazamRoot | null> {
  try {
    const res = await withTimeout(
      shazam.recognise(wavPath, "en-US", false),
      SHAZAM_API_TIMEOUT_MS,
      "shazam.recognise"
    );
    if (res?.track?.title) return res;
  } catch (err) {
    console.warn("shazam.recognise warning:", err instanceof Error ? err.message : "unknown");
  }

  // Fallback to pure-JS FFT signature generator using PCM bytes after 44-byte WAV header
  if (typeof shazam.recognizeSong === "function") {
    try {
      const wavBuf = await readFile(wavPath);
      if (wavBuf.length > 44) {
        const samples = s16LEToSamplesArray(wavBuf.subarray(44));
        const res = await withTimeout(
          shazam.recognizeSong(samples, "en-US"),
          SHAZAM_API_TIMEOUT_MS,
          "shazam.recognizeSong"
        );
        if (res?.track?.title) return res;
      }
    } catch (err) {
      console.warn("shazam.recognizeSong warning:", err instanceof Error ? err.message : "unknown");
    }
  }

  return null;
}

/**
 * فال‌بک متادیتا (N-12): اگر Shazam در هر سه پنجره بی‌نتیجه بود ولی نام فایل
 * (مثلاً «Artist - Title.mp3» که کاربر/تلگرام داده) الگوی خواننده - عنوان داشت،
 * همان را به‌عنوان ترک برگردان تا پایپ‌لاین جستجوی متنی ادامه دهد.
 * فقط وقتی الگوی خط‌تیرهٔ صریح باشد؛ نام‌های عمومی مثل voice.ogg نادیده گرفته می‌شوند.
 */
function trackFromFilenameHint(filenameHint?: string): IdentifiedTrack | null {
  if (!filenameHint) return null;
  let base = basename(filenameHint);
  base = base.replace(/\.[a-z0-9]{1,8}$/i, "").replace(/[_]+/g, " ").trim();
  if (!base) return null;
  const cleaned = cleanMediaTitle(base);
  const dashMatch = /^(.{2,60}?)\s+[-–—]\s+(.{2,100})$/.exec(cleaned);
  if (!dashMatch) return null;
  const artist = cleanMediaTitle(dashMatch[1]);
  const title = cleanMediaTitle(dashMatch[2]);
  if (!artist || !title) return null;
  return {
    title,
    artist,
    cacheKey: buildTrackCacheKey(artist, title),
    isPersian:
      isPersianText(title) || isPersianText(artist) || isLikelyPersianTrack(artist, title),
    identifiedBy: "query",
  };
}

export async function identifyWithShazam(
  mediaBuffer: Buffer,
  options?: { durationSec?: number; filenameHint?: string }
): Promise<IdentifiedTrack | null> {
  if (!mediaBuffer.length) return null;

  const shazam: ShazamClientLike = _shazamFactory
    ? _shazamFactory()
    : (new Shazam() as unknown as ShazamClientLike);

  let tempDir: string | null = null;
  try {
    tempDir = await mkdtemp(join(tmpdir(), "music-shazam-"));
    const rawExt = options?.filenameHint ? extname(basename(options.filenameHint)) : "";
    const safeExt = /^\.[a-z0-9]{1,8}$/i.test(rawExt) ? rawExt.toLowerCase() : ".bin";
    const inputPath = join(tempDir, `input${safeExt}`);
    await writeFile(inputPath, mediaBuffer, { flag: "wx" });

    const ffmpegBin = resolveFfmpegBinary();
    if (!ffmpegBin) {
      // Fallback when ffmpeg binary is unavailable: pass raw file directly to shazamio-core
      const rawRes = await withTimeout(
        shazam.recognise(inputPath, "en-US", false),
        SHAZAM_API_TIMEOUT_MS,
        "shazam.recognise(raw)"
      ).catch(() => null);
      return mapShazamResult(rawRes) ?? trackFromFilenameHint(options?.filenameHint);
    }

    // Window 1: first 12 seconds -> 16kHz mono 16-bit WAV (~384 KB)
    const wav1 = join(tempDir, "clip1.wav");
    await runFfmpeg(ffmpegBin, [
      "-i", inputPath,
      "-vn",
      "-ss", "0",
      "-t", "12",
      "-ac", "1",
      "-ar", "16000",
      "-c:a", "pcm_s16le",
      "-f", "wav",
      wav1,
    ]);

    const firstHit = await recognizeWav(shazam, wav1);
    const mappedFirst = mapShazamResult(firstHit);
    if (mappedFirst) return mappedFirst;

    // Window 2: if media is longer than 16s, try middle 12s snippet (in case intro was silent/speech)
    const dur = options?.durationSec ?? 0;
    let startSec2 = 0;
    if (dur >= 16) {
      startSec2 = Math.min(Math.floor(dur / 3), 20);
      const wav2 = join(tempDir, "clip2.wav");
      await runFfmpeg(ffmpegBin, [
        "-ss", String(startSec2),
        "-i", inputPath,
        "-vn",
        "-t", "12",
        "-ac", "1",
        "-ar", "16000",
        "-c:a", "pcm_s16le",
        "-f", "wav",
        wav2,
      ]).catch(() => undefined);

      if (existsSync(wav2)) {
        const secondHit = await recognizeWav(shazam, wav2);
        const mappedSecond = mapShazamResult(secondHit);
        if (mappedSecond) return mappedSecond;
      }
    }

    // Window 3: for longer clips (>= 36s), try 65% mark (capped at 45s) if first two windows missed
    if (dur >= 36) {
      const startSec3 = Math.min(Math.floor(dur * 0.65), 45);
      if (startSec3 > startSec2) {
        const wav3 = join(tempDir, "clip3.wav");
        await runFfmpeg(ffmpegBin, [
          "-ss", String(startSec3),
          "-i", inputPath,
          "-vn",
          "-t", "12",
          "-ac", "1",
          "-ar", "16000",
          "-c:a", "pcm_s16le",
          "-f", "wav",
          wav3,
        ]).catch(() => undefined);

        if (existsSync(wav3)) {
          const thirdHit = await recognizeWav(shazam, wav3);
          const mappedThird = mapShazamResult(thirdHit);
          if (mappedThird) return mappedThird;
        }
      }
    }

    // هر سه پنجره بی‌نتیجه: فال‌بک به الگوی «Artist - Title» در نام فایل
    return trackFromFilenameHint(options?.filenameHint);
  } catch (err) {
    console.error("shazam identification error:", err instanceof Error ? err.message : "unknown");
    return trackFromFilenameHint(options?.filenameHint);
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
