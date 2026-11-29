import {
  lookupMusicByQueryAlias,
  lookupMusicCache,
} from "./cache";
import { fetchCobaltMp3, isCobaltConfiguredOrMocked } from "./cobalt";
import { buildPersianSearchQueries, searchPersianMp3 } from "./persian";
import {
  enrichTrackMetadata,
  fetchYoutubeOembed,
  resolveMultiProviderAudio,
  resolveSoundCloudLinkTrack,
  resolveSpotifyLinkMeta,
  searchDirectCatalogFallback,
  type MusicMetaEnrichment,
} from "./providers";
import { identifyWithShazam } from "./shazam";
import {
  buildTrackCacheKey,
  cleanTrackQuery,
  isLikelyInstrumental,
  isLikelyPersianTrack,
  isPersianText,
  normalizeMusicText,
  parseMusicLink,
  type CachedMusicEntry,
  type IdentifiedTrack,
  type ParsedMusicLink,
  type SourcedMp3,
} from "./types";
import { searchYoutubeTrack } from "./youtube";

export type MusicResolution =
  | { kind: "cache-hit"; entry: CachedMusicEntry; rawQuery?: string }
  | {
      kind: "sourced";
      track: IdentifiedTrack;
      mp3: SourcedMp3;
      fallbacks?: SourcedMp3[];
      rawQuery?: string;
    }
  | {
      kind: "not-found";
      reason: "shazam_no_match" | "track_not_found" | "mp3_not_found";
      track?: IdentifiedTrack;
    };

