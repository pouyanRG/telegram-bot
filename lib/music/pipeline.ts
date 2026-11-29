import {
  lookupMusicByQueryAlias,
  lookupMusicCache,
} from "./cache";
import { fetchCobaltMp3 } from "./cobalt";
import { searchPersianMp3 } from "./persian";
import { identifyWithShazam } from "./shazam";
import {
  buildTrackCacheKey,
  isLikelyInstrumental,
  isLikelyLyrics,
  isPersianText,
  normalizeMusicText,
  type CachedMusicEntry,
  type IdentifiedTrack,
  type SourcedMp3,
} from "./types";
import { searchYoutubeTrack } from "./youtube";

export type MusicResolution =
  | { kind: "cache-hit"; entry: CachedMusicEntry; rawQuery?: string }
  | { kind: "sourced"; track: IdentifiedTrack; mp3: SourcedMp3; rawQuery?: string }
  | { kind: "not-found"; reason: "shazam_no_match" | "track_not_found" | "mp3_not_found"; track?: IdentifiedTrack };

async function sourceMp3ForTrack(
  track: IdentifiedTrack,
  options: { rawQuery?: string; preferPersian?: boolean; instrumental?: boolean }
): Promise<{ mp3: SourcedMp3; track: IdentifiedTrack } | null> {
  const { rawQuery, preferPersian = track.isPersian, instrumental = false } = options;

  // Path 1: Persian songs -> cheerio scraper (MusicFA) for 320kbps MP3
  if (preferPersian && !instrumental) {
    const persianQuery =
      track.artist !== "Unknown Artist" && isPersianText(`${track.artist} ${track.title}`)
        ? `${track.artist} ${track.title}`
        : rawQuery && isPersianText(rawQuery) && !isLikelyLyrics(rawQuery)
          ? rawQuery
          : `${track.artist !== "Unknown Artist" ? track.artist : ""} ${track.title}`.trim();

    const persianHit = await searchPersianMp3(persianQuery);
    if (persianHit) {
      return {
        mp3: persianHit,
        track: {
          ...track,
          title: persianHit.title || track.title,
          artist: persianHit.artist || track.artist,
          coverUrl: track.coverUrl || persianHit.coverUrl,
        },
      };
    }
  }

  // Path 2: Foreign / Instrumental / fallback -> YouTube URL + Cobalt API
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

  if (!resolvedTrack.youtubeUrl) return null;

  const cobaltHit = await fetchCobaltMp3(resolvedTrack.youtubeUrl);
  if (!cobaltHit) return null;

  return { mp3: cobaltHit, track: resolvedTrack };
}

export async function resolveMusicFromText(
  rawQuery: string,
  options?: { bypassCache?: boolean }
): Promise<MusicResolution> {
  const query = normalizeMusicText(rawQuery);
  if (!query) return { kind: "not-found", reason: "track_not_found" };

  const bypassCache = Boolean(options?.bypassCache);
  const persianQuery = isPersianText(query);
  const instrumental = isLikelyInstrumental(query);
  const lyrics = isLikelyLyrics(query);

  // Step 2 (Fast pre-check): Query alias & exact track key in Redis/Supabase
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
  let track = await searchYoutubeTrack(query);

  // If YouTube search found nothing for a non-lyric Persian query, still try Persian music site directly
  if (!track && persianQuery && !instrumental && !lyrics) {
    const directPersian = await searchPersianMp3(query);
    if (!directPersian) {
      return { kind: "not-found", reason: "track_not_found" };
    }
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

  if (!track) {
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

  // Step 3: Source direct MP3 URL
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

  return { kind: "sourced", track: sourced.track, mp3: sourced.mp3, rawQuery: query };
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

  // Resolve YouTube metadata/URL early if not Persian so we can also hit YouTube ID cache
  let enrichedTrack = track;
  if (!track.isPersian || !track.youtubeUrl) {
    const ytMatch = await searchYoutubeTrack(`${track.artist} ${track.title}`).catch(() => null);
    if (ytMatch) {
      enrichedTrack = {
        ...track,
        youtubeId: ytMatch.youtubeId,
        youtubeUrl: track.youtubeUrl ?? ytMatch.youtubeUrl,
        durationSec: ytMatch.durationSec,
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

  // Step 3: Source direct MP3 URL
  const sourced = await sourceMp3ForTrack(enrichedTrack, {
    preferPersian: enrichedTrack.isPersian,
    instrumental: false,
  });

  if (!sourced) {
    return { kind: "not-found", reason: "mp3_not_found", track: enrichedTrack };
  }

  return { kind: "sourced", track: sourced.track, mp3: sourced.mp3 };
}
