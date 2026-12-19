import {
  lookupMusicByQueryAlias,
  lookupMusicCache,
  invalidateMusicCache,
} from "./cache";
import { buildPersianSearchQueries, searchPersianMp3 } from "./persian";
import {
  enrichTrackMetadata,
  fetchYoutubeOembed,
  fetchYoutubePageMeta,
  pickBestSpotifyTrack,
  resolveDirectCatalogAudio,
  resolveMultiProviderAudio,
  resolveSoundCloudLinkTrack,
  resolveSpotifyLinkMeta,
  resolveTrackFromLyricsLrclib,
  searchDirectCatalogFallback,
  searchSpotifyTracks,
  type MusicMetaEnrichment,
  type SpotifyTrackRef,
} from "./providers";
import { identifyFromFilenameHint, identifyWithShazam } from "./shazam";
import {
  buildTrackCacheKey,
  classifyUserInput,
  cleanTrackQuery,
  isGenericMusicArtist,
  isDurationWithinTolerance,
  isLikelyInstrumental,
  isLikelyPersianTrack,
  isPersianText,
  normalizeMusicText,
  parseArtistAndTitle,
  parseMusicLink,
  resolveLatinArtistAlias,
  type CachedMusicEntry,
  type IdentifiedTrack,
  type ParsedMusicLink,
  type SourcedMp3,
} from "./types";
import {
  emitMusicEvent,
  emitMusicFailure,
  emitProviderOutcome,
  withinMusicScope,
} from "./musicDiagnostics";
import {
  classifyFetchError,
  type DiagnosticAttempt,
} from "./spotifyMusicVideoDiagnostics";
import { searchYoutubeTrack } from "./youtube";
import { isStrictMatchEnabled } from "./qualityProbe";

export type MusicResolution =
  | { kind: "cache-hit"; entry: CachedMusicEntry; rawQuery?: string }
  | {
      kind: "sourced";
      track: IdentifiedTrack;
      mp3: SourcedMp3;
      fallbacks?: SourcedMp3[];
      rawQuery?: string;
      /** شناسایی از LRCLIB آمده؛ ثبت alias برای کوئری شعری مجاز است (W-07) */
      allowLyricAlias?: boolean;
    }
  | {
      kind: "unsupported_playlist";
      provider: string;
      rawQuery?: string;
    }
  | {
      kind: "not-found";
      reason: "shazam_no_match" | "track_not_found" | "mp3_not_found" | "timeout";
      track?: IdentifiedTrack;
    };

/** Apply the same artist/title gate to cache and fallback candidates. */
export function matchesRequestedTrack(
  candidate: { artist?: string | null; title?: string | null; durationSec?: number | null },
  expected: { artist: string; title: string; durationSec?: number }
): boolean {
  if (!candidate.artist || !candidate.title || candidate.artist === "Unknown Artist") return false;
  if (expected.durationSec && typeof candidate.durationSec === "number") {
    // گام ۴ (MUSIC_MATCH_STRICT + on): ۱۵ثانیه/۱۰٪ به‌جای ۳۰ثانیه/۲۰٪ — اختلاف
    //‌های long-tail (ریمیکس/رادیو ادیت/نسخهٔ کامل) رد می‌شوند. هشدار FP: نسخه‌های
    // فارسی با اینترو/آوتروی ±۳۰–۶۰ثانیه‌ای ممکن است false-reject شوند.
    const strict = isStrictMatchEnabled();
    const withinTolerance = isDurationWithinTolerance(
      candidate.durationSec,
      expected.durationSec,
      strict ? 15 : 30,
      strict ? 0.10 : 0.20
    );
    if (!withinTolerance) return false;
  }
  return !!pickBestSpotifyTrack(
    [{
      spotifyId: "candidate",
      spotifyUrl: "",
      artist: candidate.artist,
      title: candidate.title,
      durationSec: candidate.durationSec ?? undefined,
    }],
    { artist: expected.artist, title: expected.title }
  );
}

function expectedIdentityOf(track: Pick<IdentifiedTrack, "artist" | "title" | "durationSec">) {
  return { artist: track.artist, title: track.title, durationSec: track.durationSec };
}

function cachedEntryMatchesLockedTrack(
  entry: CachedMusicEntry,
  track: IdentifiedTrack
): boolean {
  if (track.spotifyId && entry.spotifyId && track.spotifyId !== entry.spotifyId) return false;
  return matchesRequestedTrack(entry, {
    artist: track.artist,
    title: track.title,
    durationSec: track.durationSec,
  });
}

async function lookupCachedTrackByYoutubeId(
  track: IdentifiedTrack
): Promise<CachedMusicEntry | null> {
  if (!track.youtubeId) return null;
  const cached = await lookupMusicCache({
    youtubeId: track.youtubeId,
    expectedDurationSec: track.durationSec,
    expectedIdentity: expectedIdentityOf(track),
  });
  return cached && cachedEntryMatchesLockedTrack(cached, track) ? cached : null;
}

/** سقف زمانی کل فرآیند resolve (I-01)؛ با AbortController + race اعمال می‌شود */
export const MUSIC_RESOLVE_DEADLINE_MS = 28_000;
const MAX_REASONABLE_MUSIC_DURATION_SEC = 15 * 60;

