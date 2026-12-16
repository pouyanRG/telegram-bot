import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeMedia } from "../mediaProbe";
import { createTelegramVideoThumbnail } from "../telegramVideoMetadata";
import { FfmpegError, FfmpegTimeoutError, FfprobeUnavailableError, type FfprobeUnavailableDetail } from "../ffmpeg";
import {
  inspectMp4VideoBuffer,
  type Mp4Inspection,
} from "./spotifyMusicVideoDiagnostics";
import {
  isCompleteMusicVideoDuration,
  musicVideoDurationRejection,
} from "./musicVideoRules";

const MEDIA_PROBE_TIMEOUT_MS = 3_000;

export interface MusicVideoMediaFacts {
  durationSec: number | null;
  /** Bitrate/size estimates are not evidence that a download is complete. */
  durationIsEstimate?: boolean;
  /**
   * True only after every packet was read: FFprobe reconciles the packet count
   * with the MP4 index, or (when FFprobe cannot run) FFmpeg demuxes the whole
   * file cleanly up to its declared duration.
   */
  packetStreamVerified?: boolean;
  videoDurationSec?: number | null;
  audioDurationSec?: number | null;
  videoCodec: string | null;
  hasAudio: boolean;
  audioCodec: string | null;
  width?: number;
  height?: number;
  frameRate?: number | null;
  containerFormat?: string | null;
  thumbnail?: Buffer | null;
  probeSource: "ffprobe" | "ffmpeg-demux" | "ffmpeg-header";
}

export interface MusicVideoVerificationRequirements {
  /** Authoritative duration from InnerTube player metadata for this exact video ID. */
  youtubeDurationSec: number | null | undefined;
  /** Independent Spotify recording duration, when available. */
  expectedDurationSec?: number;
  /** Shares the caller's download/verification deadline. */
  signal?: AbortSignal;
}

export interface MusicVideoMediaVerification {
  valid: boolean;
  failureReason: string | null;
  inspection: Mp4Inspection;
  youtubeDurationSec: number | null;
  expectedDurationSec: number | null;
  actualDurationSec: number | null;
  packetStreamVerified: boolean;
  videoDurationSec: number | null;
  audioDurationSec: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  frameRate: number | null;
  containerFormat: string | null;
  thumbnail: Buffer | null;
  probeSource: MusicVideoMediaFacts["probeSource"] | null;
  /** Static, non-sensitive category; never includes paths, stderr or upstream data. */
  probeFailure?: "unavailable" | "timeout" | "process_exit" | "packet_read" | "invalid_output" | "io" | "unknown" | null;
  probeFailureDetail?: FfprobeUnavailableDetail | null;
}

export type VerifiedMusicVideoMedia = MusicVideoMediaVerification & {
  valid: true;
  failureReason: null;
  youtubeDurationSec: number;
  actualDurationSec: number;
};

export function isVerifiedMusicVideoMedia(
  value: MusicVideoMediaVerification
): value is VerifiedMusicVideoMedia {
  return value.valid && value.youtubeDurationSec !== null && value.actualDurationSec !== null;
}

export type MusicVideoMediaProbe = (
  buffer: Buffer,
  options?: { signal?: AbortSignal }
) => Promise<MusicVideoMediaFacts>;
let probeOverride: MusicVideoMediaProbe | null = null;

/** Test-only seam; production always probes the actual downloaded bytes. */
export function setMusicVideoMediaProbeForTests(probe: MusicVideoMediaProbe | null): void {
  probeOverride = probe;
}