/**
 * تلفیق نتایج غنی‌سازی (iTunes/Deezer) با آهنگ شناسایی‌شده:
 * تاریخ انتشار، کاور مربع باکیفیت و (در صورت تطابق مطمئن) نام استاندارد خواننده/آهنگ.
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

  if (enrichment.matched) {
    const nextArtist =
      enrichment.artist && enrichment.artist !== "Unknown Artist" ? enrichment.artist : undefined;
    const nextTitle =
      enrichment.title && enrichment.title !== "Unknown Track" ? enrichment.title : undefined;
    if (nextArtist) out.artist = nextArtist;
    if (nextTitle) out.title = nextTitle;
    if (nextArtist || nextTitle) {
      out.cacheKey = buildTrackCacheKey(out.artist, out.title, out.youtubeId);
      out.isPersian = out.isPersian || isLikelyPersianTrack(out.artist, out.title, undefined);
    }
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
    return null;
  });
}

async function sourceMp3ForTrack(
  track: IdentifiedTrack,
  options: { rawQuery?: string; preferPersian?: boolean; instrumental?: boolean }
): Promise<{ mp3: SourcedMp3; fallbacks?: SourcedMp3[]; track: IdentifiedTrack } | null> {
  const { rawQuery, instrumental = false } = options;
  const preferPersian =
    options.preferPersian ??
    (track.isPersian || isLikelyPersianTrack(track.artist, track.title, rawQuery));

  // Path 1: Persian songs (including Finglish / Shazam Latin Iranian artists) -> Multi-site Persian 320kbps MP3
  if (preferPersian && !instrumental) {
    const persianQueries = buildPersianSearchQueries({
      artist: track.artist,
      title: track.title,
      rawQuery,
    });

    if (persianQueries.length > 0) {
      const persianHit = await searchPersianMp3(persianQueries);
      if (persianHit) {
        return {
          mp3: persianHit,
          track: {
            ...track,
            isPersian: true,
            title: persianHit.title || track.title,
            artist: persianHit.artist || track.artist,
            coverUrl: track.coverUrl || persianHit.coverUrl,
            coverThumbUrl: track.coverThumbUrl ?? persianHit.coverThumbUrl,
            releaseDate: track.releaseDate ?? persianHit.releaseDate,
          },
        };
      }
    }
  }

  // Ensure YouTube URL & metadata are resolved before YouTube-based extractors
  let resolvedTrack = track;
  if (!resolvedTrack.youtubeUrl) {
    const ytQuery =
      cleanTrackQuery(track.artist, track.title) ||
      `${track.artist !== "Unknown Artist" ? track.artist : ""} ${track.title}`.trim();
    const ytTrack = ytQuery ? await searchYoutubeTrack(ytQuery) : null;
    if (ytTrack) {
      resolvedTrack = {
        ...track,
        youtubeId: ytTrack.youtubeId,
        youtubeUrl: ytTrack.youtubeUrl,
        durationSec: track.durationSec ?? ytTrack.durationSec,
        coverUrl: track.coverUrl ?? ytTrack.coverUrl,
      };
    }
  }

  // Path 2: Custom/Configured Cobalt instance (when COBALT_API_URL / COBALT_API_KEY is set or mocked)
  if (resolvedTrack.youtubeUrl && isCobaltConfiguredOrMocked()) {
    const cobaltHit = await fetchCobaltMp3(resolvedTrack.youtubeUrl);
    if (cobaltHit) {
      return {
        mp3: cobaltHit,
        track: {
          ...resolvedTrack,
          durationSec: resolvedTrack.durationSec ?? cobaltHit.durationSec,
          coverUrl: resolvedTrack.coverUrl ?? cobaltHit.coverUrl,
          coverThumbUrl: resolvedTrack.coverThumbUrl ?? cobaltHit.coverThumbUrl,
          releaseDate: resolvedTrack.releaseDate ?? cobaltHit.releaseDate,
        },
      };
    }
  }

  // Path 3: Zero-key Multi-Provider Audio Engine (SaveTube + CnvMP3 + Piped + SoundCloud + JioSaavn + OceanSaver + InnerTube)
  const multiHit = await resolveMultiProviderAudio(resolvedTrack, {
    rawQuery,
    instrumental,
  });
  if (multiHit) {
    return {
      mp3: multiHit.primary,
      fallbacks: multiHit.fallbacks,
      track: {
        ...resolvedTrack,
        durationSec: resolvedTrack.durationSec ?? multiHit.primary.durationSec,
        coverUrl: resolvedTrack.coverUrl ?? multiHit.primary.coverUrl,
        coverThumbUrl: resolvedTrack.coverThumbUrl ?? multiHit.primary.coverThumbUrl,
        releaseDate: resolvedTrack.releaseDate ?? multiHit.primary.releaseDate,
      },
    };
  }

  return null;
}

async function resolveMusicFromLink(
  link: ParsedMusicLink,
  bypassCache: boolean
): Promise<MusicResolution> {
  // Fast alias cache check for the canonical link URL (and original tracking URL)
  if (!bypassCache) {
    const aliasHit =
      (await lookupMusicByQueryAlias(link.url)) ||
      (link.originalUrl !== link.url ? await lookupMusicByQueryAlias(link.originalUrl) : null);
    if (aliasHit) return { kind: "cache-hit", entry: aliasHit, rawQuery: link.url };
  }

  // 1) YouTube & YouTube Music
  if (link.kind === "youtube") {
    if (!bypassCache) {
      const ytCacheHit = await lookupMusicCache({
        youtubeId: link.videoId,
        rawQuery: link.url,
      });
      if (ytCacheHit) return { kind: "cache-hit", entry: ytCacheHit, rawQuery: link.url };
    }

    let oembed = await fetchYoutubeOembed(link.videoId);
    let ytMeta = !oembed ? await searchYoutubeTrack(link.videoId).catch(() => null) : null;
    if (!oembed && ytMeta && ytMeta.youtubeId !== link.videoId) {
      // If search returned a different video, prefer canonical videoId
      ytMeta = {
        ...ytMeta,
        youtubeId: link.videoId,
        youtubeUrl: link.url,
      };
    }

    const title = oembed?.title || ytMeta?.title || `Track ${link.videoId}`;
    const artist = oembed?.artist || ytMeta?.artist || "Unknown Artist";
    const track: IdentifiedTrack = {
      title,
      artist,
      cacheKey: buildTrackCacheKey(artist, title, link.videoId),
      isPersian: isLikelyPersianTrack(artist, title),
      youtubeId: link.videoId,
      youtubeUrl: link.url,
      durationSec: ytMeta?.durationSec,
      coverUrl: oembed?.thumbnailUrl || ytMeta?.coverUrl,
      identifiedBy: "youtube",
    };

    if (!bypassCache) {
      const cached = await lookupMusicCache({
        cacheKey: track.cacheKey,
        youtubeId: track.youtubeId,
        rawQuery: link.url,
      });
      if (cached) return { kind: "cache-hit", entry: cached, rawQuery: link.url };
    }

    const cleanHint = cleanTrackQuery(track.artist, track.title);
    const enrichPromise = startMetadataEnrichment(track, cleanHint || undefined);
    const sourced = await sourceMp3ForTrack(track, {
      rawQuery: cleanHint || undefined,
      preferPersian: track.isPersian,
      instrumental: isLikelyInstrumental(`${track.artist} ${track.title}`),
    });

    if (!sourced) {
      return {
        kind: "not-found",
        reason: "mp3_not_found",
        track: applyMetadataEnrichment(track, await enrichPromise),
      };
    }

    return {
      kind: "sourced",
      track: applyMetadataEnrichment(sourced.track, await enrichPromise),
      mp3: sourced.mp3,
      fallbacks: sourced.fallbacks,
      rawQuery: link.url,
    };
  }

  // 2) Spotify (open.spotify.com/track/..., /intl-xx/track/..., spotify.link/...)
  if (link.kind === "spotify") {
    const spotifyTrack = await resolveSpotifyLinkMeta(link);
    if (!spotifyTrack) {
      return { kind: "not-found", reason: "track_not_found" };
    }

    if (!bypassCache) {
      const cached = await lookupMusicCache({
        cacheKey: spotifyTrack.cacheKey,
        rawQuery: link.url,
      });
      if (cached) return { kind: "cache-hit", entry: cached, rawQuery: link.url };
    }

    const searchHint = cleanTrackQuery(spotifyTrack.artist, spotifyTrack.title);
    let enrichedTrack = spotifyTrack;
    if (searchHint) {
      const ytMatch = await searchYoutubeTrack(searchHint).catch(() => null);
      if (ytMatch) {
        enrichedTrack = {
          ...spotifyTrack,
          youtubeId: ytMatch.youtubeId,
          youtubeUrl: ytMatch.youtubeUrl,
          durationSec: spotifyTrack.durationSec ?? ytMatch.durationSec,
          coverUrl: spotifyTrack.coverUrl ?? ytMatch.coverUrl,
        };
        if (!bypassCache && enrichedTrack.youtubeId) {
          const ytHit = await lookupMusicCache({
            cacheKey: enrichedTrack.cacheKey,
            youtubeId: enrichedTrack.youtubeId,
            rawQuery: link.url,
          });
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
    });

    if (!sourced) {
      return {
        kind: "not-found",
        reason: "mp3_not_found",
        track: applyMetadataEnrichment(enrichedTrack, await enrichPromise),
      };
    }

    return {
      kind: "sourced",
      track: applyMetadataEnrichment(sourced.track, await enrichPromise),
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
      rawQuery: cacheAlias,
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
      track: applyMetadataEnrichment(mergedTrack, await scEnrichPromise),
      mp3: scResolved.mp3,
      rawQuery: cacheAlias,
    };
  }

  const sourced = await sourceMp3ForTrack(scResolved.track, {
    rawQuery: searchHint || undefined,
    preferPersian: scResolved.track.isPersian,
    instrumental: isLikelyInstrumental(`${scResolved.track.artist} ${scResolved.track.title}`),
  });

  if (!sourced) {
    return {
      kind: "not-found",
      reason: "mp3_not_found",
      track: applyMetadataEnrichment(scResolved.track, await scEnrichPromise),
    };
  }

  return {
    kind: "sourced",
    track: applyMetadataEnrichment(sourced.track, await scEnrichPromise),
    mp3: sourced.mp3,
    fallbacks: sourced.fallbacks,
    rawQuery: cacheAlias,
  };
}

export async function resolveMusicFromText(
  rawQuery: string,
  options?: { bypassCache?: boolean }
): Promise<MusicResolution> {
  const bypassCache = Boolean(options?.bypassCache);

  // Detect YouTube / YouTube Music / Spotify / SoundCloud links first
  const musicLink = parseMusicLink(rawQuery);
  if (musicLink) {
    return await resolveMusicFromLink(musicLink, bypassCache);
  }

  const query = normalizeMusicText(rawQuery);
  if (!query) return { kind: "not-found", reason: "track_not_found" };

  const persianQuery = isPersianText(query) || isLikelyPersianTrack(undefined, undefined, query);
  const instrumental = isLikelyInstrumental(query);
  const lyrics = query.includes("\n") || query.split(/\s+/).length >= 6;

  // Fast pre-check: Query alias & exact track key in Redis/Supabase
  if (!bypassCache) {
    const aliasHit = await lookupMusicByQueryAlias(query);
    if (aliasHit) return { kind: "cache-hit", entry: aliasHit, rawQuery: query };

    if (!lyrics) {
      const quickKey = buildTrackCacheKey("", query);
      const quickHit = await lookupMusicCache({ cacheKey: quickKey, rawQuery: query });
      if (quickHit) return { kind: "cache-hit", entry: quickHit, rawQuery: query };
    }
  }

  // Step 1: Identify canonical track via youtube-sr
  const track = await searchYoutubeTrack(query);

  // Fallback when youtube-sr returns nothing (e.g. niche track or YouTube rate-limit)
  if (!track) {
    if (persianQuery && !instrumental && !lyrics) {
      const directPersian = await searchPersianMp3(query);
      if (directPersian) {
        const artist = directPersian.artist || "Unknown Artist";
        const title = directPersian.title || query;
        const directTrack: IdentifiedTrack = {
          title,
          artist,
          cacheKey: buildTrackCacheKey(artist, title),
          isPersian: true,
          coverUrl: directPersian.coverUrl,
          identifiedBy: "query",
        };

        if (!bypassCache) {
          const cached = await lookupMusicCache({ cacheKey: directTrack.cacheKey, rawQuery: query });
          if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
        }

        const directEnrichment = await startMetadataEnrichment(directTrack, query);
        return {
          kind: "sourced",
          track: applyMetadataEnrichment(directTrack, directEnrichment),
          mp3: directPersian,
          rawQuery: query,
        };
      }
    }

    const catalogHit = await searchDirectCatalogFallback(query);
    if (catalogHit) {
      if (!bypassCache) {
        const cached = await lookupMusicCache({
          cacheKey: catalogHit.track.cacheKey,
          rawQuery: query,
        });
        if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
      }
      const catalogEnrichment = await startMetadataEnrichment(catalogHit.track, query);
      return {
        kind: "sourced",
        track: applyMetadataEnrichment(catalogHit.track, catalogEnrichment),
        mp3: catalogHit.mp3,
        fallbacks: catalogHit.fallbacks,
        rawQuery: query,
      };
    }

    return { kind: "not-found", reason: "track_not_found" };
  }

  // Step 2: Check Upstash Redis & Supabase cache using identified track & youtubeId
  if (!bypassCache) {
    const cached = await lookupMusicCache({
      cacheKey: track.cacheKey,
      youtubeId: track.youtubeId,
      rawQuery: query,
    });
    if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
  }

  // Step 3: غنی‌سازی متادیتا (iTunes/Deezer) همزمان با منبع‌یابی MP3 اجرا می‌شود
  const enrichPromise = startMetadataEnrichment(track, query);

  const sourced = await sourceMp3ForTrack(track, {
    rawQuery: query,
    preferPersian: persianQuery || track.isPersian,
    instrumental,
  });

  if (!sourced) {
    return {
      kind: "not-found",
      reason: "mp3_not_found",
      track: applyMetadataEnrichment(track, await enrichPromise),
    };
  }

  sourced.track = applyMetadataEnrichment(sourced.track, await enrichPromise);

  // Re-check cache if Persian title/artist refinement produced a cleaner key
  if (sourced.track.title !== track.title || sourced.track.artist !== track.artist) {
    const refinedKey = buildTrackCacheKey(
      sourced.track.artist,
      sourced.track.title,
      sourced.track.youtubeId
    );
    sourced.track = { ...sourced.track, cacheKey: refinedKey };
    if (!bypassCache) {
      const refinedHit = await lookupMusicCache({ cacheKey: refinedKey, rawQuery: query });
      if (refinedHit) return { kind: "cache-hit", entry: refinedHit, rawQuery: query };
    }
  }

  return {
    kind: "sourced",
    track: sourced.track,
    mp3: sourced.mp3,
    fallbacks: sourced.fallbacks,
    rawQuery: query,
  };
}

export async function resolveMusicFromMedia(
  mediaBuffer: Buffer,
  options?: { durationSec?: number; filenameHint?: string; bypassCache?: boolean }
): Promise<MusicResolution> {
  // Step 1: Identify audio/video via node-shazam
  const track = await identifyWithShazam(mediaBuffer, options);
  if (!track) {
    return { kind: "not-found", reason: "shazam_no_match" };
  }

  const bypassCache = Boolean(options?.bypassCache);

  // Step 2: Check Upstash Redis & Supabase cache before sourcing
  if (!bypassCache) {
    const cached = await lookupMusicCache({ cacheKey: track.cacheKey });
    if (cached) return { kind: "cache-hit", entry: cached };
  }

  // Enrich with YouTube metadata/URL so YouTube ID cache & YouTube extractors work seamlessly
  let enrichedTrack = track;
  if (!track.youtubeUrl || !track.durationSec) {
    const ytMatch = await searchYoutubeTrack(`${track.artist} ${track.title}`).catch(() => null);
    if (ytMatch) {
      enrichedTrack = {
        ...track,
        youtubeId: ytMatch.youtubeId,
        youtubeUrl: track.youtubeUrl ?? ytMatch.youtubeUrl,
        durationSec: track.durationSec ?? ytMatch.durationSec,
        coverUrl: track.coverUrl ?? ytMatch.coverUrl,
      };

      if (!bypassCache && enrichedTrack.youtubeId) {
        const ytHit = await lookupMusicCache({
          cacheKey: enrichedTrack.cacheKey,
          youtubeId: enrichedTrack.youtubeId,
        });
        if (ytHit) return { kind: "cache-hit", entry: ytHit };
      }
    }
  }

  // Step 3: غنی‌سازی (تاریخ انتشار + کاور باکیفیت) موازی با منبع‌یابی MP3
  const enrichPromise = startMetadataEnrichment(
    enrichedTrack,
    `${enrichedTrack.artist} ${enrichedTrack.title}`.trim()
  );

  const sourced = await sourceMp3ForTrack(enrichedTrack, {
    preferPersian:
      enrichedTrack.isPersian || isLikelyPersianTrack(enrichedTrack.artist, enrichedTrack.title),
    instrumental: false,
  });

  if (!sourced) {
    return {
      kind: "not-found",
      reason: "mp3_not_found",
      track: applyMetadataEnrichment(enrichedTrack, await enrichPromise),
    };
  }

  return {
    kind: "sourced",
    track: applyMetadataEnrichment(sourced.track, await enrichPromise),
    mp3: sourced.mp3,
    fallbacks: sourced.fallbacks,
  };
}