function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  deadlineMs: number,
  fallback: () => T
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadlinePromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(fallback());
    }, deadlineMs);
  });
  return Promise.race([work(controller.signal), deadlinePromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** غنی‌سازی متادیتا نباید تحویل را منتظر بگذارد؛ فقط تا grace کوتاه صبر می‌کنیم */
function settleEnrichmentBriefly(
  promise: Promise<MusicMetaEnrichment | null>,
  graceMs = 1200
): Promise<MusicMetaEnrichment | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), graceMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * تلفیق غنی‌سازی تزئینی (iTunes/Deezer): فقط تاریخ انتشار و کاورها را تکمیل می‌کند.
 * هویت نهاییِ قفل‌شده (artist/title/cacheKey) هیچ‌وقت پس از منبع‌یابی بازنویسی نمی‌شود.
 */
export function applyMetadataEnrichment(
  track: IdentifiedTrack,
  enrichment: MusicMetaEnrichment | null | undefined
): IdentifiedTrack {
  if (!enrichment) return track;
  const out: IdentifiedTrack = { ...track };

  if (enrichment.releaseDate && (enrichment.matched || !out.releaseDate)) {
    out.releaseDate = enrichment.releaseDate;
  }
  if (enrichment.coverUrl && (!out.coverUrl || enrichment.matched)) {
    out.coverUrl = enrichment.coverUrl;
  }
  if (enrichment.coverThumbUrl && (!out.coverThumbUrl || enrichment.matched)) {
    out.coverThumbUrl = enrichment.coverThumbUrl;
  }

  return out;
}

/** اجرای غنی‌سازی همزمان با منبع‌یابی MP3 (بدون بلوکه کردن مسیر) */
function startMetadataEnrichment(
  track: IdentifiedTrack,
  rawQuery?: string
): Promise<MusicMetaEnrichment | null> {
  return enrichTrackMetadata({
    artist: track.artist,
    title: track.title,
    durationSec: track.durationSec,
    rawQuery,
  }).catch((err) => {
    console.warn(
      "music metadata enrichment skipped:",
      err instanceof Error ? err.message : "unknown"
    );
    emitMusicFailure({
      event: "music_metadata",
      stage: "metadata_enrichment",
      error: err,
      failureReason: "metadata_enrichment_failed",
      details: { operation: "enrich_track_metadata" },
    });
    return null;
  });
}

export async function sourceMp3ForTrack(
  track: IdentifiedTrack,
  options: {
    rawQuery?: string;
    preferPersian?: boolean;
    instrumental?: boolean;
    signal?: AbortSignal;
  }
): Promise<{ mp3: SourcedMp3; fallbacks?: SourcedMp3[]; track: IdentifiedTrack } | null> {
  return withinMusicScope(async () => {
  const startedAt = Date.now();
  const emitStage = (
    status: "success" | "failure" | "empty" | "skipped",
    failureReason: string | null,
    extra: Record<string, unknown> = {}
  ) =>
    emitMusicEvent({
      event: "music_resolve",
      stage: "source_mp3",
      status,
      failureReason,
      startedAt,
      details: {
        operation: "sourceMp3ForTrack",
        preferredPersian: Boolean(options.preferPersian ?? track.isPersian),
        instrumental: Boolean(options.instrumental),
        hasYoutubeUrl: Boolean(track.youtubeUrl),
        ...extra,
      },
    });
  const { rawQuery, instrumental = false } = options;
  const preferPersian =
    options.preferPersian ??
    (track.isPersian || isLikelyPersianTrack(track.artist, track.title, rawQuery));

  let resolvedTrack = track;

  // گام ۱ (ترتیب مرجع): کاتالوگ مستقیم ساندکلاد/جیوساون — موازی با جستجوی یوتیوب.
  // اگر youtubeUrl نداریم هر دو هم‌زمان اجرا می‌شوند و هیت کاتالوگ برنده است؛
  // اگر youtubeUrl داریم، resolveMultiProviderAudio خودش ساندکلاد را اول می‌آورد.
  if (!resolvedTrack.youtubeUrl) {
    const ytQuery =
      cleanTrackQuery(track.artist, track.title) ||
      `${track.artist !== "Unknown Artist" ? track.artist : ""} ${track.title}`.trim();
    const [catalogHit, ytTrack] = await Promise.all([
      resolveDirectCatalogAudio(track, rawQuery).catch((error: unknown) => {
        const safe = classifyFetchError(error);
        emitMusicEvent({
          event: "music_resolve",
          stage: "catalog_lookup",
          status: "failure",
          failureReason: safe.failureReason,
          startedAt,
          details: { operation: "resolveDirectCatalogAudio", ...safe },
        });
        return null;
      }),
      ytQuery
        ? searchYoutubeTrack(ytQuery, {
            signal: options.signal,
            expectedTitle: track.title,
            expectedArtist: track.artist,
            identifiedByShazam: track.identifiedBy === "shazam",
            expectedDurationSec: track.durationSec,
          }).catch((error: unknown) => {
            const safe = classifyFetchError(error);
            emitMusicEvent({
              event: "music_resolve",
              stage: "youtube_search",
              status: "failure",
              failureReason: safe.failureReason,
              startedAt,
              details: { operation: "searchYoutubeTrack", ...safe },
            });
            return null;
          })
        : Promise.resolve(null),
    ]);
    if (catalogHit) {
      emitStage("success", null, {
        selectedStage: "direct_catalog",
        source: catalogHit.primary.source,
        qualityLabel: catalogHit.primary.qualityLabel ?? null,
        fileExtension: catalogHit.primary.fileExtension ?? null,
        fallbackCount: catalogHit.fallbacks.length,
      });
      return {
        mp3: catalogHit.primary,
        fallbacks: catalogHit.fallbacks,
        track: {
          ...track,
          durationSec: track.durationSec,
          coverUrl: track.coverUrl ?? catalogHit.primary.coverUrl,
          coverThumbUrl: track.coverThumbUrl ?? catalogHit.primary.coverThumbUrl,
          releaseDate: track.releaseDate ?? catalogHit.primary.releaseDate,
        },
      };
    }
    if (ytTrack) {
      resolvedTrack = {
        ...track,
        youtubeId: ytTrack.youtubeId,
        youtubeUrl: ytTrack.youtubeUrl,
        durationSec: track.durationSec,
        coverUrl: track.coverUrl ?? ytTrack.coverUrl,
      };
    }
  }

  // Ordinary YouTube video converters (including Cobalt) are intentionally not
  // invoked here. Audio may come from SoundCloud or a validated YouTube Music item.

  // گام ۳: موتور چندمنبعی با مسابقهٔ سرعت (ساندکلاد/جیوساون اول، بعد کانورتورهای یوتیوب)
  const multiHit = await resolveMultiProviderAudio(resolvedTrack, {
    rawQuery,
    instrumental,
  });
  if (multiHit) {
    emitStage("success", null, {
      selectedStage: "multi_provider",
      source: multiHit.primary.source,
      qualityLabel: multiHit.primary.qualityLabel ?? null,
      fileExtension: multiHit.primary.fileExtension ?? null,
      fallbackCount: multiHit.fallbacks.length,
    });
    return {
      mp3: multiHit.primary,
      fallbacks: multiHit.fallbacks,
      track: {
        ...resolvedTrack,
        durationSec: resolvedTrack.durationSec,
        coverUrl: resolvedTrack.coverUrl ?? multiHit.primary.coverUrl,
        coverThumbUrl: resolvedTrack.coverThumbUrl ?? multiHit.primary.coverThumbUrl,
        releaseDate: resolvedTrack.releaseDate ?? multiHit.primary.releaseDate,
      },
    };
  }

  // گام ۴ (آخرین مرجع): سایت‌های ایرانی با MP3 مستقیم 320kbps
  if (preferPersian && !instrumental && track.identifiedBy !== "shazam") {
    const persianQueries = buildPersianSearchQueries({
      artist: track.artist,
      title: track.title,
      rawQuery,
    });

    if (persianQueries.length > 0) {
      const persianHit = await searchPersianMp3(persianQueries).catch((error: unknown) => {
        const safe = classifyFetchError(error);
        emitMusicEvent({
          event: "music_resolve",
          stage: "persian_search",
          status: "failure",
          failureReason: safe.failureReason,
          startedAt,
          details: { operation: "searchPersianMp3", ...safe },
        });
        return null;
      });
      if (
        persianHit &&
        matchesRequestedTrack(persianHit, {
          artist: track.artist,
          title: track.title,
          durationSec: track.durationSec,
        })
      ) {
        emitStage("success", null, {
          selectedStage: "persian_sites",
          source: persianHit.source,
          qualityLabel: persianHit.qualityLabel ?? null,
          fileExtension: persianHit.fileExtension ?? null,
        });
        return {
          mp3: persianHit,
          track: {
            ...track,
            isPersian: true,
            title: track.title,
            artist: track.artist,
            coverUrl: track.coverUrl || persianHit.coverUrl,
            coverThumbUrl: track.coverThumbUrl ?? persianHit.coverThumbUrl,
            releaseDate: track.releaseDate ?? persianHit.releaseDate,
          },
        };
      }
    }
  }

  emitStage("empty", "mp3_not_sourced", {
    selectedStage: null,
    persianQueries: 0,
  });
  return null;
  });
}

async function resolveMusicFromLink(
  link: ParsedMusicLink,
  bypassCache: boolean,
  signal?: AbortSignal
): Promise<MusicResolution> {
  if (link.kind === "unsupported_playlist" || link.kind === "spotify_artist") {
    return {
      kind: "unsupported_playlist",
      provider: link.kind === "spotify_artist" ? "spotify" : link.provider,
      rawQuery: link.url,
    };
  }

  // URLs are not text aliases. Provider-specific lookups below use canonical IDs
  // or resolved track identity instead of a many-to-one hash of the URL string.
  // 1) YouTube & YouTube Music
  if (link.kind === "youtube") {
    const isYoutubeMusicUrl = (() => {
      try { return new URL(link.originalUrl).hostname.toLowerCase() === "music.youtube.com"; }
      catch { return false; }
    })();
    if (!bypassCache) {
      const ytCacheHit = await lookupMusicCache({
        youtubeId: link.videoId,
        rawQuery: link.url,
      });
      const allowedCachedSource = ytCacheHit && (
        ytCacheHit.source === "soundcloud" ||
        (isYoutubeMusicUrl && ytCacheHit.source === "youtube-music")
      );
      if (ytCacheHit && allowedCachedSource) return { kind: "cache-hit", entry: ytCacheHit, rawQuery: link.url };
      if (ytCacheHit) await invalidateMusicCache(ytCacheHit.cacheKey, ytCacheHit.youtubeId, link.url);
    }

    // Metadata belongs to the linked item, but ordinary YouTube video audio is
    // never a permitted source. YouTube Music links are marked separately below.: oEmbed رسمی ← oEmbed جایگزین/تگ‌های صفحه.
    // هرگز videoId به‌عنوان کوئری متنی سرچ نمی‌شود (W-09).
    const oembed = await fetchYoutubeOembed(link.videoId);
    const pageMeta = oembed
      ? null
      : await fetchYoutubePageMeta(link.videoId).catch((error: unknown) => {
          const safe = classifyFetchError(error);
          emitMusicEvent({
            event: "music_metadata",
            stage: "metadata_lookup",
            status: "failure",
            failureReason: safe.failureReason,
            details: { operation: "fetchYoutubePageMeta", ...safe },
          });
          return null;
        });
    const meta = oembed ?? pageMeta;

    const title = meta?.title || `Track ${link.videoId}`;
    const artist = meta?.artist || "Unknown Artist";
    const track: IdentifiedTrack = {
      title,
      artist,
      cacheKey: buildTrackCacheKey(artist, title, link.videoId),
      isPersian: isLikelyPersianTrack(artist, title),
      youtubeId: link.videoId,
      youtubeUrl: link.url,
      youtubeMusicTrack: isYoutubeMusicUrl,
      coverUrl: meta?.thumbnailUrl,
      identifiedBy: "youtube",
    };

    if (!bypassCache) {
      const cached = await lookupMusicCache({
        cacheKey: track.cacheKey,
        youtubeId: track.youtubeId,
        rawQuery: link.url,
        expectedIdentity: expectedIdentityOf(track),
      });
      if (cached) return { kind: "cache-hit", entry: cached, rawQuery: link.url };
    }

    const cleanHint = cleanTrackQuery(track.artist, track.title);
    const enrichPromise = startMetadataEnrichment(track, cleanHint || undefined);
    const sourced = await sourceMp3ForTrack(track, {
      rawQuery: cleanHint || undefined,
      preferPersian: track.isPersian,
      instrumental: isLikelyInstrumental(`${track.artist} ${track.title}`),
      signal,
    });

    if (!sourced) {
      return {
        kind: "not-found",
        reason: "mp3_not_found",
        track: applyMetadataEnrichment(track, await settleEnrichmentBriefly(enrichPromise)),
      };
    }

    return {
      kind: "sourced",
      track: applyMetadataEnrichment(sourced.track, await settleEnrichmentBriefly(enrichPromise)),
      mp3: sourced.mp3,
      fallbacks: sourced.fallbacks,
      rawQuery: link.url,
    };
  }

  // 2) Spotify (open.spotify.com/track/..., /intl-xx/track/..., spotify.link/...)
  if (link.kind === "spotify") {
    // A canonical Spotify track ID is enough to hit its deterministic cache key;
    // do this before oEmbed/metadata fetches so repeat links need no network.
    if (!bypassCache && link.trackId) {
      const spotifyCacheKey = buildTrackCacheKey("", "", undefined, link.trackId);
      const idHit = await lookupMusicCache({
        cacheKey: spotifyCacheKey,
        spotifyId: link.trackId,
      });
      if (idHit) return { kind: "cache-hit", entry: idHit, rawQuery: link.url };
    }

    const spotifyTrack = await resolveSpotifyLinkMeta(link);
    if (!spotifyTrack) {
      return { kind: "not-found", reason: "track_not_found" };
    }

    if (!bypassCache) {
      const cached = await lookupMusicCache({
        cacheKey: spotifyTrack.cacheKey,
        spotifyId: spotifyTrack.spotifyId,
        expectedDurationSec: spotifyTrack.durationSec,
        rawQuery: link.url,
        expectedIdentity: expectedIdentityOf(spotifyTrack),
      });
      if (cached) return { kind: "cache-hit", entry: cached, rawQuery: link.url };
    }

    const searchHint = cleanTrackQuery(spotifyTrack.artist, spotifyTrack.title);
    let enrichedTrack = spotifyTrack;
    if (searchHint) {
      const ytMatch = await searchYoutubeTrack(searchHint, {
        signal,
        expectedTitle: spotifyTrack.title,
        expectedArtist: spotifyTrack.artist,
        expectedDurationSec: spotifyTrack.durationSec,
      }).catch((error: unknown) => {
        const safe = classifyFetchError(error, signal);
        emitMusicEvent({
          event: "music_resolve",
          stage: "youtube_search",
          status: "failure",
          failureReason: safe.failureReason,
          details: { operation: "searchYoutubeTrack", ...safe },
        });
        return null;
      });
      if (ytMatch) {
        enrichedTrack = {
          ...spotifyTrack,
          youtubeId: ytMatch.youtubeId,
          youtubeUrl: ytMatch.youtubeUrl,
          youtubeMusicTrack: ytMatch.youtubeMusicTrack,
          durationSec: spotifyTrack.durationSec,
          coverUrl: spotifyTrack.coverUrl ?? ytMatch.coverUrl,
        };
        if (!bypassCache && enrichedTrack.youtubeId) {
          const exactYtHit = await lookupMusicCache({
            cacheKey: enrichedTrack.cacheKey,
            youtubeId: enrichedTrack.youtubeId,
            spotifyId: spotifyTrack.spotifyId,
            expectedDurationSec: spotifyTrack.durationSec,
            rawQuery: link.url,
            expectedIdentity: expectedIdentityOf(spotifyTrack),
          });
          const ytHit = exactYtHit ?? await lookupCachedTrackByYoutubeId(enrichedTrack);
          if (ytHit) return { kind: "cache-hit", entry: ytHit, rawQuery: link.url };
        }
      }
    }

    // اسپاتیفای معمولاً تاریخ انتشار را در متادیتای خودش دارد؛ غنی‌سازی فقط در صورت نیاز اجرا می‌شود
    const enrichPromise =
      enrichedTrack.releaseDate && (enrichedTrack.coverUrl || enrichedTrack.coverThumbUrl)
        ? Promise.resolve(null)
        : startMetadataEnrichment(enrichedTrack, searchHint || undefined);

    const sourced = await sourceMp3ForTrack(enrichedTrack, {
      rawQuery: searchHint || undefined,
      preferPersian: enrichedTrack.isPersian,
      instrumental: isLikelyInstrumental(`${enrichedTrack.artist} ${enrichedTrack.title}`),
      signal,
    });

    if (!sourced) {
      return {
        kind: "not-found",
        reason: "mp3_not_found",
        track: applyMetadataEnrichment(enrichedTrack, await settleEnrichmentBriefly(enrichPromise)),
      };
    }

    return {
      kind: "sourced",
      track: applyMetadataEnrichment(sourced.track, await settleEnrichmentBriefly(enrichPromise)),
      mp3: sourced.mp3,
      fallbacks: sourced.fallbacks,
      rawQuery: link.url,
    };
  }

  // 3) SoundCloud (soundcloud.com/<artist>/<track>, on.soundcloud.com/...)
  const scResolved = await resolveSoundCloudLinkTrack(link);
  if (!scResolved) {
    return { kind: "not-found", reason: "track_not_found" };
  }

  const cacheAlias = scResolved.canonicalUrl || link.url;
  if (!bypassCache) {
    const cached = await lookupMusicCache({
      cacheKey: scResolved.track.cacheKey,
      expectedDurationSec: scResolved.track.durationSec,
      rawQuery: cacheAlias,
      expectedIdentity: expectedIdentityOf(scResolved.track),
    });
    if (cached) return { kind: "cache-hit", entry: cached, rawQuery: cacheAlias };
  }

  const searchHint = cleanTrackQuery(scResolved.track.artist, scResolved.track.title);
  const scEnrichPromise =
    scResolved.track.releaseDate && (scResolved.track.coverUrl || scResolved.track.coverThumbUrl)
      ? Promise.resolve<MusicMetaEnrichment | null>(null)
      : startMetadataEnrichment(scResolved.track, searchHint || undefined);

  if (scResolved.mp3) {
    const mergedTrack: IdentifiedTrack = {
      ...scResolved.track,
      releaseDate: scResolved.track.releaseDate ?? scResolved.mp3.releaseDate,
      coverUrl: scResolved.track.coverUrl ?? scResolved.mp3.coverUrl,
      coverThumbUrl: scResolved.track.coverThumbUrl ?? scResolved.mp3.coverThumbUrl,
    };
    return {
      kind: "sourced",
      track: applyMetadataEnrichment(mergedTrack, await settleEnrichmentBriefly(scEnrichPromise)),
      mp3: scResolved.mp3,
      rawQuery: cacheAlias,
    };
  }

  const sourced = await sourceMp3ForTrack(scResolved.track, {
    rawQuery: searchHint || undefined,
    preferPersian: scResolved.track.isPersian,
    instrumental: isLikelyInstrumental(`${scResolved.track.artist} ${scResolved.track.title}`),
    signal,
  });

  if (!sourced) {
    return {
      kind: "not-found",
      reason: "mp3_not_found",
      track: applyMetadataEnrichment(scResolved.track, await settleEnrichmentBriefly(scEnrichPromise)),
    };
  }

  return {
    kind: "sourced",
    track: applyMetadataEnrichment(sourced.track, await settleEnrichmentBriefly(scEnrichPromise)),
    mp3: sourced.mp3,
    fallbacks: sourced.fallbacks,
    rawQuery: cacheAlias,
  };
}

export async function resolveMusicFromText(
  rawQuery: string,
  options?: { bypassCache?: boolean; deadlineMs?: number }
): Promise<MusicResolution> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const resolution = await withDeadline(
      (signal) => resolveMusicFromTextInternal(rawQuery, options, signal),
      options?.deadlineMs ?? MUSIC_RESOLVE_DEADLINE_MS,
      () => ({ kind: "not-found", reason: "timeout" }) as MusicResolution
    );
    summarizeResolution(resolution, startedAt, "resolveMusicFromText", Boolean(options?.bypassCache));
    return resolution;
  });
}

