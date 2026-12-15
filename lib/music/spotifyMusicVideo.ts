import { GrammyError, InputFile, type Context } from "grammy";
import { downloadMediaItem, type DownloadMediaItemObserver } from "../downloader/pipeline";
import { UserError } from "../errors";
import {
  invalidateYoutubeMusicVideoFile,
  lookupYoutubeMusicVideoFile,
  saveYoutubeMusicVideoFile,
} from "./cache";
import { fetchCobaltVideoUrl } from "./cobalt";
import {
  fetchOceanSaverVideoUrl,
  fetchSaveTubeVideoUrl,
  fetchYoutubeProgressiveVideoUrl,
  resolveSpotifyLinkMeta,
} from "./providers";
import {
  SpotifyMusicVideoDiagnostics,
  classifyFetchError,
  createSpotifyMusicVideoDiagnostics,
  extractSafeError,
  inspectMp4VideoBuffer,
  type MediaDownloadTrace,
  type SpotifyMetadataTrace,
  type SpotifyMusicVideoDiagnosticSink,
  type SpotifyMusicVideoProvider,
  type VideoProviderTrace,
  type YoutubeSearchTrace,
} from "./spotifyMusicVideoDiagnostics";
import { isSafeHttpUrl } from "./types";
import { searchYoutubeTrack } from "./youtube";

/** Existing format gate, intentionally unchanged. Box inspection is diagnostic-only. */
export function isMp4VideoBuffer(buffer: Buffer): boolean {
  return buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp";
}

export function isStaleTelegramVideoFileId(error: unknown): boolean {
  return error instanceof GrammyError && error.error_code === 400 &&
    /wrong (?:remote )?file identifier|file_id invalid|file identifier.*invalid/i.test(error.description);
}

/**
 * Resolve all four existing providers concurrently and download candidates in
 * the original provider/dedup order. Diagnostics observes this algorithm; it
 * does not rank, filter or choose candidates itself.
 */
