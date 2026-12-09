import { mergeFallbackStreams, raceProviderResults } from "./race";
import {
  lookupMusicByQueryAlias,
  lookupMusicCache,
} from "./cache";
import { fetchCobaltMp3, isCobaltConfiguredOrMocked } from "./cobalt";
import { buildPersianSearchQueries, searchPersianMp3Results } from "./persian";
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
} from "./providers";
import { identifyWithShazam } from "./shazam";
import {
  buildTrackCacheKey,
  classifyUserInput,
  cleanTrackQuery,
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
import { searchYoutubeTrack } from "./youtube";

export type MusicResolution =
  | { kind: "cache-hit"; entry: CachedMusicEntry; rawQuery?: string }
  | {
      kind: "sourced";
      track: IdentifiedTrack;
      mp3: SourcedMp3;
      fallbacks?: SourcedMp3[];
      pendingFallbacks?: Promise<SourcedMp3[]>;
      fallbackStream?: AsyncIterable<SourcedMp3>;
      cancelPending?: () => void;
      fallbackDeadlineAt?: number;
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
function matchesRequestedTrack(candidate: { artist?: string | null; title?: string | null }, expected: { artist: string; title: string }): boolean {
  if (!candidate.artist || !candidate.title || candidate.artist === "Unknown Artist") return false;
  return !!pickBestSpotifyTrack([{
    spotifyId: "candidate", spotifyUrl: "", artist: candidate.artist, title: candidate.title,
  }], expected);
}

/** Stage timings contain no user query or URL. */
async function timed<T>(stage: string, task: () => Promise<T>): Promise<T> {
  const start = Date.now();
  try { return await task(); }
  finally { console.info(`music stage=${stage} duration_ms=${Date.now() - start}`); }
}

/** سقف زمانی کل فرآیند resolve (I-01)؛ با AbortController + race اعمال می‌شود */
export const MUSIC_RESOLVE_DEADLINE_MS = 28_000;

function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  deadlineMs: number,
  fallback: () => T
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadlinePromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`music stage=resolve deadline_ms=${deadlineMs} timeout=true`);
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

  if (enrichment.matched && track.identifiedBy !== "spotify") {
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

export async function sourceMp3ForTrack(
  track: IdentifiedTrack,
  options: { rawQuery?: string; preferPersian?: boolean; instrumental?: boolean; signal?: AbortSignal }
): Promise<{ mp3: SourcedMp3; fallbacks?: SourcedMp3[]; pendingFallbacks?: Promise<SourcedMp3[]>; fallbackStream?: AsyncIterable<SourcedMp3>; cancelPending?: () => void; track: IdentifiedTrack } | null> {
  const { rawQuery, instrumental = false } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000), ...(options.signal ? [options.signal] : [])]);
  const preferPersian = options.preferPersian ??
    (track.isPersian || isLikelyPersianTrack(track.artist, track.title, rawQuery));
  type Candidate = { mp3: SourcedMp3; track: IdentifiedTrack; pending?: Promise<SourcedMp3[]>; stream?: AsyncIterable<SourcedMp3>; fallbacks?: SourcedMp3[] };
  const tasks: Promise<Candidate | null>[] = [];

  // The catalog, YouTube route, and Persian sites do not block each other.
  if (!track.youtubeUrl) {
    tasks.push(timed("audio_catalog", async () => {
      const hit = await resolveDirectCatalogAudio(track, rawQuery, signal);
      return hit ? { mp3: hit.primary, track, fallbacks: hit.fallbacks, pending: hit.pendingFallbacks, stream: hit.fallbackStream } : null;
    }).catch(() => null));
  }
  tasks.push(timed("audio_youtube_route", async () => {
    let resolvedTrack = track;
    if (!resolvedTrack.youtubeUrl) {
      const query = cleanTrackQuery(track.artist, track.title);
      const yt = query ? await timed("audio_youtube_search", () => searchYoutubeTrack(query, {
        signal, expectedTitle: track.title, expectedArtist: track.artist,
      })).catch(() => null) : null;
      if (!yt?.youtubeUrl) return null;
      resolvedTrack = { ...track, youtubeId: yt.youtubeId, youtubeUrl: yt.youtubeUrl,
        durationSec: track.durationSec ?? yt.durationSec, coverUrl: track.coverUrl ?? yt.coverUrl };
    }
    const youtubeUrl = resolvedTrack.youtubeUrl!;
    const branches: Promise<import("./providers").ProviderAudioResult | null>[] = [
      timed("audio_multi", () => resolveMultiProviderAudio(resolvedTrack, {
        rawQuery, instrumental, signal, skipCatalog: !track.youtubeUrl,
      })).catch(() => null),
    ];
    if (isCobaltConfiguredOrMocked()) {
      branches.push(timed("audio_cobalt", async () => {
        const hit = await fetchCobaltMp3(youtubeUrl, signal).catch(() => null);
        return hit ? { primary: hit, fallbacks: [] } : null;
      }));
    }
    const result = await raceProviderResults(branches, 12_000, signal);
    if (!result) return null;
    return { mp3: result.first.primary, track: resolvedTrack, fallbacks: result.first.fallbacks,
      stream: mergeFallbackStreams(result.stream, result.first.fallbackStream, (hit) => ({ values: [hit.primary, ...hit.fallbacks], stream: hit.fallbackStream })),
      pending: Promise.all([result.first.pendingFallbacks ?? Promise.resolve([]), result.pending]).then(async ([nested, rest]) => [
        ...nested, ...(await Promise.all(rest.map(async (hit) => [hit.primary, ...hit.fallbacks, ...(await hit.pendingFallbacks ?? [])]))).flat(),
      ]) };
  }).catch(() => null));
  if (preferPersian && !instrumental) {
    const queries = buildPersianSearchQueries({ artist: track.artist, title: track.title, rawQuery });
    if (queries.length) tasks.push(timed("audio_persian", async () => {
      const result = await searchPersianMp3Results(queries, { signal,
        accept: (hit) => matchesRequestedTrack(hit, { artist: track.artist, title: track.title }) });
      return result ? { mp3: result.first, track: { ...track, isPersian: true }, pending: result.pending, stream: result.stream } : null;
    }).catch(() => null));
  }
  const result = await raceProviderResults(tasks, 15_000, signal);
  if (!result) { controller.abort(); return null; }
  const chosen = result.first;
  const pendingFallbacks = Promise.all([chosen.pending ?? Promise.resolve([]), result.pending]).then(async ([nested, rest]) => [
    ...nested, ...(await Promise.all(rest.map(async (hit) => [hit.mp3, ...(hit.fallbacks ?? []), ...(await hit.pending ?? [])]))).flat(),
  ]);
  const fallbackStream = mergeFallbackStreams(result.stream, chosen.stream, (hit) => ({ values: [hit.mp3, ...(hit.fallbacks ?? [])], stream: hit.stream }));
  return { mp3: chosen.mp3, fallbacks: chosen.fallbacks, pendingFallbacks, fallbackStream, cancelPending: () => controller.abort(),
    track: { ...chosen.track, durationSec: chosen.track.durationSec ?? chosen.mp3.durationSec,
      coverUrl: chosen.track.coverUrl ?? chosen.mp3.coverUrl,
      coverThumbUrl: chosen.track.coverThumbUrl ?? chosen.mp3.coverThumbUrl,
      releaseDate: chosen.track.releaseDate ?? chosen.mp3.releaseDate } };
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

    // متادیتا فقط از خودِ همین ویدیو: oEmbed رسمی ← oEmbed جایگزین/تگ‌های صفحه.
    // هرگز videoId به‌عنوان کوئری متنی سرچ نمی‌شود (W-09).
    const oembed = await fetchYoutubeOembed(link.videoId);
    const pageMeta = oembed ? null : await fetchYoutubePageMeta(link.videoId).catch(() => null);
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
      coverUrl: meta?.thumbnailUrl,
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
      pendingFallbacks: sourced.pendingFallbacks,
      fallbackStream: sourced.fallbackStream,
      cancelPending: sourced.cancelPending,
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
      const ytMatch = await searchYoutubeTrack(searchHint, {
        signal,
        expectedTitle: spotifyTrack.title,
        expectedArtist: spotifyTrack.artist,
      }).catch(() => null);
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
      pendingFallbacks: sourced.pendingFallbacks,
      fallbackStream: sourced.fallbackStream,
      cancelPending: sourced.cancelPending,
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
    pendingFallbacks: sourced.pendingFallbacks,
    fallbackStream: sourced.fallbackStream,
    cancelPending: sourced.cancelPending,
    rawQuery: cacheAlias,
  };
}