/** One terminal event per resolution so failed resolutions never vanish from logs. */
function summarizeResolution(
  resolution: MusicResolution,
  startedAt: number,
  operation: string,
  bypassCache: boolean
): void {
  const status =
    resolution.kind === "sourced" || resolution.kind === "cache-hit"
      ? "success"
      : resolution.kind === "unsupported_playlist"
        ? "skipped"
        : resolution.reason === "timeout"
          ? "failure"
          : "empty";
  const failureReason =
    resolution.kind === "not-found"
      ? resolution.reason
      : resolution.kind === "unsupported_playlist"
        ? "unsupported_playlist"
        : null;
  emitMusicEvent({
    event: "music_resolve",
    stage: "resolve_result",
    status,
    failureReason,
    startedAt,
    details: {
      operation,
      resolutionKind: resolution.kind,
      bypassCache,
      identifiedBy: resolution.kind === "sourced" ? resolution.track.identifiedBy : null,
      source: resolution.kind === "sourced" ? resolution.mp3.source : resolution.kind === "cache-hit" ? resolution.entry.source : null,
      fallbackCount: resolution.kind === "sourced" ? resolution.fallbacks?.length ?? 0 : 0,
    },
  });
}

async function resolveMusicFromTextInternal(
  rawQuery: string,
  options: { bypassCache?: boolean } | undefined,
  signal?: AbortSignal
): Promise<MusicResolution> {
  const bypassCache = Boolean(options?.bypassCache);

  // Detect YouTube / YouTube Music / Spotify / SoundCloud links first
  const musicLink = parseMusicLink(rawQuery);
  if (musicLink) {
    if (musicLink.kind === "spotify_artist") {
      return { kind: "unsupported_playlist", provider: "spotify", rawQuery };
    }
    if (musicLink.kind === "unsupported_playlist") {
      return {
        kind: "unsupported_playlist",
        provider: musicLink.provider,
        rawQuery,
      };
    }
    return await resolveMusicFromLink(musicLink, bypassCache, signal);
  }

  // طبقه‌بندی واحد روی متن خام (قبل از نرمال‌سازی مخرب) + کوئری پاک از نویز جستجو
  const classification = classifyUserInput(rawQuery);
  const query = classification.cleanQuery || normalizeMusicText(rawQuery);
  if (!query) return { kind: "not-found", reason: "track_not_found" };

  const persianQuery = classification.isPersian;
  const instrumental =
    classification.kind === "instrumental" || isLikelyInstrumental(query);
  const lyrics = classification.kind === "lyrics";
  const parsedQuery = parseArtistAndTitle(query);
  const requested = parsedQuery.artist !== "Unknown Artist" ? parsedQuery : null;
  const expectedRequest = requested ? {
    artist: resolveLatinArtistAlias(requested.artist) || requested.artist,
    title: requested.title,
  } : null;

  // Fast pre-check: Query alias & exact track key in Redis/Supabase.
  // خواندن alias برای ورودی شعری هم بسته است تا aliasهای مسمومِ ذخیره‌شده قبل از
  // گاردِ ذخیره (W-07) بازیابی نشوند؛ شعر از LRCLIB + کلید ترک شناسایی می‌شود.
  if (!bypassCache && !lyrics) {
    const expectedCacheIdentity = expectedRequest
      ? { artist: expectedRequest.artist, title: expectedRequest.title }
      : undefined;
    const aliasHit = await lookupMusicByQueryAlias(query, expectedCacheIdentity);
    if (aliasHit && (!expectedRequest || matchesRequestedTrack(aliasHit, expectedRequest))) return { kind: "cache-hit", entry: aliasHit, rawQuery: query };

    const quickKey = buildTrackCacheKey("", query);
    const quickHit = await lookupMusicCache({
      cacheKey: quickKey,
      rawQuery: query,
      expectedIdentity: expectedCacheIdentity,
    });
    if (quickHit && (!expectedRequest || matchesRequestedTrack(quickHit, expectedRequest))) return { kind: "cache-hit", entry: quickHit, rawQuery: query };
  }

  // گام ۰ (شعر): شناسایی قطعی از LRCLIB روی متن شعر، قبل از حدس یوتیوب
  if (lyrics) {
    const lrTrack = await resolveTrackFromLyricsLrclib(classification.cleanQuery).catch(
      (error: unknown) => {
        const safe = classifyFetchError(error);
        emitMusicEvent({
          event: "music_resolve",
          stage: "lyrics_lookup",
          status: "failure",
          failureReason: safe.failureReason,
          details: { operation: "resolveTrackFromLyricsLrclib", ...safe },
        });
        return null;
      }
    );
    if (lrTrack) {
      if (!bypassCache) {
        const cached = await lookupMusicCache({
          cacheKey: lrTrack.cacheKey,
          expectedDurationSec: lrTrack.durationSec,
          rawQuery: query,
          expectedIdentity: expectedIdentityOf(lrTrack),
        });
        if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
      }
      const enrichPromise = startMetadataEnrichment(lrTrack, query);
      const sourced = await sourceMp3ForTrack(lrTrack, {
        rawQuery: query,
        preferPersian: persianQuery || lrTrack.isPersian,
        instrumental: false,
        signal,
      });
      if (sourced) {
        return {
          kind: "sourced",
          track: applyMetadataEnrichment(sourced.track, await settleEnrichmentBriefly(enrichPromise)),
          mp3: sourced.mp3,
          fallbacks: sourced.fallbacks,
          rawQuery: query,
          allowLyricAlias: true,
        };
      }
      return { kind: "not-found", reason: "mp3_not_found", track: lrTrack };
    }
    return { kind: "not-found", reason: "track_not_found" };
  }

  // گام ۱ (متن غیرشعری): شناسایی از اسپاتیفای — مرجع اصلی متادیتا طبق ترتیب کاربر.
  // عنوان و خوانندهٔ دقیق از اسپاتیفای می‌آید تا آهنگ اشتباهِ هم‌خواننده انتخاب نشود.
  if (!lyrics) {
    const spExpected = expectedRequest || { rawQuery: query };
    const spCandidates = await searchSpotifyTracks(query).catch((error: unknown) => {
      const safe = classifyFetchError(error);
      emitMusicEvent({
        event: "music_resolve",
        stage: "spotify_search",
        status: "failure",
        failureReason: safe.failureReason,
        details: { operation: "searchSpotifyTracks", ...safe },
      });
      return [];
    });
    let spBest = pickBestSpotifyTrack(spCandidates, spExpected);
    const artistAlias = requested ? resolveLatinArtistAlias(requested.artist) : resolveLatinArtistAlias(query);
    if (!spBest && artistAlias) {
      const aliasQuery = requested ? `${artistAlias} ${requested.title}` : artistAlias;
      const aliasExpected = expectedRequest || { rawQuery: aliasQuery };
      spBest = pickBestSpotifyTrack(await searchSpotifyTracks(aliasQuery).catch((error: unknown) => {
        const safe = classifyFetchError(error);
        emitMusicEvent({
          event: "music_resolve",
          stage: "spotify_search",
          status: "failure",
          failureReason: safe.failureReason,
          details: { operation: "searchSpotifyTracks", aliasQuery: true, ...safe },
        });
        return [];
      }), aliasExpected);
    }
    if (spBest) {
      const spTrack: IdentifiedTrack = {
        title: spBest.title,
        artist: spBest.artist,
        spotifyId: spBest.spotifyId,
        cacheKey: buildTrackCacheKey(spBest.artist, spBest.title, undefined, spBest.spotifyId),
        isPersian:
          isPersianText(`${spBest.artist} ${spBest.title}`) ||
          isLikelyPersianTrack(spBest.artist, spBest.title, query),
        durationSec: spBest.durationSec,
        coverUrl: spBest.coverUrl,
        identifiedBy: "spotify",
        confidence: "high",
      };

      if (!bypassCache) {
        const cached = await lookupMusicCache({
          cacheKey: spTrack.cacheKey,
          spotifyId: spTrack.spotifyId,
          expectedDurationSec: spTrack.durationSec,
          rawQuery: query,
          expectedIdentity: expectedIdentityOf(spTrack),
        });
        if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
      }

      const enrichPromise = startMetadataEnrichment(spTrack, query);
      const sourced = await sourceMp3ForTrack(spTrack, {
        rawQuery: query,
        preferPersian: spTrack.isPersian,
        instrumental,
        signal,
      });
      if (sourced) {
        return {
          kind: "sourced",
          track: applyMetadataEnrichment(
            sourced.track,
            await settleEnrichmentBriefly(enrichPromise)
          ),
          mp3: sourced.mp3,
          fallbacks: sourced.fallbacks,
          rawQuery: query,
        };
      }
      return { kind: "not-found", reason: "mp3_not_found", track: spTrack };
    }
  }

  // Step 1: Identify canonical track via youtube-sr (با آستانهٔ اطمینان؛ نتیجهٔ ضعیف null است)
  const track = await searchYoutubeTrack(query, { signal, expectedTitle: requested?.title, expectedArtist: expectedRequest?.artist });

  // Fallback when youtube-sr returns nothing (e.g. niche track or YouTube rate-limit)
  if (!track) {
    // ترتیب مرجع: کاتالوگ ساندکلاد/جیوساون قبل از سایت‌های ایرانی
    const catalogHit = await searchDirectCatalogFallback(query);
    if (catalogHit && (!expectedRequest || matchesRequestedTrack(catalogHit.track, expectedRequest))) {
      if (!bypassCache) {
        const cached = await lookupMusicCache({
          cacheKey: catalogHit.track.cacheKey,
          expectedDurationSec: catalogHit.track.durationSec,
          rawQuery: query,
          expectedIdentity: expectedIdentityOf(catalogHit.track),
        });
        if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
      }
      const catalogEnrichment = await settleEnrichmentBriefly(
        startMetadataEnrichment(catalogHit.track, query)
      );
      return {
        kind: "sourced",
        track: applyMetadataEnrichment(catalogHit.track, catalogEnrichment),
        mp3: catalogHit.mp3,
        fallbacks: catalogHit.fallbacks,
        rawQuery: query,
      };
    }

    // جستجوی مستقیم فارسی فقط وقتی کاتالوگ و یوتیوب نتیجه ندادند (آخرین مرجع)
    if (persianQuery && !instrumental) {
      const directPersian = await searchPersianMp3(query);
      if (directPersian && (!expectedRequest || matchesRequestedTrack(directPersian, expectedRequest))) {
        const artist = directPersian.artist || "Unknown Artist";
        const title = directPersian.title || query;
        const directTrack: IdentifiedTrack = {
          title,
          artist,
          cacheKey: buildTrackCacheKey(artist, title),
          isPersian: true,
          durationSec: directPersian.durationSec,
          coverUrl: directPersian.coverUrl,
          identifiedBy: "query",
        };

        if (!bypassCache) {
          const cached = await lookupMusicCache({
            cacheKey: directTrack.cacheKey,
            expectedDurationSec: directTrack.durationSec,
            rawQuery: query,
            expectedIdentity: expectedIdentityOf(directTrack),
          });
          if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
        }

        const directEnrichment = await settleEnrichmentBriefly(
          startMetadataEnrichment(directTrack, query)
        );
        return {
          kind: "sourced",
          track: applyMetadataEnrichment(directTrack, directEnrichment),
          mp3: directPersian,
          rawQuery: query,
        };
      }
    }

    return { kind: "not-found", reason: "track_not_found" };
  }

  // Step 2: Check Upstash Redis & Supabase cache using identified track & youtubeId
  if (!bypassCache) {
    const cached = await lookupMusicCache({
      cacheKey: track.cacheKey,
      youtubeId: track.youtubeId,
      expectedDurationSec: track.durationSec,
      rawQuery: query,
      expectedIdentity: expectedIdentityOf(track),
    });
    if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
  }

  // Step 3: غنی‌سازی متادیتا (iTunes/Deezer) همزمان با منبع‌یابی MP3 اجرا می‌شود
  const enrichPromise = startMetadataEnrichment(track, query);

  const sourced = await sourceMp3ForTrack(track, {
    rawQuery: query,
    preferPersian: persianQuery || track.isPersian,
    instrumental,
    signal,
  });

  if (!sourced) {
    return {
      kind: "not-found",
      reason: "mp3_not_found",
      track: applyMetadataEnrichment(track, await settleEnrichmentBriefly(enrichPromise)),
    };
  }

  sourced.track = applyMetadataEnrichment(sourced.track, await settleEnrichmentBriefly(enrichPromise));

  // Metadata enrichment is cosmetic only, so the resolved cache key remains locked.
  return {
    kind: "sourced",
    track: sourced.track,
    mp3: sourced.mp3,
    fallbacks: sourced.fallbacks,
    rawQuery: query,
  };
}

