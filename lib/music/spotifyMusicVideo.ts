import { GrammyError, InputFile, type Context } from "grammy";
import { Readable } from "node:stream";
import { UserError } from "../errors";
import {
  invalidateYoutubeMusicVideoFile,
  lookupYoutubeMusicVideoFile,
  saveYoutubeMusicVideoFile,
} from "./cache";
import { resolveSpotifyLinkMeta } from "./providers";
import { textReplySignal } from "./telegramReply";
import {
  SpotifyMusicVideoDiagnostics,
  classifyFetchError,
  createSpotifyMusicVideoDiagnostics,
  diagnosticElapsedMs,
  extractSafeError,
  type MediaDownloadTrace,
  type SpotifyMetadataTrace,
  type SpotifyMusicVideoDiagnosticSink,
  type YoutubeSearchTrace,
} from "./spotifyMusicVideoDiagnostics";
import { searchYoutubeTrack } from "./youtube";
import { resolvePrimaryMusicVideoArtist } from "./musicVideoRules";
import {
  isVerifiedMusicVideoMedia,
  verifyMusicVideoBuffer,
  type VerifiedMusicVideoMedia,
} from "./musicVideoMedia";
import type { MusicVideoExpectation } from "./musicVideoRules";
import {
  DirectYoutubeVideoError,
  MAX_MUX_HEADROOM_BYTES,
  downloadDirectYoutubePlan,
  resolveDirectYoutubeVideo,
  type DirectYoutubePlan,
  type YoutubeDirectClient,
} from "./youtubeDirectVideo";

/**
 * Legacy low-level signature check. Spotify delivery deliberately uses
 * verifyMusicVideoBuffer instead: a ftyp box alone does not prove an MP4 is
 * complete, playable, or contains the full music video.
 */
export function isMp4VideoBuffer(buffer: Buffer): boolean {
  return buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp";
}

export interface DownloadedYoutubeMusicVideo {
  buffer: Buffer;
  verification: VerifiedMusicVideoMedia;
}

const DOWNLOAD_TOTAL_TIMEOUT_MS = 25_000;
const ADAPTIVE_DOWNLOAD_RESERVE_MS = 3_000;
const ADAPTIVE_PROGRESS_SAMPLE_MS = 4_000;
const ADAPTIVE_PROGRESS_CHECK_MS = 1_000;

interface AdaptiveStreamProgress {
  bytes: number;
  lastProgressAt: number;
  targetBytes: number | null;
  ended: boolean;
}

/**
 * Observe each adaptive input without changing the plan or its byte accounting.
 * The wrapper also destroys both ends of a stalled stream when its attempt is
 * aborted. Per-stream callbacks prevent a fast audio stream from hiding a stalled
 * video stream behind an aggregate byte count.
 */
function observeAdaptivePlan(
  plan: DirectYoutubePlan,
  onBytes: (itag: number, count: number) => void,
  onEnd: (itag: number) => void,
  signal: AbortSignal
): DirectYoutubePlan {
  const client: YoutubeDirectClient = {
    getInfo: (video, options) => plan.client.getInfo(video, options),
    download: (info, options) => {
      const itag = Number(options?.format?.itag ?? 0);
      const source = plan.client.download(info, options);
      let ended = false;
      const finish = () => {
        if (ended) return;
        ended = true;
        onEnd(itag);
      };
      const output = Readable.from((async function* () {
        try {
          for await (const chunk of source) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
            onBytes(itag, buffer.length);
            if (signal.aborted) throw signal.reason;
            yield chunk;
          }
        } finally {
          source.destroy();
          finish();
        }
      })());
      const abort = () => output.destroy(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      output.once("close", () => {
        source.destroy();
        finish();
        signal.removeEventListener("abort", abort);
      });
      return output;
    },
  };
  return { ...plan, client };
}

export function isStaleTelegramVideoFileId(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code === 400 &&
    /wrong (?:remote )?file identifier|file_id invalid|file identifier.*invalid/i.test(error.description);
}

