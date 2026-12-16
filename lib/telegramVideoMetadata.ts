import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeMedia } from "./mediaProbe";
import { runFfmpeg } from "./ffmpeg";

const THUMBNAIL_MAX_BYTES = 195 * 1024;
const THUMBNAIL_EDGE = 320;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;

/**
 * Metadata sent with Telegram sendVideo must describe the exact bytes being
 * uploaded. Provider-supplied width/duration are deliberately not trusted here.
 */
export type TelegramVideoMetadata = {
  duration?: number;
  width?: number;
  height?: number;
  videoCodec: string | null;
  audioCodec: string | null;
  frameRate: number | null;
  containerFormat: string | null;
  thumbnail: Buffer | null;
};

const emptyMetadata = (): TelegramVideoMetadata => ({
  videoCodec: null,
  audioCodec: null,
  frameRate: null,
  containerFormat: null,
  thumbnail: null,
});

function validDimension(value: number): number | undefined {
  return Number.isSafeInteger(value) && value > 0 && value <= 32_768 ? value : undefined;
}

function validDuration(value: number | null): number | undefined {
  if (value === null || !Number.isFinite(value) || value <= 0 || value > 86_400) return undefined;
  // Telegram accepts integer seconds. Never send zero for a positive short clip.
  return Math.max(1, Math.round(value));
}

/** Normalize ffprobe results; estimates and invalid/zero durations are never sent. */
export function normalizeTelegramVideoMetadata(
  info: Pick<import("./mediaProbe").MediaInfo,
    "durationSec" | "durationIsEstimate" | "videoDurationSec" | "audioDurationSec" |
    "displayWidth" | "displayHeight" | "videoCodec" | "audioCodec" | "frameRate" | "containerFormat">,
  thumbnail: Buffer | null = null
): TelegramVideoMetadata {
  const streamDurations = [info.videoDurationSec, info.audioDurationSec]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  // Do not promote a bitrate/size estimate to declared Telegram duration.
  const realDuration = info.durationIsEstimate
    ? (streamDurations.length ? Math.max(...streamDurations) : null)
    : (info.durationSec && info.durationSec > 0
      ? Math.max(info.durationSec, ...streamDurations)
      : streamDurations.length ? Math.max(...streamDurations) : null);
  const width = validDimension(info.displayWidth);
  const height = validDimension(info.displayHeight);
  return {
    duration: validDuration(realDuration),
    width: width && height ? width : undefined,
    height: width && height ? height : undefined,
    videoCodec: info.videoCodec,
    audioCodec: info.audioCodec,
    frameRate: info.frameRate !== null && Number.isFinite(info.frameRate) && info.frameRate > 0
      ? info.frameRate
      : null,
    containerFormat: info.containerFormat,
    thumbnail,
  };
}

/** Extract an optional JPEG preview without changing/re-encoding the video. */
export async function createTelegramVideoThumbnail(
  path: string,
  durationSec: number | null,
  signal?: AbortSignal
): Promise<Buffer | null> {
  const seekSec = durationSec && Number.isFinite(durationSec) && durationSec > 0
    ? Math.min(5, durationSec * 0.1)
    : 0;
  try {
    const { stdout } = await runFfmpeg([
      "-ss", seekSec.toFixed(2),
      "-i", path,
      "-frames:v", "1",
      "-vf", `scale=${THUMBNAIL_EDGE}:${THUMBNAIL_EDGE}:force_original_aspect_ratio=decrease`,
      "-c:v", "mjpeg",
      "-q:v", "8",
      "-f", "image2pipe",
      "-",
    ], { timeoutMs: 4_000, signal });
    if (stdout.length < 4 || stdout.length > THUMBNAIL_MAX_BYTES) return null;
    if (stdout[0] !== 0xff || stdout[1] !== 0xd8 || stdout.at(-2) !== 0xff || stdout.at(-1) !== 0xd9) return null;
    return stdout;
  } catch {
    // Preview generation is best-effort; Telegram can still decode the video.
    return null;
  }
}

/** Probe a final upload file and prepare only metadata Telegram can consume. */
export async function probeTelegramVideoMetadata(
  path: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<TelegramVideoMetadata> {
  const empty = emptyMetadata();
  try {
    const info = await probeMedia(path, {
      timeoutMs: options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      signal: options.signal,
    });
    const normalized = normalizeTelegramVideoMetadata(info);
    return {
      ...normalized,
      thumbnail: await createTelegramVideoThumbnail(path, info.durationSec, options.signal),
    };
  } catch {
    // Missing/invalid metadata must not block an otherwise valid video upload.
    return empty;
  }
}

/** Write the exact upload buffer to a temporary file for ffprobe and thumbnail extraction. */
export async function prepareTelegramVideoMetadata(
  buffer: Buffer,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<TelegramVideoMetadata> {
  const directory = await mkdtemp(join(tmpdir(), "telegram-video-metadata-"));
  try {
    const path = join(directory, "upload-video");
    await writeFile(path, buffer, { flag: "wx", signal: options.signal });
    return await probeTelegramVideoMetadata(path, options);
  } catch {
    return emptyMetadata();
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