function canonicalizeTrackFromSpotify(
  base: IdentifiedTrack,
  catalogTrack: SpotifyTrackRef
): IdentifiedTrack {
  const title = catalogTrack.title;
  const artist = catalogTrack.artist;
  return {
    ...base,
    title,
    artist,
    spotifyId: catalogTrack.spotifyId,
    cacheKey: buildTrackCacheKey(
      artist,
      title,
      base.youtubeId,
      catalogTrack.spotifyId
    ),
    durationSec: catalogTrack.durationSec ?? base.durationSec,
    coverUrl: base.coverUrl ?? catalogTrack.coverUrl,
    isPersian:
      base.isPersian || isLikelyPersianTrack(artist, title, `${base.artist} ${base.title}`),
    identifiedBy: "spotify",
    confidence: "high",
  };
}

export async function resolveMusicFromMedia(
  mediaBuffer: Buffer,
  options?: {
    durationSec?: number;
    filenameHint?: string;
    bypassCache?: boolean;
    /** Only true for Telegram audio files, not voice notes or short video clips. */
    fullTrack?: boolean;
  }
): Promise<MusicResolution> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const resolution = await withDeadline(
      (signal) => resolveMusicFromMediaInternal(mediaBuffer, options, signal),
      MUSIC_RESOLVE_DEADLINE_MS,
      () => ({ kind: "not-found", reason: "timeout" }) as MusicResolution
    );
    summarizeResolution(resolution, startedAt, "resolveMusicFromMedia", Boolean(options?.bypassCache));
    return resolution;
  });
}