/**
 * Download only from YouTube inside this function's own runtime.
 *
 * ytdl-core solves player signatures/SABR locally. Progressive MP4 is preferred;
 * separate H.264/AAC formats are remuxed locally with bundled FFmpeg when needed.
 * The legacy URL parameter remains for call-site compatibility, but no external
 * converter, Cobalt endpoint or self-hosted service is consulted.
 */
export async function downloadYoutubeMusicVideo(
  videoId: string,
  _youtubeUrl: string,
  diagnostics?: SpotifyMusicVideoDiagnostics,
  expectation?: MusicVideoExpectation
): Promise<DownloadedYoutubeMusicVideo | null> {
  const resolutionStartedAt = Date.now();
  let resolution: Awaited<ReturnType<typeof resolveDirectYoutubeVideo>>;
  try {
    resolution = await resolveDirectYoutubeVideo(videoId, undefined, expectation);
    diagnostics?.recordDirectYoutubeResolution({
      ready: resolution.plans.length > 0,
      deliveryMode: resolution.plans[0]?.mode ?? null,
      planCount: resolution.plans.length,
      elapsedMs: diagnosticElapsedMs(resolutionStartedAt),
      trace: resolution.trace,
    });
  } catch (error) {
    diagnostics?.recordDirectYoutubeResolution({
      ready: false,
      deliveryMode: null,
      planCount: 0,
      elapsedMs: diagnosticElapsedMs(resolutionStartedAt),
      thrown: error,
    });
    return null;
  }

  let lastSizeError: UserError | null = null;
  const downloadStartedAt = Date.now();
  const downloadDeadline = AbortSignal.timeout(DOWNLOAD_TOTAL_TIMEOUT_MS);
  const adaptivePlanCount = resolution.plans.filter((plan) => plan.mode === "adaptive_mux").length;
  for (let index = 0; index < resolution.plans.length; index++) {
    const plan = resolution.plans[index];
    const attempt = index + 1;
    diagnostics?.enterStage("video_download");
    const startedAt = Date.now();
    const trace: MediaDownloadTrace = {
      httpStatus: null,
      contentType: "video/mp4",
      declaredBytes: plan.declaredBytes,
      receivedBytes: 0,
      failureReason: null,
      deliveryMode: plan.mode,
      estimatedBytes: plan.estimatedBytes,
      videoItag: plan.video.itag,
      audioItag: plan.audio?.itag ?? null,
      usesSabr: plan.usesSabr,
    };

    // Earlier adaptive relay attempts get a slow-attempt watchdog. The last
    // adaptive plan keeps the existing shared deadline so it can use the budget
    // left by an earlier stalled attempt. Direct progressive downloads are never
    // given a new watchdog.
    const hasLaterAdaptivePlan = resolution.plans.slice(index + 1)
      .some((candidate) => candidate.mode === "adaptive_mux");
    const adaptiveFallback = plan.mode === "adaptive_mux" && adaptivePlanCount > 1 &&
      hasLaterAdaptivePlan && String(plan.info.client).startsWith("invidious:");
    const attemptController = adaptiveFallback ? new AbortController() : null;
    const attemptSignal = attemptController
      ? AbortSignal.any([downloadDeadline, attemptController.signal])
      : downloadDeadline;
    const attemptStartedAt = Date.now();
    const throughputDeadlineAt = downloadStartedAt + DOWNLOAD_TOTAL_TIMEOUT_MS - ADAPTIVE_DOWNLOAD_RESERVE_MS;
    const rawTargetBytes = plan.estimatedBytes === null
      ? null
      : Math.max(1, plan.estimatedBytes - MAX_MUX_HEADROOM_BYTES);
    const targetBytesFor = (format: DirectYoutubePlan["video"]): number | null => {
      if (typeof format.contentLength === "number" && Number.isSafeInteger(format.contentLength) &&
          format.contentLength > 0) return format.contentLength;
      const bitrate = Number(format.averageBitrate ?? format.bitrate);
      const durationMs = Number(format.approxDurationMs ?? ((resolution.durationSec ?? 0) * 1000));
      return bitrate > 0 && durationMs > 0 ? Math.max(1, Math.ceil((bitrate * durationMs) / 8000)) : null;
    };
    const streamProgress = new Map<number, AdaptiveStreamProgress>();
    if (attemptController) {
      for (const format of [plan.video, plan.audio].filter((format) => format !== undefined)) {
        streamProgress.set(Number(format.itag), {
          bytes: 0,
          lastProgressAt: attemptStartedAt,
          targetBytes: targetBytesFor(format),
          ended: false,
        });
      }
    }
    let observedBytes = 0;
    let downloadFinished = false;
    let progressTimer: NodeJS.Timeout | null = null;
    const abortSlowAttempt = () => {
      if (!attemptController || attemptController.signal.aborted) return;
      // Abort only this attempt. The overall signal remains active, so a smaller
      // adaptive plan can use the remaining bounded budget.
      attemptController.abort(new DOMException("adaptive download exceeded shared deadline", "TimeoutError"));
    };
    const checkProgress = () => {
      if (!attemptController || downloadFinished || downloadDeadline.aborted ||
          attemptController.signal.aborted) return;
      const elapsedMs = Date.now() - attemptStartedAt;
      if (elapsedMs < ADAPTIVE_PROGRESS_SAMPLE_MS) return;
      const states = [...streamProgress.values()];
      if (states.length === 0 || states.every((state) => state.ended ||
          (state.targetBytes !== null && state.bytes >= state.targetBytes))) return;
      const now = Date.now();
      for (const state of states) {
        if (state.ended || (state.targetBytes !== null && state.bytes >= state.targetBytes)) continue;
        // A stream that has stopped producing bytes is stalled even when another
        // stream has already completed and made the aggregate average look good.
        if (now - state.lastProgressAt >= ADAPTIVE_PROGRESS_SAMPLE_MS ||
            state.bytes === 0 || state.targetBytes === null) {
          abortSlowAttempt();
          return;
        }
        const projectedEnd = attemptStartedAt + (elapsedMs * state.targetBytes) / state.bytes;
        if (projectedEnd > throughputDeadlineAt) {
          abortSlowAttempt();
          return;
        }
      }
      if (rawTargetBytes !== null && observedBytes < rawTargetBytes) {
        const projectedEnd = observedBytes === 0
          ? Number.POSITIVE_INFINITY
          : attemptStartedAt + (elapsedMs * rawTargetBytes) / observedBytes;
        if (projectedEnd > throughputDeadlineAt) abortSlowAttempt();
      }
    };
    if (attemptController) progressTimer = setInterval(checkProgress, ADAPTIVE_PROGRESS_CHECK_MS);
    const observedPlan = attemptController
      ? observeAdaptivePlan(plan, (itag, count) => {
          observedBytes += count;
          const state = streamProgress.get(itag);
          if (state) {
            state.bytes += count;
            state.lastProgressAt = Date.now();
          }
          checkProgress();
        }, (itag) => {
          const state = streamProgress.get(itag);
          if (state) state.ended = true;
        }, attemptSignal)
      : plan;

    let videoBuffer: Buffer;
    try {
      const downloaded = await downloadDirectYoutubePlan(observedPlan, undefined, attemptSignal);
      downloadFinished = true;
      videoBuffer = downloaded.buffer;
      trace.receivedBytes = downloaded.receivedBytes;
      diagnostics?.recordVideoDownload({
        provider: "youtube-direct",
        attempt,
        startedAt,
        media: { size: videoBuffer.length, contentType: "video/mp4" },
        trace,
      });
    } catch (error) {
      const directError = error instanceof DirectYoutubeVideoError ? error : null;
      const safe = directError ?? extractSafeError(error, "direct_download_failed");
      trace.receivedBytes = directError?.receivedBytes ?? observedBytes;
      trace.failureReason = safe.failureReason;
      trace.errorType = safe.errorType;
      trace.cause = directError?.cause ?? error;
      diagnostics?.recordVideoDownload({
        provider: "youtube-direct",
        attempt,
        startedAt,
        trace,
        thrown: error,
      });
      if (error instanceof UserError) lastSizeError = error;
      else if (directError?.failureReason === "file_too_large") {
        lastSizeError = new UserError("📦 حجم این فایل از سقف تلگرام بیشتره.");
      }
      continue;
    } finally {
      if (progressTimer) clearInterval(progressTimer);
    }

    diagnostics?.enterStage("mp4_validation");
    const validationStartedAt = Date.now();
    const verification = await verifyMusicVideoBuffer(videoBuffer, {
      youtubeDurationSec: resolution.durationSec,
      expectedDurationSec: expectation?.durationSec,
      signal: downloadDeadline,
    });
    diagnostics?.recordMp4Validation({
      provider: "youtube-direct",
      attempt,
      startedAt: validationStartedAt,
      fileSizeBytes: videoBuffer.length,
      inspection: verification.inspection,
      mediaVerification: verification,
    });
    if (!isVerifiedMusicVideoMedia(verification)) {
      // A missing probe, unavailable temporary storage, or the shared deadline
      // cannot be fixed by downloading the same video at another quality.
      // In contrast, a packet/codec/file failure may be specific to this plan.
      if (verification.failureReason === "probe_unavailable" ||
          verification.failureReason === "media_probe_timeout" ||
          verification.probeFailure === "io" || downloadDeadline.aborted) return null;
      continue;
    }
    return { buffer: videoBuffer, verification };
  }
  if (lastSizeError) throw lastSizeError;
  return null;
}

