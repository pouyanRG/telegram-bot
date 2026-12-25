import {
  lookupMusicByQueryAlias,
  lookupMusicCache,
  invalidateMusicCache,
} from "./cache";
import { buildPersianSearchQueries, findPersianSongs } from "./persian";
import {
  enrichTrackMetadata,
  fetchYoutubeOembed,
  fetchYoutubePageMeta,
  pickBestSpotifyTrack,
  resolveSoundCloudLinkTrack,
  resolveSpotifyLinkMeta,
  resolveTrackFromLyricsLrclib,
  searchSoundCloudMp3,
  searchSpotifyTracks,
  type MusicMetaEnrichment,
  type SpotifyTrackRef,
} from "./providers";
import { identifyFromFilenameHint, identifyWithShazam } from "./shazam";
import { artistGuessedFromFile, buildSongTarget, compareSongs, displayIdentity, identityContradictsText, identityMislabels, songTokens, typedSongName } from "./songMatch";
import {
  buildTrackCacheKey,
  classifyUserInput,
  cleanTrackQuery,
  isGenericMusicArtist,
  isDurationWithinTolerance,
  isLikelyInstrumental,
  isLikelyPersianTrack,
  isPersianText,
  isStrictMatchEnabled,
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
import { enqueueMasterUpgrade, findMasterDelivery } from "./masterLibrary";

export type MusicResolution =
  | { kind: "cache-hit"; entry: CachedMusicEntry; rawQuery?: string }
  | {
      kind: "sourced";
      track: IdentifiedTrack;
      mp3: SourcedMp3;
      /** بقیهٔ نسخه‌های درستِ همین جستجو، اگر دانلود اولی شکست خورد */
      alternatives?: SourcedMp3[];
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
      reason:
        | "shazam_no_match"
        | "track_not_found"
        | "mp3_not_found"
        /** حالت ۳۲۰: آهنگ شناسایی شد ولی مستر lossless تأییدشده ندارد */
        | "master_not_found"
        | "timeout";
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

/** سقف زمانی کل درخواست (I-01)؛ با AbortController + race اعمال می‌شود */
export const MUSIC_RESOLVE_DEADLINE_MS = 28_000;
/** سهم جستجو از همان ۲۸ ثانیه؛ بقیه برای دانلود و آپلود فایل می‌ماند. */
export const MUSIC_SEARCH_BUDGET_MS = 20_000;
/** وقتی ساندکلاد نسخهٔ درست دارد، سایت‌های فارسی فقط تا این لحظه فرصت آوردن کیفیت بالاتر دارند. */
const PERSIAN_UPGRADE_WAIT_MS = 7_000;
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

/** متادیتای گرفته‌شده فقط روی همان آهنگی می‌نشیند که برایش گرفته شده؛ آهنگ دیگر، جستجوی تازه می‌خواهد. */
async function enrichSourcedTrack(
  track: IdentifiedTrack,
  identified: IdentifiedTrack | null,
  pending: Promise<MusicMetaEnrichment | null> | null,
  rawQuery: string
): Promise<IdentifiedTrack> {
  const enrichment = pending && track.cacheKey === identified?.cacheKey ? pending : startMetadataEnrichment(track, rawQuery);
  return applyMetadataEnrichment(track, await settleEnrichmentBriefly(enrichment));
}

export interface SourceTrackOptions {
  /** متن خود کاربر؛ برای لینک و فایل صوتی خالی است تا فقط با عنوان/متادیتا جستجو شود */
  rawQuery?: string;
  preferPersian?: boolean;
  instrumental?: boolean;
  /** حالت ۳۲۰: فقط مستر تأییدشده؛ هیچ منبع lossy حتی جست‌وجو هم نمی‌شود */
  masterOnly?: boolean;
  signal?: AbortSignal;
  /** منابعی که همین درخواست امتحانشان کرده و فایلشان تحویل‌پذیر نبوده */
  exclude?: ReadonlySet<SourcedMp3["source"]>;
}

type SourcedTrack = { mp3: SourcedMp3; alternatives: SourcedMp3[]; track: IdentifiedTrack };

/**
 * هویت نهاییِ فایل انتخاب‌شده. اگر فایل همان آهنگِ شناسایی‌شده باشد هویت قفل می‌ماند؛ اگر
 * فقط با متن کاربر جور باشد، شناسهٔ یوتیوب/اسپاتیفای آهنگ دیگری نباید روی آن بنشیند.
 */
/** همان فایل، با آنچه منبعش دربارهٔ هنرمندش گفته؛ تگ خودِ فایل هم وقتی منبع چیزی نگفته */
export const mp3Credit = (mp3: Pick<SourcedMp3, "title" | "artist" | "credit">) => ({
  ...mp3.credit,
  title: mp3.credit?.title ?? mp3.title,
  artist: mp3.credit?.artist ?? mp3.artist,
});

/** «Hello» که فقط آهنگِ همنامش پیدا شد: «Unknown Artist — Hello»، نه «Justrumental — Hello» */
function plainTrackName(track: IdentifiedTrack, rawQuery?: string): IdentifiedTrack {
  const typed = typedSongName(rawQuery);
  if (!typed) return track;
  const target = buildSongTarget(track, rawQuery);
  if (!target.requests.length || !target.requests.every((request) => !request.singers.length && !request.persian)) return track;
  const artist = artistGuessedFromFile(target, track.artist) || isGenericMusicArtist(track.artist) ? "Unknown Artist" : track.artist;
  return { ...track, artist, title: typed, cacheKey: buildTrackCacheKey(artist, typed) };
}

/**
 * «Hello» یا «Billie Jean» که به‌تنهایی نوشته شده: نام آهنگ است، نه «Billie Jean — Billie Jean» یا «Hello — Justrumental»
 * که خودِ فایل گفته. نامِ متن کاربر نشان داده می‌شود و فایلی که خوانندهٔ شناخته‌شده‌ای نامیده (کاور) خودش را می‌گوید.
 * وقتی خواننده در متن کاربر نیست و شناخته هم نشد، فایل آهنگِ کس دیگری است (بیلی آیلیش، ادل یا مایکل جکسون):
 * آن فایل فرستاده نمی‌شود؛ درخواست پیدا‌نشد است، نه یک فایلِ بی‌نام.
 */
export function plainNameIdentity(
  track: IdentifiedTrack,
  mp3: SourcedMp3,
  rawQuery?: string
): Pick<IdentifiedTrack, "artist" | "title" | "cacheKey"> | "uncredited" | null {
  const typed = typedSongName(rawQuery);
  if (!typed) return null;
  const target = buildSongTarget(track, rawQuery);
  if (!target.requests.length || !target.requests.every((request) => !request.singers.length && !request.persian)) return null;
  const guessed = (text: string) => songTokens(text).join(" ") === songTokens(typed).join(" ");
  if (!guessed(track.title) && !guessed(mp3.title ?? "")) return null;
  if (isGenericMusicArtist(track.artist) || artistGuessedFromFile(target, mp3.artist ?? "")) return "uncredited";
  return { artist: track.artist, title: typed, cacheKey: buildTrackCacheKey(track.artist, typed) };
}

function trackForHit(track: IdentifiedTrack, mp3: SourcedMp3, rawQuery?: string): IdentifiedTrack {
  const targetTrack = track.identifiedBy === "query" && mp3.queryIdentity
    ? {
        ...track,
        ...mp3.queryIdentity,
        cacheKey: buildTrackCacheKey(mp3.queryIdentity.artist, mp3.queryIdentity.title),
      }
    : track;
  const target = buildSongTarget(targetTrack, rawQuery);
  // فایل همان آهنگ است؛ آنچه منبعش دربارهٔ هنرمندش گفته برای بررسی شزم نگه داشته می‌شود
  const credited = { credit: mp3.credit ?? mp3Credit(mp3) };
  if (track.identifiedBy !== "query" && mp3.match?.sameAsIdentity !== false && !identityMislabels(target, mp3)) {
    const youtubeDuration = track.identifiedBy === "youtube";
    return {
      ...track,
      ...credited,
      rawQuery: rawQuery ?? track.rawQuery,
      durationSec: youtubeDuration ? mp3.durationSec : track.durationSec,
      coverUrl: track.coverUrl ?? mp3.coverUrl,
      coverThumbUrl: track.coverThumbUrl ?? mp3.coverThumbUrl,
      releaseDate: track.releaseDate ?? mp3.releaseDate,
    };
  }
  const { artist, title } = displayIdentity(target, mp3);
  return {
    title,
    artist,
    cacheKey: buildTrackCacheKey(artist, title),
    isPersian: isPersianText(`${artist} ${title} ${rawQuery ?? ""}`) || isLikelyPersianTrack(artist, title, rawQuery),
    durationSec: mp3.durationSec,
    coverUrl: mp3.coverUrl,
    coverThumbUrl: mp3.coverThumbUrl,
    releaseDate: mp3.releaseDate,
    ...credited,
    rawQuery: rawQuery ?? track.rawQuery,
    identifiedBy: "catalog",
    confidence: "high",
  };
}

/** فایلی که فرستاده می‌شود با این نام، یا درخواستِ بدون خواننده‌ای که فقط آهنگِ کس دیگری پیدا شد (null) */
function withPlainName(track: IdentifiedTrack, mp3: SourcedMp3, rawQuery?: string): IdentifiedTrack | null {
  const plain = plainNameIdentity(track, mp3, rawQuery);
  if (plain === "uncredited") return null;
  return plain ? { ...track, ...plain } : track;
}

/**
 * انتخاب منبع: مستر تأییدشده، وگرنه (حالت «بهترین نسخهٔ موجود») ساندکلاد و سایت‌های فارسی
 * هم‌زمان. اول فقط نسخه‌های درست می‌مانند، بعد بین آن‌ها بیت‌ریت بالاتر برنده است.
 */
export async function sourceMp3ForTrack(
  track: IdentifiedTrack,
  options: SourceTrackOptions
): Promise<SourcedTrack | null> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const { rawQuery, instrumental = false, masterOnly = false, exclude, signal } = options;
    const preferPersian =
      options.preferPersian ??
      (track.isPersian || isLikelyPersianTrack(track.artist, track.title, rawQuery));
    const emitStage = (status: "success" | "empty", mp3: SourcedMp3 | null) =>
      emitMusicEvent({
        event: "music_resolve",
        stage: "source_mp3",
        status,
        failureReason: mp3 ? null : masterOnly ? "master_not_found" : "mp3_not_sourced",
        startedAt,
        details: {
          operation: "sourceMp3ForTrack",
          masterOnly,
          preferredPersian: Boolean(preferPersian),
          instrumental,
          source: mp3?.source ?? null,
          fileExtension: mp3?.fileExtension ?? null,
          kbps: mp3?.kbps ?? null,
          matchBasis: mp3?.match?.basis ?? null,
          matchConfidence: mp3?.match?.confidence ?? null,
        },
      });
    const reportFailure = (stage: string, operation: string) => (error: unknown) => {
      const safe = classifyFetchError(error);
      emitMusicEvent({
        event: "music_resolve",
        stage,
        status: "failure",
        failureReason: safe.failureReason,
        startedAt,
        details: { operation, ...safe },
      });
      return null;
    };

    if (!exclude?.has("master")) {
      const master = await findMasterDelivery(track);
      if (master) {
        emitStage("success", master.mp3);
        return { mp3: master.mp3, alternatives: [], track };
      }
    }
    if (masterOnly) {
      emitStage("empty", null);
      return null;
    }

    const soundCloud = exclude?.has("soundcloud")
      ? Promise.resolve(null)
      : searchSoundCloudMp3(track, rawQuery, signal).catch(reportFailure("catalog_lookup", "searchSoundCloudMp3"));

    let persian: Promise<SourcedMp3[]> = Promise.resolve([]);
    let upgradeTimer: ReturnType<typeof setTimeout> | undefined;
    if (preferPersian && !instrumental && track.identifiedBy !== "shazam" && !exclude?.has("persian")) {
      const enough = new AbortController();
      persian = findPersianSongs(
        buildSongTarget(track, rawQuery),
        buildPersianSearchQueries({ artist: track.artist, title: track.title, rawQuery }),
        signal ? AbortSignal.any([signal, enough.signal]) : enough.signal
      ).catch((error: unknown) => reportFailure("persian_search", "findPersianSongs")(error) ?? []);
      void soundCloud.then((hit) => {
        if (!hit?.match?.confidence) return;
        upgradeTimer = setTimeout(() => enough.abort(), Math.max(0, startedAt + PERSIAN_UPGRADE_WAIT_MS - Date.now()));
      });
    }

    const [soundCloudHit, persianHits] = await Promise.all([soundCloud, persian]);
    clearTimeout(upgradeTimer);
    const [mp3, ...alternatives] = [soundCloudHit, ...persianHits]
      .filter((hit): hit is SourcedMp3 => hit !== null)
      .sort(compareSongs);
    if (!mp3) {
      emitStage("empty", null);
      return null;
    }
    const chosen = withPlainName(trackForHit(track, mp3, rawQuery), mp3, rawQuery);
    if (!chosen) {
      emitStage("empty", null);
      return null;
    }
    emitStage("success", mp3);
    const kept = alternatives.filter((other) => plainNameIdentity(trackForHit(track, other, rawQuery), other, rawQuery) !== "uncredited");
    return { mp3, alternatives: kept, track: chosen };
  });
}