export async function downloadYoutubeMusicVideo(
  videoId: string,
  youtubeUrl: string,
  diagnostics?: SpotifyMusicVideoDiagnostics
): Promise<Buffer | null> {
  const providers: Array<{
    name: SpotifyMusicVideoProvider;
    resolve: (observer?: (trace: VideoProviderTrace) => void) => Promise<string | null>;
  }> = [
    { name: "youtube-progressive", resolve: (observer) => fetchYoutubeProgressiveVideoUrl(videoId, observer) },
    { name: "oceansaver", resolve: (observer) => fetchOceanSaverVideoUrl(youtubeUrl, observer) },
    { name: "savetube", resolve: (observer) => fetchSaveTubeVideoUrl(youtubeUrl, observer) },
    { name: "cobalt", resolve: (observer) => fetchCobaltVideoUrl(youtubeUrl, observer) },
  ];
  const executions = providers.map((provider) => ({
    provider,
    startedAt: Date.now(),
    finishedAt: undefined as number | undefined,
    trace: undefined as VideoProviderTrace | undefined,
  }));
  const resolved = await Promise.allSettled(executions.map((execution) =>
    execution.provider.resolve((trace) => { execution.trace = trace; }).finally(() => {
      execution.finishedAt = Date.now();
    })
  ));

  const candidates: { url: string; provider: SpotifyMusicVideoProvider }[] = [];
  const seen = new Set<string>();
  const diagnosticRecords: Parameters<SpotifyMusicVideoDiagnostics["recordProviderResolutions"]>[0] = [];
  resolved.forEach((result, index) => {
    const execution = executions[index];
    const rawUrl = result.status === "fulfilled" ? result.value : null;
    const urlValid = isSafeHttpUrl(rawUrl);
    const duplicateUrl = Boolean(urlValid && rawUrl && seen.has(rawUrl));
    let candidateRank: number | null = null;
    if (urlValid && rawUrl && !seen.has(rawUrl)) {
      seen.add(rawUrl);
      candidates.push({ url: rawUrl, provider: execution.provider.name });
      candidateRank = candidates.length - 1;
    }
    const trace = rawUrl && !urlValid
      ? { ...(execution.trace ?? { attempts: [] }), sawInvalidOutputUrl: true }
      : execution.trace;
    diagnosticRecords.push({
      provider: execution.provider.name,
      result: urlValid ? rawUrl : null,
      elapsedMs: Math.max(0, (execution.finishedAt ?? Date.now()) - execution.startedAt),
      trace,
      thrown: result.status === "rejected" ? result.reason : undefined,
      selectedForDownload: candidateRank !== null,
      candidateRank,
      duplicateUrl,
    });
  });
  diagnostics?.recordProviderResolutions(diagnosticRecords);

  let lastSizeError: UserError | null = null;
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    const attempt = index + 1;
    diagnostics?.enterStage("video_download");
    const startedAt = Date.now();
    const trace: MediaDownloadTrace = {
      httpStatus: null,
      contentType: null,
      declaredBytes: null,
      receivedBytes: 0,
      failureReason: null,
    };
    const observer: DownloadMediaItemObserver = {
      onResponse: (response) => {
        trace.httpStatus = response.httpStatus;
        trace.contentType = response.contentType;
        trace.declaredBytes = response.declaredBytes;
      },
      onFailure: (failure) => {
        trace.httpStatus = failure.httpStatus;
        trace.contentType = failure.contentType;
        trace.declaredBytes = failure.declaredBytes;
        trace.receivedBytes = failure.receivedBytes;
        trace.failureReason = failure.failureReason;
        trace.cause = failure.cause;
      },
    };

    let media: Awaited<ReturnType<typeof downloadMediaItem>>;
    try {
      media = await downloadMediaItem(
        { type: "video", url: candidate.url },
        AbortSignal.timeout(15_000),
        observer
      );
      diagnostics?.recordVideoDownload({
        provider: candidate.provider,
        attempt,
        startedAt,
        media,
        trace,
      });
    } catch (error) {
      diagnostics?.recordVideoDownload({
        provider: candidate.provider,
        attempt,
        startedAt,
        trace,
        thrown: error,
      });
      if (error instanceof UserError) lastSizeError = error;
      continue;
    }

    diagnostics?.enterStage("mp4_validation");
    const validationStartedAt = Date.now();
    const inspection = inspectMp4VideoBuffer(media.buffer);
    diagnostics?.recordMp4Validation({
      provider: candidate.provider,
      attempt,
      startedAt: validationStartedAt,
      fileSizeBytes: media.size,
      inspection,
    });
    if (!isMp4VideoBuffer(media.buffer)) continue;
    return media.buffer;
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
  const status = await ctx.reply("🔎 دارم موزیک ویدیوش رو از یوتیوب پیدا می‌کنم…", reply).catch(() => null);
  const updateStatus = async (text: string) => {
    if (status && ctx.chat) {
      try { await ctx.api.editMessageText(ctx.chat.id, status.message_id, text); return; } catch { /* status may have been deleted */ }
    }
    await ctx.reply(text, reply).catch(() => {});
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
    const cachedFileId = await lookupYoutubeMusicVideoFile(
      trackId,
      (trace) => diagnostics.recordCache(cacheStartedAt, trace)
    );
    if (cachedFileId) {
      diagnostics.enterStage("telegram_upload");
      const uploadStartedAt = Date.now();
      try {
        const sent = await ctx.replyWithVideo(cachedFileId, {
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
    const query = `${track.artist} ${track.title} official music video`;
    const searchStartedAt = Date.now();
    let searchTrace: YoutubeSearchTrace | undefined;
    let video: Awaited<ReturnType<typeof searchYoutubeTrack>>;
    try {
      video = await searchYoutubeTrack(query, {
        expectedTitle: track.title,
        expectedArtist: track.artist,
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
      await updateStatus("موزیک ویدیوی این آهنگ رو توی یوتیوب پیدا نکردم.");
      return;
    }

    diagnostics.enterStage("provider_resolution");
    const youtubeUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(video.youtubeId)}`;
    let videoBuffer: Buffer | null;
    try {
      videoBuffer = await downloadYoutubeMusicVideo(video.youtubeId, youtubeUrl, diagnostics);
    } catch (error) {
      if (error instanceof UserError) diagnostics.fail("video_download", "file_too_large");
      else diagnostics.failFromError(error);
      throw error;
    }
    if (!videoBuffer) {
      const failure = diagnostics.deriveDownloadFailure();
      diagnostics.fail(failure.stage, failure.reason);
      await updateStatus("نتونستم فایل موزیک‌ویدیو رو از یوتیوب دریافت کنم؛ بعداً دوباره امتحان کن.");
      return;
    }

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