function metadataFailureReason(
  track: { title?: string; artist?: string } | null,
  trace: SpotifyMetadataTrace | undefined
): string {
  if (track && !track.title) return "missing_track_title";
  if (track && !track.artist) return "missing_track_artist";
  const attempts = (trace?.attempts ?? []).filter((attempt) => !attempt.optional && attempt.attempt !== "identity");
  if (attempts.length > 0 && attempts.every((attempt) => attempt.status === "failure" && attempt.failureReason === "http_error")) {
    return "metadata_http_error";
  }
  if (attempts.length > 0 && attempts.every((attempt) => attempt.status === "failure" && attempt.failureReason === "timeout")) {
    return "metadata_timeout";
  }
  const failed = [...attempts].reverse().find((attempt) => attempt.status === "failure");
  if (failed?.failureReason) return failed.failureReason;
  return "metadata_missing_title";
}

function youtubeFailureReason(
  video: { youtubeId?: string } | null,
  trace: YoutubeSearchTrace | undefined
): string {
  if (video?.youtubeId) return "invalid_selected_youtube_id";
  if (trace?.searchError !== undefined) return classifyFetchError(trace.searchError).failureReason;
  if ((trace?.resultCount ?? 0) === 0) return trace?.failureReason ?? "no_results";
  return trace?.failureReason ?? "all_candidates_rejected";
}