/** هویت ترک از هر نوع نتیجه؛ ورودی کش فقط هویت می‌دهد، نه کیفیت. */
function resolvedIdentity(resolution: MusicResolution): IdentifiedTrack | null {
  if (resolution.kind === "sourced") return resolution.track;
  if (resolution.kind === "not-found") return resolution.track ?? null;
  if (resolution.kind !== "cache-hit") return null;
  const { entry } = resolution;
  return {
    title: entry.title,
    artist: entry.artist,
    cacheKey: entry.cacheKey,
    isPersian: isLikelyPersianTrack(entry.artist, entry.title),
    spotifyId: entry.spotifyId ?? undefined,
    youtubeId: entry.youtubeId ?? undefined,
    youtubeUrl: entry.youtubeUrl ?? undefined,
    durationSec: entry.durationSec ?? undefined,
    coverUrl: entry.coverUrl ?? undefined,
    coverThumbUrl: entry.coverThumbUrl ?? undefined,
    releaseDate: entry.releaseDate ?? undefined,
    identifiedBy: "catalog",
    confidence: "high",
  };
}

/**
 * تنها خروجی resolve. همهٔ مسیرها (کش، لینک مستقیم ساندکلاد، fallback کاتالوگ و…) از
 * این‌جا رد می‌شوند، پس در حالت ۳۲۰ هیچ مسیری نمی‌تواند فایل غیرمستر بیرون بدهد.
 */
