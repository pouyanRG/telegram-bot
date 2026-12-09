import {
  lookupMusicByQueryAlias,
  lookupMusicCache,
} from "./cache";
import { fetchCobaltMp3, isCobaltConfiguredOrMocked } from "./cobalt";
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
  options: {
    rawQuery?: string;
    preferPersian?: boolean;
    instrumental?: boolean;
    signal?: AbortSignal;
  }
): Promise<{ mp3: SourcedMp3; fallbacks?: SourcedMp3[]; track: IdentifiedTrack } | null> {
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
      resolveDirectCatalogAudio(track, rawQuery).catch(() => null),
      ytQuery
        ? searchYoutubeTrack(ytQuery, {
            signal: options.signal,
            expectedTitle: track.title,
            expectedArtist: track.artist,
          }).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (catalogHit) {
      return {
        mp3: catalogHit.primary,
        fallbacks: catalogHit.fallbacks,
        track: {
          ...track,
          durationSec: track.durationSec ?? catalogHit.primary.durationSec,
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
        durationSec: track.durationSec ?? ytTrack.durationSec,
        coverUrl: track.coverUrl ?? ytTrack.coverUrl,
      };
    }
  }

  // گام ۲: Cobalt اختصاصی (وقتی COBALT_API_URL / COBALT_API_KEY تنظیم شده یا موک تست)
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

  // گام ۳: موتور چندمنبعی با مسابقهٔ سرعت (ساندکلاد/جیوساون اول، بعد کانورتورهای یوتیوب)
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

  // گام ۴ (آخرین مرجع): سایت‌های ایرانی با MP3 مستقیم 320kbps
  if (preferPersian && !instrumental) {
    const persianQueries = buildPersianSearchQueries({
      artist: track.artist,
      title: track.title,
      rawQuery,
    });

    if (persianQueries.length > 0) {
      const persianHit = await searchPersianMp3(persianQueries);
      if (persianHit && matchesRequestedTrack(persianHit, { artist: track.artist, title: track.title })) {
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

  return null;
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
    rawQuery: cacheAlias,
  };
}

export async function resolveMusicFromText(
  rawQuery: string,
  options?: { bypassCache?: boolean; deadlineMs?: number }
): Promise<MusicResolution> {
  return withDeadline(
    (signal) => resolveMusicFromTextInternal(rawQuery, options, signal),
    options?.deadlineMs ?? MUSIC_RESOLVE_DEADLINE_MS,
    () => ({ kind: "not-found", reason: "timeout" }) as MusicResolution
  );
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
    const spCandidates = await searchSpotifyTracks(query).catch(() => []);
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
          rawQuery: query,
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
          coverUrl: directPersian.coverUrl,
          identifiedBy: "query",
        };

        if (!bypassCache) {
          const cached = await lookupMusicCache({ cacheKey: directTrack.cacheKey, rawQuery: query });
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
  return withDeadline(
    (signal) => resolveMusicFromMediaInternal(mediaBuffer, options, signal),
    MUSIC_RESOLVE_DEADLINE_MS,
    () => ({ kind: "not-found", reason: "timeout" }) as MusicResolution
  );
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
  };
}