export interface RunSpotifyMusicVideoOptions {
  diagnostics?: SpotifyMusicVideoDiagnostics;
  diagnosticSink?: SpotifyMusicVideoDiagnosticSink;
}

/**
 * Complete callback-to-delivery flow formerly embedded in handler.ts. User
 * messages, cache fallback rules, timeouts and Telegram calls remain the same.
 */
export async function runSpotifyMusicVideo(
  ctx: Context,
  trackId: string,
  replyToId: number,
  options: RunSpotifyMusicVideoOptions = {}
): Promise<void> {
  const diagnostics = options.diagnostics ?? createSpotifyMusicVideoDiagnostics({
    trackId,
    sink: options.diagnosticSink,
  });
  const reply = { reply_parameters: { message_id: replyToId } };
  const status = await ctx
    .reply("درحال یافتن موزیک ویدئو ...", reply, textReplySignal())
    .catch(() => null);
  const updateStatus = async (text: string) => {
    if (status && ctx.chat) {
      try {
        await ctx.api.editMessageText(ctx.chat.id, status.message_id, text, undefined, textReplySignal());
        return;
      } catch { /* status may have been deleted */ }
    }
    await ctx.reply(text, reply, textReplySignal()).catch(() => {});
  };

  try {
    diagnostics.enterStage("spotify_metadata");
    const spotifyUrl = `https://open.spotify.com/track/${trackId}`;
    const metadataStartedAt = Date.now();
    let metadataTrace: SpotifyMetadataTrace | undefined;
    let track: Awaited<ReturnType<typeof resolveSpotifyLinkMeta>>;
    try {
      track = await resolveSpotifyLinkMeta({
        kind: "spotify",
        url: spotifyUrl,
        originalUrl: spotifyUrl,
        trackId,
      }, (trace) => { metadataTrace = trace; });
      diagnostics.recordSpotifyMetadata({ startedAt: metadataStartedAt, track, trace: metadataTrace });
    } catch (error) {
      diagnostics.recordSpotifyMetadata({ startedAt: metadataStartedAt, track: null, trace: metadataTrace, thrown: error });
      throw error;
    }
    if (!track?.title || !track.artist) {
      diagnostics.fail("spotify_metadata", metadataFailureReason(track, metadataTrace));
      await updateStatus("نتونستم اطلاعات این آهنگ رو برای جستجوی موزیک ویدیو بگیرم. بعداً دوباره امتحان کن.");
      return;
    }

    const caption = `🎬 ${track.title} — ${track.artist}`.slice(0, 900);
    diagnostics.enterStage("cache");
    const cacheStartedAt = Date.now();
    const cachedVideo = await lookupYoutubeMusicVideoFile(
      trackId,
      track.durationSec,
      (trace) => diagnostics.recordCache(cacheStartedAt, trace)
    );
    if (cachedVideo) {
      diagnostics.enterStage("telegram_upload");
      const uploadStartedAt = Date.now();
      try {
        const sent = await ctx.replyWithVideo(cachedVideo.fileId, {
          caption,
          reply_parameters: { message_id: replyToId },
          supports_streaming: true,
        });
        diagnostics.recordTelegramUpload({
          source: "cache",
          startedAt: uploadStartedAt,
          attemptedBytes: 0,
          uploadedBytes: 0,
          remoteFileSizeBytes: sent.video?.file_size ?? null,
          sent: true,
        });
        if (status && ctx.chat) await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
        diagnostics.succeed("cache_hit");
        return;
      } catch (error) {
        diagnostics.recordTelegramUpload({
          source: "cache",
          startedAt: uploadStartedAt,
          attemptedBytes: 0,
          uploadedBytes: 0,
          sent: false,
          thrown: error,
        });
        if (!isStaleTelegramVideoFileId(error)) {
          diagnostics.fail("telegram_upload", extractSafeError(error, "telegram_upload_failed").failureReason);
          throw error;
        }
        diagnostics.recordStaleCachedFileId(error);
        diagnostics.enterStage("cache");
        const invalidationStartedAt = Date.now();
        await invalidateYoutubeMusicVideoFile(
          trackId,
          (trace) => diagnostics.recordCache(invalidationStartedAt, trace)
        );
      }
    }

    diagnostics.enterStage("youtube_search");
    // Keep Spotify's ordered primary credit separate from optional featured credits.
    const searchIdentity = resolvePrimaryMusicVideoArtist({
      artist: track.artist,
      primaryArtist: track.primaryArtist,
      title: track.title,
      featuredArtists: track.featuredArtists,
    });
    const query = `${searchIdentity.primaryArtist} ${searchIdentity.title} official music video`;
    const searchStartedAt = Date.now();
    let searchTrace: YoutubeSearchTrace | undefined;
    let video: Awaited<ReturnType<typeof searchYoutubeTrack>>;
    try {
      video = await searchYoutubeTrack(query, {
        expectedTitle: searchIdentity.title,
        expectedArtist: searchIdentity.primaryArtist,
        featuredArtists: searchIdentity.featuredArtists,
        expectedDurationSec: track.durationSec,
        preferMusicVideo: true,
        musicVideoObserver: (trace) => { searchTrace = trace; },
      });
      diagnostics.recordYoutubeSearch({ startedAt: searchStartedAt, query, track: video, trace: searchTrace });
    } catch (error) {
      diagnostics.recordYoutubeSearch({ startedAt: searchStartedAt, query, track: null, trace: searchTrace, thrown: error });
      throw error;
    }
    if (!video?.youtubeId || !/^[A-Za-z0-9_-]{11}$/.test(video.youtubeId)) {
      diagnostics.fail("youtube_search", youtubeFailureReason(video, searchTrace));
      await updateStatus("موزیک ویدئو یافت نشد !");
      return;
    }

    diagnostics.enterStage("provider_resolution");
    const youtubeUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(video.youtubeId)}`;
    let downloadedVideo: DownloadedYoutubeMusicVideo | null;
    try {
      downloadedVideo = await downloadYoutubeMusicVideo(video.youtubeId, youtubeUrl, diagnostics, {
        title: searchIdentity.title,
        artist: searchIdentity.primaryArtist,
        featuredArtists: searchIdentity.featuredArtists,
        durationSec: track.durationSec,
        selectedDurationSec: video.durationSec,
        selectedYoutubeTitle: video.youtubeTitle,
      });
    } catch (error) {
      if (error instanceof UserError) diagnostics.fail("video_download", "file_too_large");
      else diagnostics.failFromError(error);
      throw error;
    }
    if (!downloadedVideo) {
      const failure = diagnostics.deriveDownloadFailure();
      diagnostics.fail(failure.stage, failure.reason);
      await updateStatus("نتونستم فایل کامل و مطمئن این موزیک‌ویدیو رو از یوتیوب دریافت کنم؛ بعداً دوباره امتحان کن.");
      return;
    }
    const videoBuffer = downloadedVideo.buffer;

    if (status && ctx.chat) await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    await ctx.replyWithChatAction("upload_video").catch(() => {});
    diagnostics.enterStage("telegram_upload");
    const uploadStartedAt = Date.now();
    let sent: Awaited<ReturnType<Context["replyWithVideo"]>>;
    try {
      sent = await ctx.replyWithVideo(new InputFile(videoBuffer, `music-video-${video.youtubeId}.mp4`), {
        caption,
        reply_parameters: { message_id: replyToId },
        supports_streaming: true,
        duration: Number.isFinite(downloadedVideo.verification.actualDurationSec)
          ? Math.max(1, Math.round(downloadedVideo.verification.actualDurationSec))
          : undefined,
        width: downloadedVideo.verification.width && downloadedVideo.verification.height
          ? downloadedVideo.verification.width
          : undefined,
        height: downloadedVideo.verification.width && downloadedVideo.verification.height
          ? downloadedVideo.verification.height
          : undefined,
        thumbnail: downloadedVideo.verification.thumbnail
          ? new InputFile(downloadedVideo.verification.thumbnail, "music-video-thumbnail.jpg")
          : undefined,
      });
      diagnostics.recordTelegramUpload({
        source: "buffer",
        startedAt: uploadStartedAt,
        attemptedBytes: videoBuffer.length,
        uploadedBytes: sent.video?.file_size ?? videoBuffer.length,
        sent: true,
      });
    } catch (error) {
      diagnostics.recordTelegramUpload({
        source: "buffer",
        startedAt: uploadStartedAt,
        attemptedBytes: videoBuffer.length,
        sent: false,
        thrown: error,
      });
      diagnostics.fail("telegram_upload", extractSafeError(error, "telegram_upload_failed").failureReason);
      throw error;
    }

    if (sent.video?.file_id) {
      diagnostics.enterStage("cache");
      const saveStartedAt = Date.now();
      await saveYoutubeMusicVideoFile(
        trackId,
        sent.video.file_id,
        {
          youtubeId: video.youtubeId,
          youtubeDurationSec: downloadedVideo.verification.youtubeDurationSec,
          actualDurationSec: downloadedVideo.verification.actualDurationSec,
          expectedDurationSec: track.durationSec,
        },
        (trace) => diagnostics.recordCache(saveStartedAt, trace)
      ).catch(() => {});
    } else {
      diagnostics.recordCacheSaveSkipped("missing_telegram_file_id");
    }
    diagnostics.succeed("delivered");
  } catch (error) {
    if (error instanceof UserError) diagnostics.fail("video_download", "file_too_large");
    else diagnostics.failFromError(error);
    await updateStatus(error instanceof UserError ? error.message : "دریافت فایل موزیک‌ویدیو از یوتیوب ناموفق بود؛ بعداً دوباره امتحان کن.");
  }
}