async function applyMasterPolicy(
  resolution: MusicResolution,
  options: { masterOnly?: boolean; bypassCache?: boolean }
): Promise<MusicResolution> {
  const track = resolvedIdentity(resolution);
  if (!track) return resolution;
  const alreadyMaster = resolution.kind === "sourced" && resolution.mp3.source === "master";
  // مسیر not-found قبلاً در sourceMp3ForTrack مستر را پرسیده است.
  const master = resolution.kind === "not-found" ? null : await findMasterDelivery(track);
  if (master) {
    const rawQuery = resolution.kind === "not-found" ? undefined : resolution.rawQuery;
    return master.entry && !options.bypassCache
      ? { kind: "cache-hit", entry: master.entry, rawQuery }
      : { kind: "sourced", track, mp3: master.mp3, rawQuery };
  }
  if (alreadyMaster) return resolution;
  await enqueueMasterUpgrade(track);
  return options.masterOnly ? { kind: "not-found", reason: "master_not_found", track } : resolution;
}

async function resolveMusicFromLink(
  link: ParsedMusicLink,
  options: { bypassCache?: boolean; masterOnly?: boolean },
  signal?: AbortSignal
): Promise<MusicResolution> {
  const { masterOnly } = options;
  const bypassCache = Boolean(options.bypassCache);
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
      const allowedCachedSource = ytCacheHit?.source === "soundcloud";
      if (ytCacheHit && allowedCachedSource) return { kind: "cache-hit", entry: ytCacheHit, rawQuery: link.url };
      if (ytCacheHit) await invalidateMusicCache(ytCacheHit.cacheKey, ytCacheHit.youtubeId, link.url);
    }

    // Metadata belongs to the linked item, but ordinary YouTube video audio is
    // never a permitted source.: oEmbed رسمی ← oEmbed جایگزین/تگ‌های صفحه.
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
      signal,
      preferPersian: track.isPersian,
      instrumental: isLikelyInstrumental(`${track.artist} ${track.title}`),
      masterOnly,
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
      alternatives: sourced.alternatives,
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
      signal,
      preferPersian: enrichedTrack.isPersian,
      instrumental: isLikelyInstrumental(`${enrichedTrack.artist} ${enrichedTrack.title}`),
      masterOnly,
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
      alternatives: sourced.alternatives,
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
    signal,
    preferPersian: scResolved.track.isPersian,
    instrumental: isLikelyInstrumental(`${scResolved.track.artist} ${scResolved.track.title}`),
    masterOnly,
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
    alternatives: sourced.alternatives,
    rawQuery: cacheAlias,
  };
}