async function resolveMusicFromMediaInternal(
  mediaBuffer: Buffer,
  options:
    | {
        durationSec?: number;
        filenameHint?: string;
        bypassCache?: boolean;
        fullTrack?: boolean;
      }
    | undefined,
  signal?: AbortSignal
): Promise<MusicResolution> {
  // 1) Acoustic identification and filename parsing are separate signals.
  const acousticTrack = await identifyWithShazam(mediaBuffer, options);
  let track = acousticTrack ?? identifyFromFilenameHint(options?.filenameHint);
  if (!track) return { kind: "not-found", reason: "shazam_no_match" };

  const fromFilename = track.identifiedBy === "filename_hint";
  // A Telegram audio file >= 90s is treated as a full recording for comparison.
  // Voice notes and short clips never supply the expected duration of a song.
  const fullAudioDuration =
    options?.fullTrack &&
    typeof options.durationSec === "number" &&
    options.durationSec >= 90 &&
    options.durationSec <= MAX_REASONABLE_MUSIC_DURATION_SEC
      ? options.durationSec
      : undefined;

  // 2) Resolve the identity and its independent catalog duration before cache or
  // YouTube matching. Filename hints are accepted only after strict catalog match.
  const catalogQuery = cleanTrackQuery(track.artist, track.title);
  const hasSpecificArtist = !isGenericMusicArtist(track.artist);
  const catalogCandidates = catalogQuery && hasSpecificArtist && track.identifiedBy !== "shazam"
    ? await searchSpotifyTracks(catalogQuery).catch((error: unknown) => {
        const safe = classifyFetchError(error);
        emitMusicEvent({
          event: "music_resolve",
          stage: "spotify_search",
          status: "failure",
          failureReason: safe.failureReason,
          details: { operation: "searchSpotifyTracks", catalog: true, ...safe },
        });
        return [];
      })
    : [];
  const catalogMatch = hasSpecificArtist
    ? pickBestSpotifyTrack(catalogCandidates, {
        artist: track.artist,
        title: track.title,
      })
    : null;
  const durationCatalogCandidate =
    fullAudioDuration && hasSpecificArtist && catalogCandidates.length > 0
      ? pickBestSpotifyTrack(catalogCandidates, {
          artist: track.artist,
          title: track.title,
          expectedDurationSec: fullAudioDuration,
        })
      : null;
  const durationMatchedCatalog = fullAudioDuration
    ? durationCatalogCandidate?.durationSec &&
      Math.abs(durationCatalogCandidate.durationSec - fullAudioDuration) <= 45
      ? durationCatalogCandidate
      : null
    : catalogMatch;

  if (fromFilename) {
    const verified = fullAudioDuration ? durationMatchedCatalog : catalogMatch;
    if (!verified) return { kind: "not-found", reason: "track_not_found" };
    track = canonicalizeTrackFromSpotify(track, verified);
  } else if (durationMatchedCatalog) {
    track = canonicalizeTrackFromSpotify(track, durationMatchedCatalog);
  } else if (fullAudioDuration) {
    // Shazam still identified this recording acoustically; retain that identity
    // and use the duration of the full uploaded audio, not a YouTube candidate.
    track = { ...track, durationSec: fullAudioDuration };
  } else if (catalogMatch) {
    track = canonicalizeTrackFromSpotify(track, catalogMatch);
  }

  const bypassCache = Boolean(options?.bypassCache);

  // 3) Check cache only with the locked artist/title/key and catalog duration.
  if (!bypassCache) {
    const cached = await lookupMusicCache({
      cacheKey: track.cacheKey,
      spotifyId: track.spotifyId,
      expectedDurationSec: track.durationSec,
      expectedIdentity: expectedIdentityOf(track),
    });
    if (cached && track.identifiedBy === "shazam" && !["soundcloud", "youtube-music"].includes(cached.source)) {
      // Old cache entries may point at ordinary YouTube video audio, JioSaavn,
      // or another disallowed source. Never replay those for an audio-identify request.
      await invalidateMusicCache(cached.cacheKey, cached.youtubeId);
      emitMusicEvent({
        event: "music_cache", stage: "lookup", status: "invalid",
        failureReason: "disallowed_audio_source",
        details: { source: cached.source, identifiedBy: "shazam" },
      });
    } else if (cached) {
      return { kind: "cache-hit", entry: cached };
    }
  }

  // 4) Add a YouTube Music source URL only after music-catalog validation; never
  // use a generic video URL as an audio extraction source for Shazam media.

  // duration when a Shazam/catalog/full-audio duration is already available.
  let enrichedTrack = track;
  if (track.identifiedBy === "shazam" || !track.youtubeUrl || !track.durationSec) {
    const ytMatch = await searchYoutubeTrack(
      track.artist && track.artist !== "Unknown Artist" ? `${track.artist} ${track.title}` : track.title,
      {
        signal,
        expectedTitle: track.title,
        expectedArtist: track.artist,
        identifiedByShazam: track.identifiedBy === "shazam",
        expectedDurationSec: track.durationSec,
      }
    ).catch((error: unknown) => {
      const safe = classifyFetchError(error, signal);
      emitMusicEvent({
        event: "music_resolve",
        stage: "youtube_search",
        status: "failure",
        failureReason: safe.failureReason,
        details: { operation: "searchYoutubeTrack", ...safe },
      });
      return null;
    });
    if (ytMatch) {
      enrichedTrack = {
        ...track,
        youtubeId: ytMatch.youtubeId,
        // In media/Shazam resolution, only carry the independently identity-checked
        // search URL. A Shazam-provided generic YouTube URL is not an audio source.
        youtubeUrl: track.identifiedBy === "shazam"
          ? ytMatch.youtubeUrl
          : track.youtubeUrl ?? ytMatch.youtubeUrl,
        youtubeMusicTrack: track.youtubeMusicTrack || ytMatch.youtubeMusicTrack,
        durationSec: track.durationSec,
        coverUrl: track.coverUrl ?? ytMatch.coverUrl,
      };

      if (!bypassCache && enrichedTrack.youtubeId) {
        const exactYtHit = await lookupMusicCache({
          cacheKey: enrichedTrack.cacheKey,
          youtubeId: enrichedTrack.youtubeId,
          spotifyId: track.spotifyId,
          expectedDurationSec: track.durationSec,
          expectedIdentity: expectedIdentityOf(track),
        });
        const ytHit = exactYtHit ?? await lookupCachedTrackByYoutubeId(enrichedTrack);
        if (ytHit) return { kind: "cache-hit", entry: ytHit };
      }
    }
  }

  // 5) Cosmetic enrichment runs alongside sourcing; it cannot change identity.
  const enrichPromise = startMetadataEnrichment(
    enrichedTrack,
    `${enrichedTrack.artist} ${enrichedTrack.title}`.trim()
  );

  const sourced = await sourceMp3ForTrack(enrichedTrack, {
    preferPersian:
      enrichedTrack.isPersian || isLikelyPersianTrack(enrichedTrack.artist, enrichedTrack.title),
    instrumental: false,
    signal,
  });

  if (!sourced) {
    return {
      kind: "not-found",
      reason: "mp3_not_found",
      track: applyMetadataEnrichment(enrichedTrack, await settleEnrichmentBriefly(enrichPromise)),
    };
  }

  return {
    kind: "sourced",
    track: applyMetadataEnrichment(sourced.track, await settleEnrichmentBriefly(enrichPromise)),
    mp3: sourced.mp3,
    fallbacks: sourced.fallbacks,
  };
}