export async function resolveMusicFromText(
  rawQuery: string,
  options?: { bypassCache?: boolean; deadlineMs?: number }
): Promise<MusicResolution> {
  const deadlineMs = options?.deadlineMs ?? MUSIC_RESOLVE_DEADLINE_MS;
  const deadlineAt = Date.now() + deadlineMs;
  const result = await withDeadline(
    (signal) => timed("resolve_text", () => resolveMusicFromTextInternal(rawQuery, options, signal)),
    deadlineMs,
    () => ({ kind: "not-found", reason: "timeout" }) as MusicResolution
  );
  return result.kind === "sourced" ? { ...result, fallbackDeadlineAt: deadlineAt } : result;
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
    const aliasHit = await lookupMusicByQueryAlias(query);
    if (aliasHit && (!expectedRequest || matchesRequestedTrack(aliasHit, expectedRequest))) return { kind: "cache-hit", entry: aliasHit, rawQuery: query };

    const quickKey = buildTrackCacheKey("", query);
    const quickHit = await lookupMusicCache({ cacheKey: quickKey, rawQuery: query });
    if (quickHit && (!expectedRequest || matchesRequestedTrack(quickHit, expectedRequest))) return { kind: "cache-hit", entry: quickHit, rawQuery: query };
  }

  // گام ۰ (شعر): شناسایی قطعی از LRCLIB روی متن شعر، قبل از حدس یوتیوب
  if (lyrics) {
    const lrTrack = await resolveTrackFromLyricsLrclib(classification.cleanQuery).catch(
      () => null
    );
    if (lrTrack) {
      if (!bypassCache) {
        const cached = await lookupMusicCache({
          cacheKey: lrTrack.cacheKey,
          rawQuery: query,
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
          pendingFallbacks: sourced.pendingFallbacks,
          fallbackStream: sourced.fallbackStream,
          cancelPending: sourced.cancelPending,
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
    const spCandidates = await timed("search_spotify", () => searchSpotifyTracks(query)).catch(() => []);
    let spBest = pickBestSpotifyTrack(spCandidates, spExpected);
    const artistAlias = requested ? resolveLatinArtistAlias(requested.artist) : resolveLatinArtistAlias(query);
    if (!spBest && artistAlias) {
      const aliasQuery = requested ? `${artistAlias} ${requested.title}` : artistAlias;
      const aliasExpected = expectedRequest || { rawQuery: aliasQuery };
      spBest = pickBestSpotifyTrack(await searchSpotifyTracks(aliasQuery).catch(() => []), aliasExpected);
    }
    if (spBest) {
      const spTrack: IdentifiedTrack = {
        title: spBest.title,
        artist: spBest.artist,
        cacheKey: buildTrackCacheKey(spBest.artist, spBest.title),
        isPersian:
          isPersianText(`${spBest.artist} ${spBest.title}`) ||
          isLikelyPersianTrack(spBest.artist, spBest.title, query),
        durationSec: spBest.durationSec,
        coverUrl: spBest.coverUrl,
        identifiedBy: "spotify",
      };

      if (!bypassCache) {
        const cached = await lookupMusicCache({
          cacheKey: spTrack.cacheKey,
          rawQuery: query,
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
          pendingFallbacks: sourced.pendingFallbacks,
          fallbackStream: sourced.fallbackStream,
          cancelPending: sourced.cancelPending,
          rawQuery: query,
        };
      }
      // A catalog identification does not make the other search providers redundant.
    }
  }

  // Step 1: Identify canonical track via youtube-sr (با آستانهٔ اطمینان؛ نتیجهٔ ضعیف null است)
  const track = await timed("search_youtube", () => searchYoutubeTrack(query, { signal, expectedTitle: requested?.title, expectedArtist: expectedRequest?.artist })).catch(() => null);

  // Fallback when youtube-sr returns nothing (e.g. niche track or YouTube rate-limit)
  if (!track) {
    const directController = new AbortController();
    const directSignal = AbortSignal.any([directController.signal, AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
    type DirectHit = { track: IdentifiedTrack; mp3: SourcedMp3; fallbacks?: SourcedMp3[]; pendingFallbacks?: Promise<SourcedMp3[]>; fallbackStream?: AsyncIterable<SourcedMp3> };
    const directTasks: Promise<DirectHit | null>[] = [
      timed("search_catalog", async () => {
        const hit = await searchDirectCatalogFallback(query, directSignal);
        if (!hit) return null;
        const valid = expectedRequest ? matchesRequestedTrack(hit.track, expectedRequest)
          : !!pickBestSpotifyTrack([{ spotifyId: "catalog", spotifyUrl: "", artist: hit.track.artist, title: hit.track.title }], { rawQuery: query });
        return valid ? hit : null;
      }).catch(() => null),
    ];
    if (persianQuery && !instrumental) {
      directTasks.push(timed("search_persian", async () => {
        const result = await searchPersianMp3Results(query, { signal: directSignal, accept: (candidate) => {
          if (!candidate.artist || candidate.artist === "Unknown Artist" || !candidate.title) return false;
          return expectedRequest ? matchesRequestedTrack(candidate, expectedRequest)
            : !!pickBestSpotifyTrack([{ spotifyId: "persian", spotifyUrl: "", artist: candidate.artist, title: candidate.title }], { rawQuery: query });
        } });
        const hit = result?.first;
        if (!hit?.title || !hit.artist) return null;
        return { mp3: hit, pendingFallbacks: result?.pending, fallbackStream: result?.stream, track: { title: hit.title, artist: hit.artist,
          cacheKey: buildTrackCacheKey(hit.artist, hit.title), isPersian: true,
          coverUrl: hit.coverUrl, identifiedBy: "query" as const } };
      }).catch(() => null));
    }
    const direct = await raceProviderResults(directTasks, 15_000, directSignal);
    if (direct) {
      const hit = direct.first;
      if (!bypassCache) {
        const cached = await lookupMusicCache({ cacheKey: hit.track.cacheKey, rawQuery: query });
        if (cached) { directController.abort(); return { kind: "cache-hit", entry: cached, rawQuery: query }; }
      }
      const enrichment = await settleEnrichmentBriefly(startMetadataEnrichment(hit.track, query));
      const pendingFallbacks = Promise.all([hit.pendingFallbacks ?? Promise.resolve([]), direct.pending]).then(async ([nested, rest]) => [
        ...nested, ...(await Promise.all(rest.filter((item) => matchesRequestedTrack(item.track, hit.track)).map(async (item) => [item.mp3, ...(item.fallbacks ?? []), ...(await item.pendingFallbacks ?? [])]))).flat(),
      ]);
      const fallbackStream = mergeFallbackStreams(direct.stream, hit.fallbackStream, (item) =>
        matchesRequestedTrack(item.track, hit.track) ? { values: [item.mp3, ...(item.fallbacks ?? [])], stream: item.fallbackStream } : null);
      return { kind: "sourced", track: applyMetadataEnrichment(hit.track, enrichment), mp3: hit.mp3,
        fallbacks: hit.fallbacks, pendingFallbacks, fallbackStream, cancelPending: () => directController.abort(), rawQuery: query };
    }

    directController.abort();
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
      if (refinedHit) { sourced.cancelPending?.(); return { kind: "cache-hit", entry: refinedHit, rawQuery: query }; }
    }
  }

  return {
    kind: "sourced",
    track: sourced.track,
    mp3: sourced.mp3,
    fallbacks: sourced.fallbacks,
    pendingFallbacks: sourced.pendingFallbacks,
    fallbackStream: sourced.fallbackStream,
    cancelPending: sourced.cancelPending,
    rawQuery: query,
  };
}

export async function resolveMusicFromMedia(
  mediaBuffer: Buffer,
  options?: { durationSec?: number; filenameHint?: string; bypassCache?: boolean }
): Promise<MusicResolution> {
  const deadlineAt = Date.now() + MUSIC_RESOLVE_DEADLINE_MS;
  const result = await withDeadline(
    (signal) => resolveMusicFromMediaInternal(mediaBuffer, options, signal),
    MUSIC_RESOLVE_DEADLINE_MS,
    () => ({ kind: "not-found", reason: "timeout" }) as MusicResolution
  );
  return result.kind === "sourced" ? { ...result, fallbackDeadlineAt: deadlineAt } : result;
}

async function resolveMusicFromMediaInternal(
  mediaBuffer: Buffer,
  options: { durationSec?: number; filenameHint?: string; bypassCache?: boolean } | undefined,
  signal?: AbortSignal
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
    const ytMatch = await searchYoutubeTrack(`${track.artist} ${track.title}`, {
      signal,
      expectedTitle: track.title,
      expectedArtist: track.artist,
    }).catch(() => null);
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
    pendingFallbacks: sourced.pendingFallbacks,
    fallbackStream: sourced.fallbackStream,
    cancelPending: sourced.cancelPending,
  };
}