export async function resolveMusicFromText(
  rawQuery: string,
  options?: { bypassCache?: boolean; deadlineMs?: number; masterOnly?: boolean }
): Promise<MusicResolution> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const resolution = await withDeadline(
      async (signal) => applyMasterPolicy(
        await resolveMusicFromTextInternal(rawQuery, options, signal),
        options ?? {}
      ),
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
    },
  });
}

async function resolveMusicFromTextInternal(
  rawQuery: string,
  options: { bypassCache?: boolean; masterOnly?: boolean } | undefined,
  signal?: AbortSignal
): Promise<MusicResolution> {
  const bypassCache = Boolean(options?.bypassCache);
  const masterOnly = Boolean(options?.masterOnly);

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
    return await resolveMusicFromLink(musicLink, options ?? {}, signal);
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
      const typed = typedSongName(query);
      const plain = typed ? withPlainName(lrTrack, { title: lrTrack.title, artist: lrTrack.artist } as SourcedMp3, query) : lrTrack;
      if (!plain) return { kind: "not-found", reason: "mp3_not_found", track: plainTrackName(lrTrack, query) };
      if (!bypassCache) {
        const cached = await lookupMusicCache({
          cacheKey: plain.cacheKey,
          expectedDurationSec: plain.durationSec,
          rawQuery: query,
          expectedIdentity: expectedIdentityOf(plain),
        });
        if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
      }
      const enrichPromise = startMetadataEnrichment(lrTrack, query);
      const sourced = await sourceMp3ForTrack(lrTrack, {
        rawQuery: query,
        preferPersian: persianQuery || lrTrack.isPersian,
        instrumental: false,
        masterOnly,
        signal,
      });
      if (sourced) {
        return {
          kind: "sourced",
          track: applyMetadataEnrichment(sourced.track, await settleEnrichmentBriefly(enrichPromise)),
          mp3: sourced.mp3,
          alternatives: sourced.alternatives,
          rawQuery: query,
          allowLyricAlias: true,
        };
      }
      return { kind: "not-found", reason: "mp3_not_found", track: plain };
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
    if (spBest && !identityContradictsText(spBest, query)) {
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
        isrc: spBest.isrc,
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
        masterOnly,
        signal,
      });
      if (sourced) {
        return {
          kind: "sourced",
          track: await enrichSourcedTrack(sourced.track, spTrack, enrichPromise, query),
          mp3: sourced.mp3,
          alternatives: sourced.alternatives,
          rawQuery: query,
        };
      }
      return { kind: "not-found", reason: "mp3_not_found", track: plainTrackName(spTrack, query) };
    }
  }

  // Step 1: Identify canonical track via youtube-sr (با آستانهٔ اطمینان؛ نتیجهٔ ضعیف null است)
  const track = await searchYoutubeTrack(query, { signal, expectedTitle: requested?.title, expectedArtist: expectedRequest?.artist });

  // یوتیوب چیزی نداد، یا آهنگ دیگری از همان خواننده داد («تقدیر» ← «سرنوشت»): فقط متن کاربر ملاک است.
  if (!track || identityContradictsText(track, query)) {
    // masterOnly این‌جا اعمال نمی‌شود چون این مرحله فقط هویت را پیدا می‌کند؛ applyMasterPolicy خروجی را می‌بندد.
    const found = await sourceMp3ForTrack(
      { ...parsedQuery, cacheKey: buildTrackCacheKey(parsedQuery.artist, parsedQuery.title), isPersian: persianQuery, identifiedBy: "query" },
      { rawQuery: query, preferPersian: persianQuery, instrumental, signal }
    );
    if (!found) return { kind: "not-found", reason: "track_not_found" };
    if (!bypassCache) {
      const cached = await lookupMusicCache({
        cacheKey: found.track.cacheKey,
        expectedDurationSec: found.track.durationSec,
        rawQuery: query,
        expectedIdentity: expectedIdentityOf(found.track),
      });
      if (cached) return { kind: "cache-hit", entry: cached, rawQuery: query };
    }
    return {
      kind: "sourced",
      track: await enrichSourcedTrack(found.track, null, null, query),
      mp3: found.mp3,
      alternatives: found.alternatives,
      rawQuery: query,
    };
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
    masterOnly,
    signal,
  });

  if (!sourced) {
    return {
      kind: "not-found",
      reason: "mp3_not_found",
      track: plainTrackName(applyMetadataEnrichment(track, await settleEnrichmentBriefly(enrichPromise)), query),
    };
  }

  const chosen = withPlainName(await enrichSourcedTrack(sourced.track, track, enrichPromise, query), sourced.mp3, query);
  if (!chosen) return { kind: "not-found", reason: "mp3_not_found", track: plainTrackName(track, query) };
  return {
    kind: "sourced",
    track: chosen,
    mp3: sourced.mp3,
    alternatives: sourced.alternatives,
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
    isrc: catalogTrack.isrc ?? base.isrc,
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
    masterOnly?: boolean;
    deadlineMs?: number;
    /** Only true for Telegram audio files, not voice notes or short video clips. */
    fullTrack?: boolean;
  }
): Promise<MusicResolution> {
  return withinMusicScope(async () => {
    const startedAt = Date.now();
    const resolution = await withDeadline(
      async (signal) => applyMasterPolicy(
        await resolveMusicFromMediaInternal(mediaBuffer, options, signal),
        options ?? {}
      ),
      options?.deadlineMs ?? MUSIC_RESOLVE_DEADLINE_MS,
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
        masterOnly?: boolean;
        fullTrack?: boolean;
      }
    | undefined,
  signal?: AbortSignal
): Promise<MusicResolution> {
  const masterOnly = Boolean(options?.masterOnly);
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
    if (cached && track.identifiedBy === "shazam" && cached.source !== "soundcloud") {
      // Old cache entries may point at a disallowed source. Never replay those for an audio-identify request.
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
    masterOnly,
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
    alternatives: sourced.alternatives,
  };
}
