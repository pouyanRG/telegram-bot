import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { ffmpegBinary } from "../ffmpeg";
import { Shazam, s16LEToSamplesArray, type ShazamRoot } from "node-shazam";
import {
  buildTrackCacheKey,
  cleanMediaTitle,
  isLikelyPersianTrack,
  isPersianText,
  isSafeHttpUrl,
  normalizeIsrc,
  normalizeMusicText,
  normalizeReleaseDate,
  toLargeCoverUrl,
  toSmallCoverUrl,
  type IdentifiedTrack,
} from "./types";
import type { HeardClip } from "./songMatch";
import { emitMusicEvent, emitMusicFailure } from "./musicDiagnostics";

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
  try { return ffmpegBinary(); } catch { return null; }
}

function runFfmpeg(binary: string, args: string[], timeoutMs = SHAZAM_FFMPEG_TIMEOUT_MS): Promise<void> {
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
    }, timeoutMs);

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
  if (!track || !track.title) return null;

  emitMusicEvent({
    event: "music_metadata",
    stage: "shazam_identify",
    status: "success",
    details: {
      operation: "shazam_raw_metadata",
      title: track.title,
      subtitle: track.subtitle,
      artist: track.subtitle,
      isrc: (track as typeof track & { isrc?: string }).isrc ?? null,
    },
  });
  const title = cleanMediaTitle(track.title) || normalizeMusicText(track.title);
  const artist = track.subtitle
    ? cleanMediaTitle(track.subtitle) || normalizeMusicText(track.subtitle)
    : "Unknown Artist";
  if (!title) return null;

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
    isrc: normalizeIsrc((track as typeof track & { isrc?: string }).isrc),
    identifiedBy: "shazam",
    confidence: "high",
  };
}

async function recognizeWav(
  shazam: ShazamClientLike,
  wavPath: string
): Promise<ShazamRoot | null> {
  const startedAt = Date.now();
  let primaryFailureReason: string | null = null;
  try {
    const res = await withTimeout(
      shazam.recognise(wavPath, "en-US", false),
      SHAZAM_API_TIMEOUT_MS,
      "shazam.recognise"
    );
    if (res?.track?.title) {
      emitMusicEvent({
        event: "music_metadata",
        stage: "shazam_identify",
        status: "success",
        startedAt,
        details: { operation: "shazam.recognise", matched: true },
      });
      return res;
    }
    primaryFailureReason = "shazam_no_match";
  } catch (err) {
    console.warn("shazam.recognise warning:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_metadata",
      stage: "shazam_identify",
      error: err,
      failureReason: "shazam_recognise_failed",
      startedAt,
      details: { operation: "shazam.recognise" },
    });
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
        if (res?.track?.title) {
          emitMusicEvent({
            event: "music_metadata",
            stage: "shazam_identify",
            status: "success",
            startedAt,
            details: {
              operation: "shazam.recognizeSong",
              matched: true,
              fallback: true,
              primaryFailureReason,
            },
          });
          return res;
        }
        emitMusicEvent({
          event: "music_metadata",
          stage: "shazam_identify",
          status: "empty",
          failureReason: "shazam_no_match",
          startedAt,
          details: { operation: "shazam.recognizeSong", fallback: true, wavBytes: wavBuf.length },
        });
      }
    } catch (err) {
      console.warn("shazam.recognizeSong warning:", err instanceof Error ? err.message : "unknown");
      emitMusicFailure({
        event: "music_metadata",
        stage: "shazam_identify",
        error: err,
        failureReason: "shazam_recognize_song_failed",
        startedAt,
        details: { operation: "shazam.recognizeSong", fallback: true },
      });
    }
  }

  return null;
}

/**
 * Parse an explicit `Artist - Title` filename as an untrusted hint. This is not
 * called by acoustic Shazam; the pipeline must validate it against a catalog.
 * Generic filenames such as `voice.ogg` are ignored.
 */
export function identifyFromFilenameHint(filenameHint?: string): IdentifiedTrack | null {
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
    identifiedBy: "filename_hint",
    confidence: "low",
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
      emitMusicEvent({
        event: "music_metadata",
        stage: "shazam_identify",
        status: "skipped",
        failureReason: "ffmpeg_unavailable",
        details: { operation: "resolveFfmpegBinary", fallback: "raw_file" },
      });
      const rawRes = await withTimeout(
        shazam.recognise(inputPath, "en-US", false),
        SHAZAM_API_TIMEOUT_MS,
        "shazam.recognise(raw)"
      ).catch((error: unknown) => {
        emitMusicFailure({
          event: "music_metadata",
          stage: "shazam_identify",
          error,
          failureReason: "shazam_recognise_raw_failed",
          details: { operation: "shazam.recognise", rawFile: true },
        });
        return null;
      });
      return mapShazamResult(rawRes);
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
      ]).catch((error: unknown) => {
        emitMusicFailure({
          event: "music_metadata",
          stage: "shazam_identify",
          error,
          failureReason: "shazam_ffmpeg_window_failed",
          details: { operation: "runFfmpeg", window: 2, startSec: startSec2 },
        });
        return undefined;
      });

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
        ]).catch((error: unknown) => {
          emitMusicFailure({
            event: "music_metadata",
            stage: "shazam_identify",
            error,
            failureReason: "shazam_ffmpeg_window_failed",
            details: { operation: "runFfmpeg", window: 3, startSec: startSec3 },
          });
          return undefined;
        });

        if (existsSync(wav3)) {
          const thirdHit = await recognizeWav(shazam, wav3);
          const mappedThird = mapShazamResult(thirdHit);
          if (mappedThird) return mappedThird;
        }
      }
    }

    // Acoustic recognition missed all windows. Filename parsing is a separate,
    // explicitly low-confidence step owned by the caller.
    return null;
  } catch (err) {
    console.error("shazam identification error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_metadata",
      stage: "shazam_identify",
      error: err,
      failureReason: "shazam_identification_failed",
      level: "error",
      details: { operation: "identifyWithShazam", mediaBytes: mediaBuffer.length },
    });
    return null;
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch((error: unknown) => {
        emitMusicFailure({
          event: "music_metadata",
          stage: "shazam_identify",
          error,
          failureReason: "shazam_temp_cleanup_failed",
          details: { operation: "rm_temp_dir" },
        });
      });
    }
  }
}

