import {
  lookupMusicByQueryAlias,
  lookupMusicCache,
} from "./cache";
import { fetchCobaltMp3, isCobaltConfiguredOrMocked } from "./cobalt";
import { buildPersianSearchQueries, searchPersianMp3 } from "./persian";
import {
  resolveMultiProviderAudio,
  searchDirectCatalogFallback,
} from "./providers";
import { identifyWithShazam } from "./shazam";
import {
  buildTrackCacheKey,
  isLikelyInstrumental,
  isLikelyPersianTrack,
  isPersianText,
  normalizeMusicText,
  type CachedMusicEntry,
  type IdentifiedTrack,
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
          },
        };
      }
    }
  }

  // Ensure YouTube URL & metadata are resolved before YouTube-based extractors
  let resolvedTrack = track;
  if (!resolvedTrack.youtubeUrl) {
    const ytQuery = `${track.artist !== "Unknown Artist" ? track.artist : ""} ${track.title}`.trim();
    const ytTrack = await searchYoutubeTrack(ytQuery);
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
      return { mp3: cobaltHit, track: resolvedTrack };
    }
  }

  // Path 3: Zero-key Multi-Provider Audio Engine (SaveTube + SoundCloud + JioSaavn + Secondary YT Converters)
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
      },
    };
  }

  return null;
}

export async function resolveMusicFromText(
  rawQuery: string,
  options?: { bypassCache?: boolean }
): Promise<MusicResolution> {
  const query = normalizeMusicText(rawQuery);
  if (!query) return { kind: "not-found", reason: "track_not_found" };

  const bypassCache = Boolean(options?.bypassCache);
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

        return { kind: "sourced", track: directTrack, mp3: directPersian, rawQuery: query };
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
      return {
        kind: "sourced",
        track: catalogHit.track,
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

  // Step 3: Source direct MP3/M4A URL across Persian + Cobalt + Multi-Provider Engine
  const sourced = await sourceMp3ForTrack(track, {
    rawQuery: query,
    preferPersian: persianQuery || track.isPersian,
    instrumental,
  });

  if (!sourced) {
    return { kind: "not-found", reason: "mp3_not_found", track };
  }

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

  // Step 3: Source direct MP3/M4A URL
  const sourced = await sourceMp3ForTrack(enrichedTrack, {
    preferPersian:
      enrichedTrack.isPersian || isLikelyPersianTrack(enrichedTrack.artist, enrichedTrack.title),
    instrumental: false,
  });

  if (!sourced) {
    return { kind: "not-found", reason: "mp3_not_found", track: enrichedTrack };
  }

  return {
    kind: "sourced",
    track: sourced.track,
    mp3: sourced.mp3,
    fallbacks: sourced.fallbacks,
  };
}