async function probeDownloadedBuffer(
  buffer: Buffer,
  options?: { signal?: AbortSignal }
): Promise<MusicVideoMediaFacts> {
  const directory = await mkdtemp(join(tmpdir(), "spotify-mv-verify-"));
  try {
    const path = join(directory, "candidate.mp4");
    await writeFile(path, buffer, { flag: "wx", signal: options?.signal });
    const info = await probeMedia(path, {
      timeoutMs: MEDIA_PROBE_TIMEOUT_MS,
      signal: options?.signal,
      verifyCompleteness: true,
    });
    return {
      durationSec: info.durationSec,
      durationIsEstimate: info.durationIsEstimate,
      packetStreamVerified: info.packetStreamVerified,
      videoDurationSec: info.videoDurationSec,
      audioDurationSec: info.audioDurationSec,
      videoCodec: info.videoCodec,
      hasAudio: info.hasAudio,
      audioCodec: info.audioCodec,
      width: info.displayWidth,
      height: info.displayHeight,
      frameRate: info.frameRate,
      containerFormat: info.containerFormat,
      thumbnail: info.packetStreamVerified && !info.durationIsEstimate && info.durationSec && info.durationSec > 0
        && info.videoCodec === "h264" && info.hasAudio && (info.audioCodec ?? "").includes("aac")
        ? await createTelegramVideoThumbnail(path, info.durationSec, options?.signal)
        : null,
      probeSource: info.probeSource,
    };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

function finiteDuration(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 86_400
    ? Number(value.toFixed(3))
    : null;
}

function safeCodec(value: string | null): string | null {
  return value && /^[a-z0-9_.-]{1,32}$/i.test(value) ? value.toLowerCase() : null;
}

/**
 * Fail-closed delivery gate for Spotify Music Video. A valid `ftyp` signature is
 * not enough: the container must be complete, contain H.264 + AAC, match the
 * exact YouTube player duration, and not be a shortened cut of the Spotify track.
 */
export async function verifyMusicVideoBuffer(
  buffer: Buffer,
  requirements: MusicVideoVerificationRequirements
): Promise<MusicVideoMediaVerification> {
  const inspection = inspectMp4VideoBuffer(buffer);
  const result: MusicVideoMediaVerification = {
    valid: false,
    failureReason: null,
    inspection,
    youtubeDurationSec: finiteDuration(requirements.youtubeDurationSec),
    expectedDurationSec: finiteDuration(requirements.expectedDurationSec),
    actualDurationSec: null,
    packetStreamVerified: false,
    videoDurationSec: null,
    audioDurationSec: null,
    videoCodec: null,
    audioCodec: null,
    width: null,
    height: null,
    frameRate: null,
    containerFormat: null,
    thumbnail: null,
    probeSource: null,
  };

  if (!inspection.valid || !inspection.structureValid) {
    result.failureReason = inspection.structureResult === "mp4_structure_complete"
      ? "invalid_mp4"
      : inspection.structureResult;
    return result;
  }

  if (!result.youtubeDurationSec) {
    result.failureReason = "missing_duration";
    return result;
  }
  const youtubeDurationSec = result.youtubeDurationSec;
  const declaredFailure = musicVideoDurationRejection(
    youtubeDurationSec,
    requirements.expectedDurationSec
  );
  if (declaredFailure) {
    result.failureReason = declaredFailure;
    return result;
  }

  let facts: MusicVideoMediaFacts;
  try {
    facts = await (probeOverride ?? probeDownloadedBuffer)(buffer, { signal: requirements.signal });
  } catch (error) {
    // Correctness takes priority over sending an unverified or partial file.
    const callerTimeout = requirements.signal?.aborted &&
      (requirements.signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError";
    result.failureReason = error instanceof FfmpegTimeoutError || callerTimeout
      ? "media_probe_timeout"
      : error instanceof FfprobeUnavailableError ? "probe_unavailable" : "media_probe_failed";
    if (result.failureReason === "media_probe_timeout") {
      result.probeFailure = "timeout";
    } else if (error instanceof FfprobeUnavailableError) {
      result.probeFailure = "unavailable";
      result.probeFailureDetail = error.detail;
    } else if (error instanceof FfmpegError) {
      result.probeSource = "ffprobe";
      if (error.message === "ffprobe reported media packet read errors") result.probeFailure = "packet_read";
      else if (error.message.startsWith("ffmpeg exited with code")) result.probeFailure = "process_exit";
      else result.probeFailure = "invalid_output";
    } else {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      result.probeFailure = code === "ENOENT" || code === "EACCES" || code === "ENOSPC" || code === "EROFS" ? "io" : "unknown";
    }
    return result;
  }

  result.actualDurationSec = finiteDuration(facts.durationSec);
  result.packetStreamVerified = facts.packetStreamVerified === true;
  result.videoDurationSec = finiteDuration(facts.videoDurationSec);
  result.audioDurationSec = finiteDuration(facts.audioDurationSec);
  result.videoCodec = safeCodec(facts.videoCodec);
  result.audioCodec = safeCodec(facts.audioCodec);
  result.width = typeof facts.width === "number" && Number.isSafeInteger(facts.width) && facts.width > 0 ? facts.width : null;
  result.height = typeof facts.height === "number" && Number.isSafeInteger(facts.height) && facts.height > 0 ? facts.height : null;
  result.frameRate = typeof facts.frameRate === "number" && Number.isFinite(facts.frameRate) && facts.frameRate > 0
    ? facts.frameRate
    : null;
  result.containerFormat = facts.containerFormat && /^[a-z0-9_,.-]{1,128}$/i.test(facts.containerFormat)
    ? facts.containerFormat.toLowerCase()
    : null;
  result.thumbnail = Buffer.isBuffer(facts.thumbnail) && facts.thumbnail.length >= 4 && facts.thumbnail.length <= 195 * 1024
    && facts.thumbnail[0] === 0xff && facts.thumbnail[1] === 0xd8
    && facts.thumbnail.at(-2) === 0xff && facts.thumbnail.at(-1) === 0xd9
    ? facts.thumbnail
    : null;
  result.probeSource = facts.probeSource;

  if (!result.packetStreamVerified) {
    result.failureReason = "unverified_media_packet_stream";
    return result;
  }
  const videoCodec = result.videoCodec ?? "";
  if (videoCodec !== "h264" && !videoCodec.startsWith("avc1") && !videoCodec.startsWith("avc3")) {
    result.failureReason = "unsupported_video_codec";
    return result;
  }
  if (!facts.hasAudio) {
    result.failureReason = "missing_audio_stream";
    return result;
  }
  const audioCodec = result.audioCodec ?? "";
  if (!audioCodec.includes("aac") && !audioCodec.includes("mp4a")) {
    result.failureReason = "unsupported_audio_codec";
    return result;
  }
  if (!result.actualDurationSec) {
    result.failureReason = "missing_media_duration";
    return result;
  }
  if (facts.durationIsEstimate) {
    result.failureReason = "estimated_media_duration";
    return result;
  }
  if (!isCompleteMusicVideoDuration(result.actualDurationSec, youtubeDurationSec)) {
    result.failureReason = result.actualDurationSec < youtubeDurationSec
      ? "incomplete_video_duration"
      : "video_duration_mismatch";
    return result;
  }
  if (result.videoDurationSec !== null && !isCompleteMusicVideoDuration(
    result.videoDurationSec,
    youtubeDurationSec
  )) {
    result.failureReason = result.videoDurationSec < youtubeDurationSec
      ? "incomplete_video_stream"
      : "video_stream_duration_mismatch";
    return result;
  }
  if (result.audioDurationSec !== null && !isCompleteMusicVideoDuration(
    result.audioDurationSec,
    youtubeDurationSec
  )) {
    result.failureReason = result.audioDurationSec < youtubeDurationSec
      ? "incomplete_audio_stream"
      : "audio_stream_duration_mismatch";
    return result;
  }

  const actualFailure = musicVideoDurationRejection(
    result.actualDurationSec,
    requirements.expectedDurationSec
  );
  if (actualFailure) {
    result.failureReason = actualFailure;
    return result;
  }

  result.valid = true;
  return result;
}