/** مقدمه و پایان معمولاً ناشناختنی‌اند. اولی تکه‌ای است که شزم بیشتر از بقیه می‌شناسد */
const LISTEN_AT = [0.7, 0.45, 0.25];
/** اگر تکهٔ اول تا این مدت جواب نداد، منتظرش نمی‌مانیم و بقیه را هم می‌فرستیم */
const LISTEN_FIRST_WAIT_MS = 1_500;
/** بالای سقف، شزم خطای ۴۲۹ می‌دهد و چند صد میلی‌ثانیه بعد معمولاً دوباره جواب می‌دهد */
const LISTEN_RETRY_MS = 700;
/** بلندترین تکه‌ای که با یک درخواست به شزم فرستاده می‌شود */
const LISTEN_CLIP_SEC = 12;
/** کوتاه‌تر از این، سه تکهٔ جدا ندارد */
const LISTEN_MIN_SONG_SEC = 45;

/**
 * یک تکه از فایلِ دانلودشده را به شزم می‌دهد و فقط اگر `enough` راضی نشد دو تکهٔ دیگر را هم؛ شزم درخواست‌های
 * پشت‌سرهمِ یک IP را با خطای ۴۲۹ رد می‌کند.
 * هیچ‌وقت خطا نمی‌دهد: جواب ندادن شزم یعنی «نمی‌دانیم».
 */
export async function listenToAudio(
  audio: Buffer,
  options: { durationSec?: number; timeoutMs: number; enough?: (heard: HeardClip[]) => boolean }
): Promise<HeardClip[]> {
  const { durationSec = 0, timeoutMs, enough } = options;
  const binary = resolveFfmpegBinary();
  if (!binary || durationSec < LISTEN_MIN_SONG_SEC) return [];
  const heard: HeardClip[] = [];
  const startedAt = Date.now();
  const fail = (error: unknown, operation: string) => emitMusicFailure({
    event: "music_metadata", stage: "song_check", error, failureReason: "shazam_check_failed", startedAt, details: { operation },
  });
  let tempDir: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let firstTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const dir = tempDir = await mkdtemp(join(tmpdir(), "music-listen-"));
    const input = join(dir, "input.bin");
    await writeFile(input, audio, { flag: "wx" });
    const clips = LISTEN_AT.map((share, i) => ({ atSec: Math.floor(durationSec * share), path: join(dir, `${i}.wav`) }));
    await runFfmpeg(binary, [
      ...clips.flatMap(({ atSec }) => ["-ss", String(atSec), "-t", String(LISTEN_CLIP_SEC), "-i", input]),
      ...clips.flatMap(({ path }, i) => ["-map", `${i}:a:0`, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", path]),
    ], timeoutMs);
    const shazam: ShazamClientLike = _shazamFactory ? _shazamFactory() : (new Shazam() as unknown as ShazamClientLike);
    let finished = false;
    const listen = async (clip: (typeof clips)[number], lastTry = false): Promise<void> => {
      try {
        const root = await shazam.recognise(clip.path, "en-US", false);
        if (!root?.track?.title) return;
        const offset = Number(root.matches?.[0]?.offset ?? NaN);
        heard.push({ atSec: clip.atSec, title: root.track.title, artist: root.track.subtitle ?? "", offsetSec: Number.isFinite(offset) ? offset : null });
      } catch (error) {
        if (finished) return;
        if (lastTry) return fail(error, "shazam.recognise");
        await new Promise((next) => setTimeout(next, LISTEN_RETRY_MS));
        if (!finished) await listen(clip, true);
      }
    };
    await new Promise<void>((resolve) => {
      const done = () => { finished = true; resolve(); };
      const listenAll = async () => {
        const [first, ...rest] = clips;
        const firstAnswer = listen(first);
        await Promise.race([firstAnswer, new Promise((next) => { firstTimer = setTimeout(next, LISTEN_FIRST_WAIT_MS); })]);
        if (finished || enough?.(heard)) return;
        await Promise.all([firstAnswer, ...rest.map((clip) => listen(clip))].map((answer) => answer.then(() => { if (enough?.(heard)) done(); })));
      };
      timer = setTimeout(done, Math.max(1, startedAt + timeoutMs - Date.now()));
      void listenAll().then(done, done);
    });
  } catch (error) {
    fail(error, "listenToAudio");
  } finally {
    clearTimeout(timer);
    clearTimeout(firstTimer);
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
  return [...heard];
}
