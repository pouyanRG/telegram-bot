import { createHash } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import { getDb } from "../db";
import { getRedis } from "../rateLimit";
import { cache, musicCache } from "../schema";
import { pickBestSpotifyTrack } from "./providers";
import {
  isCompleteMusicVideoDuration,
  isMusicVideoDurationAcceptable,
} from "./musicVideoRules";
import {
  extractSafeError,
  notifyDiagnostic,
  type CacheLayerTrace,
  type YoutubeVideoCacheObserver,
  type YoutubeVideoCacheTrace,
} from "./spotifyMusicVideoDiagnostics";
import {
  emitMusicEvent,
  emitMusicFailure,
  hashMusicIdentifier,
} from "./musicDiagnostics";
import {
  buildQueryHashKey,
  buildTrackCacheKey,
  classifyUserInput,
  isGenericMusicArtist,
  isSafeHttpUrl,
  isDurationWithinTolerance,
  normalizeMusicText,
  type CachedMusicEntry,
  type DeliveredQuality,
  type IdentifiedTrack,
} from "./types";

export const MUSIC_CACHE_VERSION = 5;
const CURRENT_CACHE_VERSION = MUSIC_CACHE_VERSION;
const MIN_CACHED_TRACK_DURATION_SEC = 35;
const MAX_CACHED_TRACK_DURATION_SEC = 15 * 60;
const DB_TRACK_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
/** مسترها در music_deliveries هستند، نه این‌جا؛ ورودی‌های کانورتورهای حذف‌شده هم نامعتبرند. */
const VALID_AUDIO_SOURCES = new Set(["persian", "soundcloud"]);
// High-confidence identities map to score 3 (the conservative >=0.85 tier).
// Medium-confidence YouTube/query guesses must not create a reusable alias.
const ALIAS_MIN_QUALITY_SCORE = 3;

const ALIAS_STOP_WORDS = new Set([
  "a", "an", "the", "song", "music", "lyrics", "lyric", "official", "audio", "video",
  "new", "download", "آهنگ", "اهنگ", "موزیک", "ترانه", "جدید", "دانلود", "متن",
]);
const DOMAIN_LIKE_RE = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i;

function queryTokens(value: string): string[] {
  return normalizeMusicText(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !ALIAS_STOP_WORDS.has(token));
}

function isUrlQuery(rawQuery: string): boolean {
  const value = rawQuery.trim();
  if (!value) return false;
  return (
    /\b[a-z][a-z0-9+.-]*:\/\/|\bwww\./i.test(value) ||
    /(?:^|[\s(<])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#][^\s<>"'`)]+)?(?=$|[\s)>.,;!?])/i.test(value)
  );
}

function queryIdentifiesTrack(rawQuery: string, entry: Pick<CachedMusicEntry, "artist" | "title">): boolean {
  if (!entry.artist || !entry.title || !rawQuery.trim()) return false;
  if (isGenericArtist(entry.artist)) return false;
  if (rawQuery.trim().length < 5) return false;
  const queryTokensList = queryTokens(rawQuery);
  if (queryTokensList.length < 2) return false;
  if (
    recordingVariantTokens(rawQuery).sort().join(" ") !==
    recordingVariantTokens(entry.title).sort().join(" ")
  ) return false;
  const query = new Set(queryTokensList);
  const artistTokens = queryTokens(entry.artist);
  const titleTokens = queryTokens(entry.title);
  if (!query.size || !artistTokens.length || !titleTokens.length) return false;

  const artistMatches = artistTokens.filter((token) => query.has(token)).length;
  const artistCoverage = artistMatches / artistTokens.length;
  const titleMatches = titleTokens.filter((token) => query.has(token)).length;
  const titleCoverage = titleMatches / titleTokens.length;
  const titleIsSpecific = titleTokens.length >= 3
    ? titleMatches >= 3 && titleCoverage >= 0.75
    : titleCoverage === 1;

  return artistMatches > 0 && artistCoverage >= 0.6 && titleIsSpecific;
}

const RECORDING_VARIANT_TOKENS = new Set([
  "live", "remix", "remixed", "acoustic", "slowed", "speed", "sped", "up", "nightcore",
  "reverb", "remaster", "remastered", "radio", "edit", "extended", "mix", "instrumental",
  "karaoke", "cover", "demo", "version", "unplugged",
]);

export function recordingVariantTokens(value: string): string[] {
  return queryTokens(value).filter((token) => RECORDING_VARIANT_TOKENS.has(token));
}

function expectedIdentityMatches(
  entry: CachedMusicEntry,
  expected?: { artist?: string; title?: string; durationSec?: number }
): boolean {
  if (!expected) return true;
  if (expected.durationSec && !durationMatches(entry, expected.durationSec)) return false;
  if (!expected.artist?.trim() && !expected.title?.trim()) return true;
  if (!expected.artist?.trim() || !expected.title?.trim()) return false;

  const expectedVariants = recordingVariantTokens(expected.title).sort();
  const candidateVariants = recordingVariantTokens(entry.title).sort();
  if (expectedVariants.join(" ") !== candidateVariants.join(" ")) return false;

  return Boolean(pickBestSpotifyTrack(
    [{
      spotifyId: "cache-entry",
      spotifyUrl: "",
      artist: entry.artist,
      title: entry.title,
      durationSec: entry.durationSec ?? undefined,
    }],
    {
      artist: isGenericMusicArtist(expected.artist) ? undefined : expected.artist,
      title: expected.title,
    }
  ));
}

/**
 * Text aliases are only safe for specific artist+title queries backed by a
 * catalog/Shazam/YouTube identity. URL and lyric inputs always use their own
 * provider/track resolution path instead of becoming a many-to-one text alias.
 */
function shouldSaveQueryAlias(
  rawQuery: string | undefined,
  entry: Pick<CachedMusicEntry, "artist" | "title">,
  qualityScore: number
): boolean {
  if (!rawQuery?.trim() || isUrlQuery(rawQuery)) return false;
  if (classifyUserInput(rawQuery).kind === "lyrics") return false;
  if (qualityScore < ALIAS_MIN_QUALITY_SCORE) return false;
  return queryIdentifiesTrack(rawQuery, entry);
}

const REDIS_TRACK_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const REDIS_QUERY_TTL_SEC = 60 * 60 * 24 * 2; // 2 days
const DB_QUERY_ALIAS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const trackRedisKey = (cacheKey: string) => `music:track:${cacheKey}`;
const ytRedisKey = (youtubeId: string) => `music:yt:${youtubeId}`;
const queryRedisKey = (rawQuery: string) => `music:q:${buildQueryHashKey(rawQuery)}`;
const queryDbAliasKey = (rawQuery: string) => `music_q:${buildQueryHashKey(rawQuery)}`;
const aliasReverseRedisKey = (cacheKey: string) => `music:aliases_of:${cacheKey}`;
/**
 * جدول music_cache ستون جداگانه‌ای برای تاریخ انتشار و file_id کاور ندارد؛
 * این داده‌های جانبی سازگار با اسکیمای فعلی در جدول jsonb موجودِ `cache` ذخیره می‌شوند.
 */
const trackMetaDbKey = (cacheKey: string) =>
  `music_meta:${createHash("sha256").update(cacheKey).digest("hex").slice(0, 32)}`;

type MusicTrackMeta = {
  releaseDate?: string | null;
  coverFileId?: string | null;
  coverThumbUrl?: string | null;
  spotifyId?: string | null;
  cacheVersion?: number | null;
  qualityScore?: number | null;
  quality?: DeliveredQuality | null;
};

/** داده از Redis/jsonb می‌آید؛ شکل نامعتبر یعنی «کیفیت نامعلوم» و کپشن بدون خط Quality. */
function coerceQuality(value: unknown): DeliveredQuality | null {
  const raw = value as Partial<DeliveredQuality> | null | undefined;
  if (!raw || typeof raw.codec !== "string" || !Number.isFinite(raw.kbps)) return null;
  // origin = lossless فقط برای مستر معنی دارد و مستر در این کش ذخیره نمی‌شود.
  if (raw.origin !== "reencoded" && raw.origin !== "unverified") return null;
  return { codec: raw.codec.slice(0, 12), kbps: raw.kbps!, constantBitrate: raw.constantBitrate === true, origin: raw.origin };
}

function coerceDateString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 40) return null;
  return trimmed;
}

function coerceMetaObject(value: unknown): MusicTrackMeta | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const meta: MusicTrackMeta = {
    releaseDate: coerceDateString(raw.releaseDate),
    coverFileId: coerceDateString(raw.coverFileId),
    coverThumbUrl: coerceDateString(raw.coverThumbUrl),
    spotifyId: coerceDateString(raw.spotifyId),
    cacheVersion:
      typeof raw.cacheVersion === "number" && Number.isInteger(raw.cacheVersion)
        ? raw.cacheVersion
        : null,
    qualityScore:
      typeof raw.qualityScore === "number" && Number.isFinite(raw.qualityScore)
        ? raw.qualityScore
        : null,
    quality: coerceQuality(raw.quality),
  };
  if (
    !meta.releaseDate && !meta.coverFileId && !meta.coverThumbUrl && !meta.spotifyId &&
    meta.cacheVersion === null && meta.qualityScore === null
  ) return null;
  return meta;
}

function isGenericArtist(value: string): boolean {
  return isGenericMusicArtist(value);
}

function isCacheEntryHealthy(entry: CachedMusicEntry): boolean {
  const title = entry.title?.trim() ?? "";
  const artist = entry.artist?.trim() ?? "";
  const duration = entry.durationSec;
  if (entry.cacheVersion !== CURRENT_CACHE_VERSION) return false;
  if (!entry.cacheKey || !entry.telegramFileId?.trim() || !entry.source?.trim()) return false;
  if (!VALID_AUDIO_SOURCES.has(entry.source)) return false;
  if (typeof entry.qualityScore !== "number" || !Number.isFinite(entry.qualityScore)) return false;
  if (entry.qualityScore < 1 || entry.qualityScore > 3) return false;
  if (title.length < 2 || artist.length < 2) return false;
  if (/^(?:unknown track|untitled)$/i.test(title) || /^track\s+[a-z0-9_-]{10,20}$/i.test(title)) return false;
  if (/^(?:https?:\/\/|www\.|@)/i.test(artist) || isSafeHttpUrl(artist) || DOMAIN_LIKE_RE.test(artist)) return false;
  if (/^(?:https?:\/\/|www\.)/i.test(title) || isSafeHttpUrl(title) || DOMAIN_LIKE_RE.test(title)) return false;
  if (/\.(?:mp3|m4a|mp4|ogg|opus|wav|flac|aac)$/i.test(title)) return false;
  if (/^(?:voice[_ -]?|aud[-_])/i.test(title)) return false;
  if (typeof duration !== "number" || !Number.isFinite(duration)) return false;
  if (duration < MIN_CACHED_TRACK_DURATION_SEC || duration > MAX_CACHED_TRACK_DURATION_SEC) return false;
  if (isGenericArtist(artist) && !entry.spotifyId && !entry.youtubeId) return false;

  const expectedKey = buildTrackCacheKey(
    artist,
    title,
    entry.youtubeId ?? undefined,
    entry.spotifyId ?? undefined
  );
  return expectedKey === entry.cacheKey;
}

export function isDeliveredMusicDurationValid(
  actualDurationSec: number | null | undefined,
  expectedDurationSec?: number | null
): boolean {
  if (
    typeof actualDurationSec !== "number" ||
    !Number.isFinite(actualDurationSec) ||
    actualDurationSec < MIN_CACHED_TRACK_DURATION_SEC ||
    actualDurationSec > MAX_CACHED_TRACK_DURATION_SEC
  ) return false;
  return isDurationWithinTolerance(actualDurationSec, expectedDurationSec, 30, 0.20);
}

function durationMatches(entry: CachedMusicEntry, expectedDurationSec?: number): boolean {
  if (!expectedDurationSec || expectedDurationSec <= 0) return true;
  return isDurationWithinTolerance(entry.durationSec, expectedDurationSec, 30);
}

function cacheIdentityMatches(
  entry: CachedMusicEntry,
  params: { cacheKey?: string; youtubeId?: string; spotifyId?: string }
): boolean {
  if (params.cacheKey && entry.cacheKey !== params.cacheKey) return false;
  if (params.youtubeId && entry.youtubeId !== params.youtubeId) return false;
  if (params.spotifyId && entry.spotifyId !== params.spotifyId) return false;
  return Boolean(params.cacheKey || params.youtubeId || params.spotifyId);
}

function parseCachedPayload(raw: unknown): CachedMusicEntry | null {
  if (!raw) return null;
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch (error) {
      emitMusicFailure({
        event: "music_cache",
        stage: "cache_lookup",
        error,
        failureReason: "cache_payload_invalid_json",
        level: "warn",
        details: { operation: "parseCachedPayload" },
      });
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const candidate = obj as Partial<CachedMusicEntry>;
  if (
    typeof candidate.cacheKey !== "string" ||
    typeof candidate.telegramFileId !== "string" ||
    !candidate.telegramFileId
  ) {
    return null;
  }
  return {
    cacheKey: candidate.cacheKey,
    title: typeof candidate.title === "string" ? candidate.title : "Unknown Track",
    artist: typeof candidate.artist === "string" ? candidate.artist : "Unknown Artist",
    source: typeof candidate.source === "string" ? candidate.source : "cache",
    spotifyId: typeof candidate.spotifyId === "string" ? candidate.spotifyId : null,
    youtubeId: candidate.youtubeId ?? null,
    youtubeUrl: candidate.youtubeUrl ?? null,
    mp3Url: candidate.mp3Url ?? null,
    telegramFileId: candidate.telegramFileId,
    durationSec: typeof candidate.durationSec === "number" ? candidate.durationSec : null,
    coverUrl: candidate.coverUrl ?? null,
    coverThumbUrl: typeof candidate.coverThumbUrl === "string" ? candidate.coverThumbUrl : null,
    coverFileId: typeof candidate.coverFileId === "string" ? candidate.coverFileId : null,
    releaseDate: coerceDateString(candidate.releaseDate),
    cacheVersion: typeof candidate.cacheVersion === "number" ? candidate.cacheVersion : null,
    qualityScore: typeof candidate.qualityScore === "number" ? candidate.qualityScore : null,
    quality: coerceQuality(candidate.quality),
  };
}

async function loadTrackMeta(cacheKey: string): Promise<MusicTrackMeta | null> {
  try {
    const [row] = await getDb()
      .select()
      .from(cache)
      .where(eq(cache.key, trackMetaDbKey(cacheKey)))
      .limit(1);
    return coerceMetaObject(row?.data);
  } catch (err) {
    console.warn("music meta lookup error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "track_meta",
      error: err,
      failureReason: "track_meta_load_failed",
      details: { cacheKeyHash: hashMusicIdentifier(cacheKey) },
    });
    return null;
  }
}

async function saveTrackMeta(cacheKey: string, meta: MusicTrackMeta): Promise<void> {
  const payload = coerceMetaObject(meta);
  if (!payload) return;
  try {
    await getDb()
      .insert(cache)
      .values({ key: trackMetaDbKey(cacheKey), data: payload })
      .onConflictDoUpdate({
        target: cache.key,
        set: { data: payload, updatedAt: new Date() },
      });
  } catch (err) {
    console.warn("music meta save error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "track_meta",
      error: err,
      failureReason: "track_meta_save_failed",
      details: { cacheKeyHash: hashMusicIdentifier(cacheKey) },
    });
  }
}

async function warmRedis(entry: CachedMusicEntry, rawQuery?: string) {
  const redis = getRedis();
  if (!redis) return;
  const payload = JSON.stringify(entry);
  try {
    const ops: Promise<unknown>[] = [
      redis.set(trackRedisKey(entry.cacheKey), payload, { ex: REDIS_TRACK_TTL_SEC }),
    ];
    if (entry.youtubeId) {
      ops.push(redis.set(ytRedisKey(entry.youtubeId), payload, { ex: REDIS_TRACK_TTL_SEC }));
    }
    const aliasAllowed = Boolean(
      shouldSaveQueryAlias(rawQuery, entry, entry.qualityScore ?? 0) &&
      await aliasCanBeWritten(rawQuery!, entry)
    );
    if (aliasAllowed) {
      const key = queryRedisKey(rawQuery!);
      const oldTarget = await redis.get<string>(key).catch((error: unknown) => {
        emitMusicFailure({
          event: "music_cache",
          stage: "redis_warm",
          error,
          failureReason: "redis_alias_target_read_failed",
          details: { cacheKeyHash: hashMusicIdentifier(entry.cacheKey) },
        });
        return null;
      });
      const redisIndex = redis as unknown as {
        sadd?: (key: string, ...members: string[]) => Promise<unknown>;
        srem?: (key: string, ...members: string[]) => Promise<unknown>;
        expire?: (key: string, seconds: number) => Promise<unknown>;
      };
      if (typeof oldTarget === "string" && oldTarget !== entry.cacheKey && redisIndex.srem) {
        ops.push(redisIndex.srem(aliasReverseRedisKey(oldTarget), key));
      }
      ops.push(redis.set(key, entry.cacheKey, { ex: REDIS_QUERY_TTL_SEC }));
      if (redisIndex.sadd) {
        ops.push(redisIndex.sadd(aliasReverseRedisKey(entry.cacheKey), key));
        if (redisIndex.expire) {
          ops.push(redisIndex.expire(aliasReverseRedisKey(entry.cacheKey), REDIS_TRACK_TTL_SEC));
        }
      }
    }
    await Promise.all(ops);
  } catch (err) {
    console.warn("music redis warm error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "redis_warm",
      error: err,
      failureReason: "redis_warm_failed",
      details: { cacheKeyHash: hashMusicIdentifier(entry.cacheKey) },
    });
  }
}

async function deleteQueryAlias(
  rawQuery: string,
  options: { redis?: boolean; database?: boolean } = {}
): Promise<void> {
  const removeRedis = options.redis !== false;
  const removeDatabase = options.database !== false;
  const redis = removeRedis ? getRedis() : null;
  const aliasKey = queryRedisKey(rawQuery);
  if (redis) {
    try {
      const mappedKey = await redis.get<string>(aliasKey);
      await redis.del(aliasKey);
      if (typeof mappedKey === "string") {
        const redisIndex = redis as unknown as {
          srem?: (key: string, ...members: string[]) => Promise<unknown>;
        };
        await redisIndex.srem?.(aliasReverseRedisKey(mappedKey), aliasKey);
      }
    } catch (err) {
      console.warn("music redis alias delete error:", err instanceof Error ? err.message : "unknown");
      emitMusicFailure({
        event: "music_cache",
        stage: "query_alias",
        error: err,
        failureReason: "redis_alias_delete_failed",
        details: { operation: "deleteQueryAlias" },
      });
    }
  }
  if (removeDatabase) {
    await getDb().delete(cache).where(eq(cache.key, queryDbAliasKey(rawQuery))).catch((err) => {
      console.warn("music db alias delete error:", err instanceof Error ? err.message : "unknown");
      emitMusicFailure({
        event: "music_cache",
        stage: "query_alias",
        error: err,
        failureReason: "db_alias_delete_failed",
        details: { operation: "deleteQueryAlias" },
      });
    });
  }
}

export async function lookupMusicByQueryAlias(
  rawQuery: string,
  expected?: { artist?: string; title?: string; durationSec?: number }
): Promise<CachedMusicEntry | null> {
  if (!rawQuery.trim()) return null;
  if (
    isUrlQuery(rawQuery) ||
    classifyUserInput(rawQuery).kind === "lyrics" ||
    rawQuery.trim().length < 5 ||
    queryTokens(rawQuery).length < 2
  ) {
    await deleteQueryAlias(rawQuery);
    return null;
  }

  // 1) Fast L1 path: Upstash Redis. A stale or mismatching alias is evicted,
  // then PostgreSQL is still checked in case it contains a newer mapping.
  const redis = getRedis();
  if (redis) {
    try {
      const mappedKey = await redis.get<string>(queryRedisKey(rawQuery));
      if (mappedKey && typeof mappedKey === "string") {
        const hit = await lookupMusicCache({
          cacheKey: mappedKey,
          rawQuery,
          expectedIdentity: expected,
          expectedDurationSec: expected?.durationSec,
        });
        if (
          hit &&
          queryIdentifiesTrack(rawQuery, hit) &&
          expectedIdentityMatches(hit, expected)
        ) return hit;
        await deleteQueryAlias(rawQuery, { database: false });
      }
    } catch (err) {
      console.warn("music redis query lookup error:", err instanceof Error ? err.message : "unknown");
      emitMusicFailure({
        event: "music_cache",
        stage: "query_alias",
        error: err,
        failureReason: "redis_query_lookup_failed",
        details: { operation: "lookupMusicByQueryAlias" },
      });
    }
  }

  // 2) Persistent L2 path: PostgreSQL `cache` table (`music_q:<hash>`)
  try {
    const [row] = await getDb()
      .select()
      .from(cache)
      .where(eq(cache.key, queryDbAliasKey(rawQuery)))
      .limit(1);

    const mappedKey = (row?.data as { cacheKey?: unknown } | undefined)?.cacheKey;
    if (typeof mappedKey !== "string" || !mappedKey) {
      if (row) await deleteQueryAlias(rawQuery);
      return null;
    }

    const aliasUpdatedAt = row.updatedAt instanceof Date ? row.updatedAt.getTime() : NaN;
    if (
      !Number.isFinite(aliasUpdatedAt) ||
      Date.now() - aliasUpdatedAt > DB_QUERY_ALIAS_MAX_AGE_MS ||
      aliasUpdatedAt > Date.now() + 5 * 60 * 1000
    ) {
      await deleteQueryAlias(rawQuery);
      return null;
    }

    const hit = await lookupMusicCache({
      cacheKey: mappedKey,
      rawQuery,
      expectedIdentity: expected,
      expectedDurationSec: expected?.durationSec,
    });
    if (!hit || !queryIdentifiesTrack(rawQuery, hit) || !expectedIdentityMatches(hit, expected)) {
      await deleteQueryAlias(rawQuery);
      return null;
    }
    return hit;
  } catch (err) {
    console.warn("music db query lookup error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "query_alias",
      error: err,
      failureReason: "db_query_lookup_failed",
      details: { operation: "lookupMusicByQueryAlias" },
    });
    return null;
  }
}

export async function lookupMusicCache(params: {
  cacheKey?: string;
  youtubeId?: string;
  spotifyId?: string;
  rawQuery?: string;
  expectedDurationSec?: number;
  expectedIdentity?: { artist?: string; title?: string; durationSec?: number };
}): Promise<CachedMusicEntry | null> {
  const { cacheKey, youtubeId, spotifyId, rawQuery, expectedDurationSec, expectedIdentity } = params;
  const redis = getRedis();
  if (!cacheKey && !youtubeId) return null;

  const acceptRedisPayload = async (key: string, raw: unknown): Promise<CachedMusicEntry | null> => {
    const hit = parseCachedPayload(raw);
    if (!hit) {
      if (raw !== null && raw !== undefined) await redis?.del(key);
      return null;
    }

    if (!isCacheEntryHealthy(hit)) {
      // Remove aliases to this row only when the corrupted payload actually
      // belongs to the requested identity. A misplaced payload must not evict
      // another otherwise healthy track's Redis keys.
      const staleKeys = new Set([key]);
      if (
        (cacheKey && hit.cacheKey === cacheKey) ||
        (youtubeId && hit.youtubeId === youtubeId)
      ) {
        staleKeys.add(trackRedisKey(hit.cacheKey));
        if (hit.youtubeId) staleKeys.add(ytRedisKey(hit.youtubeId));
      }
      await redis?.del(...staleKeys);
      return null;
    }

    if (!cacheIdentityMatches(hit, params)) {
      // Evict only a wrongly-indexed key. Do not delete the payload's own keys:
      // cacheKey/Spotify-ID mismatches can be a valid entry for another track.
      const isMisindexedTrackKey =
        Boolean(cacheKey) && key === trackRedisKey(cacheKey!) && hit.cacheKey !== cacheKey;
      const isMisindexedYoutubeKey =
        Boolean(youtubeId) && key === ytRedisKey(youtubeId!) && hit.youtubeId !== youtubeId;
      if (isMisindexedTrackKey || isMisindexedYoutubeKey) await redis?.del(key);
      return null;
    }

    return durationMatches(hit, expectedDurationSec) && expectedIdentityMatches(hit, expectedIdentity)
      ? hit
      : null;
  };

  // 1) Fast path: Upstash Redis; invalid/legacy payloads are evicted and the
  // authoritative database row is checked below.
  if (redis) {
    try {
      if (cacheKey) {
        const key = trackRedisKey(cacheKey);
        const hit = await acceptRedisPayload(key, await redis.get(key));
        if (hit) return hit;
      }
      if (youtubeId) {
        const key = ytRedisKey(youtubeId);
        const hit = await acceptRedisPayload(key, await redis.get(key));
        if (hit) return hit;
      }
    } catch (err) {
      console.warn("music redis lookup error:", err instanceof Error ? err.message : "unknown");
      emitMusicFailure({
        event: "music_cache",
        stage: "cache_lookup",
        error: err,
        failureReason: "redis_lookup_failed",
        details: {
          operation: "lookupMusicCache",
          cacheKeyHash: hashMusicIdentifier(cacheKey ?? null),
          youtubeHash: hashMusicIdentifier(youtubeId ?? null),
        },
      });
    }
  }

  // 2) Fallback: Supabase / PostgreSQL via Drizzle ORM. If both identifiers are
  // supplied they must point to the same row (never accept an OR-only match).
  try {
    const db = getDb();
    const condition =
      cacheKey && youtubeId
        ? and(eq(musicCache.cacheKey, cacheKey), eq(musicCache.youtubeId, youtubeId))
        : cacheKey
          ? eq(musicCache.cacheKey, cacheKey)
          : youtubeId
            ? eq(musicCache.youtubeId, youtubeId)
            : null;

    if (!condition) return null;

    const [row] = await db.select().from(musicCache).where(condition).limit(1);
    if (!row) return null;
    if (!row.telegramFileId?.trim()) {
      await invalidateMusicCache(row.cacheKey, row.youtubeId);
      return null;
    }

    const cacheCreatedAt = row.createdAt instanceof Date ? row.createdAt.getTime() : NaN;
    if (
      !Number.isFinite(cacheCreatedAt) ||
      Date.now() - cacheCreatedAt > DB_TRACK_MAX_AGE_MS ||
      cacheCreatedAt > Date.now() + 5 * 60 * 1000
    ) {
      await invalidateMusicCache(row.cacheKey, row.youtubeId);
      return null;
    }

    const meta = await loadTrackMeta(row.cacheKey);
    const entry: CachedMusicEntry = {
      cacheKey: row.cacheKey,
      title: row.title,
      artist: row.artist,
      source: row.source,
      spotifyId: meta?.spotifyId ?? null,
      youtubeId: row.youtubeId,
      youtubeUrl: row.youtubeUrl,
      mp3Url: row.mp3Url,
      telegramFileId: row.telegramFileId,
      durationSec: row.durationSec,
      coverUrl: row.coverUrl,
      coverThumbUrl: meta?.coverThumbUrl ?? null,
      coverFileId: meta?.coverFileId ?? null,
      releaseDate: meta?.releaseDate ?? null,
      quality: meta?.quality ?? null,
      cacheVersion: meta?.cacheVersion ?? null,
      qualityScore: meta?.qualityScore ?? null,
    };

    if (!isCacheEntryHealthy(entry)) {
      await invalidateMusicCache(entry.cacheKey, entry.youtubeId);
      return null;
    }
    if (
      !cacheIdentityMatches(entry, params) ||
      !durationMatches(entry, expectedDurationSec) ||
      !expectedIdentityMatches(entry, expectedIdentity)
    ) {
      return null;
    }

    // Warm Upstash Redis for sub-second future hits
    await warmRedis(entry, rawQuery);
    return entry;
  } catch (err) {
    console.warn("music db lookup error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "cache_lookup",
      error: err,
      failureReason: "db_lookup_failed",
      details: {
        operation: "lookupMusicCache",
        cacheKeyHash: hashMusicIdentifier(cacheKey ?? null),
        youtubeHash: hashMusicIdentifier(youtubeId ?? null),
      },
    });
    return null;
  }
}

export async function recordMusicCacheHit(cacheKey: string) {
  try {
    await getDb()
      .update(musicCache)
      .set({
        hitCount: sql`${musicCache.hitCount} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(musicCache.cacheKey, cacheKey));
  } catch (err) {
    console.warn("music hit increment error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "cache_hit",
      error: err,
      failureReason: "hit_increment_failed",
      details: { cacheKeyHash: hashMusicIdentifier(cacheKey) },
    });
  }
}

function getIdentityQualityScore(options?: {
  identifiedBy?: IdentifiedTrack["identifiedBy"];
  confidence?: IdentifiedTrack["confidence"];
  qualityScore?: number;
}): number {
  if (typeof options?.qualityScore === "number" && Number.isFinite(options.qualityScore)) {
    return Math.min(3, Math.max(0, options.qualityScore));
  }
  if (options?.confidence === "high") return 3;
  if (options?.confidence === "medium") return 2;
  if (options?.confidence === "low") return 1;
  switch (options?.identifiedBy) {
    case "spotify":
    case "shazam":
    case "catalog":
    case "lrclib":
      return 3;
    case "youtube":
      return 2;
    case "filename_hint":
      return 0;
    default:
      return 1;
  }
}

async function aliasCanBeWritten(
  rawQuery: string,
  entry: CachedMusicEntry
): Promise<boolean> {
  const redis = getRedis();
  const redisKey = queryRedisKey(rawQuery);
  const dbKey = queryDbAliasKey(rawQuery);
  const targets = new Set<string>();
  if (redis) {
    const mapped = await redis.get<string>(redisKey).catch((error: unknown) => {
      emitMusicFailure({
        event: "music_cache",
        stage: "query_alias",
        error,
        failureReason: "redis_alias_read_failed",
        details: { operation: "aliasCanBeWritten" },
      });
      return null;
    });
    if (typeof mapped === "string" && mapped) targets.add(mapped);
  }
  try {
    const [row] = await getDb().select().from(cache).where(eq(cache.key, dbKey)).limit(1);
    const mapped = (row?.data as { cacheKey?: unknown } | undefined)?.cacheKey;
    if (typeof mapped === "string" && mapped) targets.add(mapped);
  } catch (error) {
    // Redis/DB write paths below remain independently best-effort.
    emitMusicFailure({
      event: "music_cache",
      stage: "query_alias",
      error,
      failureReason: "db_alias_read_failed",
      details: { operation: "aliasCanBeWritten" },
    });
  }

  for (const targetKey of targets) {
    if (targetKey === entry.cacheKey) continue;
    const previous = await lookupMusicCache({ cacheKey: targetKey });
    if (previous && queryIdentifiesTrack(rawQuery, previous)) return false;
    await deleteQueryAlias(rawQuery);
  }
  return true;
}

export async function saveMusicCache(
  entry: CachedMusicEntry,
  rawQuery?: string,
  options?: {
    allowLyricAlias?: boolean;
    identifiedBy?: IdentifiedTrack["identifiedBy"];
    confidence?: IdentifiedTrack["confidence"];
    qualityScore?: number;
    expectedDurationSec?: number;
    expectedIdentity?: { artist?: string; title?: string; durationSec?: number };
  }
): Promise<void> {
  const qualityScore = getIdentityQualityScore(options);
  const validatedEntry: CachedMusicEntry = {
    ...entry,
    title: typeof entry.title === "string" ? entry.title.trim().slice(0, 200) : "",
    artist: typeof entry.artist === "string" ? entry.artist.trim().slice(0, 200) : "",
    source: typeof entry.source === "string" ? entry.source.trim().slice(0, 40) : "",
    cacheVersion: CURRENT_CACHE_VERSION,
    qualityScore,
  };

  // Filename parsing is never an identity source for persistent files. The
  // caller must first canonicalize it against a catalog (then pass spotify).
  if (qualityScore < 1 || options?.identifiedBy === "filename_hint" || !isCacheEntryHealthy(validatedEntry)) return;
  if (options?.expectedIdentity && !expectedIdentityMatches(validatedEntry, options.expectedIdentity)) return;
  if (
    options?.expectedDurationSec &&
    !isDeliveredMusicDurationValid(validatedEntry.durationSec, options.expectedDurationSec)
  ) {
    return;
  }

  // Once a cache key has a verified identity, neither weaker nor conflicting
  // same-tier metadata may relabel it (provider IDs can make keys identity-stable).
  const existing = await lookupMusicCache({ cacheKey: validatedEntry.cacheKey }).catch((error: unknown) => {
    emitMusicFailure({
      event: "music_cache",
      stage: "cache_save",
      error,
      failureReason: "existing_entry_check_failed",
      details: { operation: "saveMusicCache", cacheKeyHash: hashMusicIdentifier(validatedEntry.cacheKey) },
    });
    return null;
  });
  if (
    existing &&
    ((existing.qualityScore ?? 0) > qualityScore ||
      !expectedIdentityMatches(existing, { artist: validatedEntry.artist, title: validatedEntry.title }))
  ) return;

  try {
    await getDb()
      .insert(musicCache)
      .values({
        cacheKey: validatedEntry.cacheKey,
        title: validatedEntry.title,
        artist: validatedEntry.artist,
        source: validatedEntry.source,
        youtubeId: validatedEntry.youtubeId ?? null,
        youtubeUrl: validatedEntry.youtubeUrl ?? null,
        mp3Url: validatedEntry.mp3Url ?? null,
        telegramFileId: validatedEntry.telegramFileId,
        durationSec: validatedEntry.durationSec ?? null,
        coverUrl: validatedEntry.coverUrl ?? null,
        hitCount: 1,
      })
      .onConflictDoUpdate({
        target: musicCache.cacheKey,
        set: {
          title: validatedEntry.title,
          artist: validatedEntry.artist,
          source: validatedEntry.source,
          youtubeId: validatedEntry.youtubeId ?? null,
          youtubeUrl: validatedEntry.youtubeUrl ?? null,
          mp3Url: validatedEntry.mp3Url ?? null,
          telegramFileId: validatedEntry.telegramFileId,
          durationSec: validatedEntry.durationSec ?? null,
          coverUrl: validatedEntry.coverUrl ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      });
  } catch (err) {
    console.error("music db save error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "cache_save",
      error: err,
      failureReason: "db_save_failed",
      level: "error",
      details: { cacheKeyHash: hashMusicIdentifier(validatedEntry.cacheKey) },
    });
  }

  await saveTrackMeta(validatedEntry.cacheKey, {
    releaseDate: validatedEntry.releaseDate ?? null,
    coverFileId: validatedEntry.coverFileId ?? null,
    coverThumbUrl: validatedEntry.coverThumbUrl ?? null,
    spotifyId: validatedEntry.spotifyId ?? null,
    cacheVersion: CURRENT_CACHE_VERSION,
    qualityScore,
    quality: validatedEntry.quality ?? null,
  });

  const aliasAllowed = Boolean(
    shouldSaveQueryAlias(rawQuery, validatedEntry, qualityScore) &&
    await aliasCanBeWritten(rawQuery!, validatedEntry)
  );
  if (aliasAllowed) {
    try {
      const aliasKey = queryDbAliasKey(rawQuery!);
      const data = { cacheKey: validatedEntry.cacheKey };
      await getDb()
        .insert(cache)
        .values({ key: aliasKey, data })
        .onConflictDoUpdate({
          target: cache.key,
          set: { data, updatedAt: new Date() },
        });
    } catch (err) {
      console.warn("music db query alias save error:", err instanceof Error ? err.message : "unknown");
      emitMusicFailure({
        event: "music_cache",
        stage: "query_alias",
        error: err,
        failureReason: "db_alias_save_failed",
        details: { cacheKeyHash: hashMusicIdentifier(validatedEntry.cacheKey) },
      });
    }
  }

  await warmRedis(validatedEntry, aliasAllowed ? rawQuery : undefined);
}

export async function invalidateMusicCache(
  cacheKey: string,
  youtubeId?: string | null,
  rawQuery?: string
) {
  try {
    const db = getDb();
    await db.delete(musicCache).where(eq(musicCache.cacheKey, cacheKey));
    await db.delete(cache).where(eq(cache.key, trackMetaDbKey(cacheKey)));

    // Remove every persistent text alias pointing at this cache entry, not just
    // the query that happened to trigger the invalidation.
    const aliasRows = await db.select().from(cache).where(like(cache.key, "music_q:%"));
    const aliasKeys = aliasRows
      .filter((row) => (row.data as { cacheKey?: unknown } | null)?.cacheKey === cacheKey)
      .map((row) => row.key);
    if (rawQuery?.trim()) {
      const rawAlias = queryDbAliasKey(rawQuery);
      const [row] = await db.select().from(cache).where(eq(cache.key, rawAlias)).limit(1);
      if ((row?.data as { cacheKey?: unknown } | null)?.cacheKey === cacheKey) aliasKeys.push(rawAlias);
    }
    await Promise.all(
      [...new Set(aliasKeys)].map((key) => db.delete(cache).where(eq(cache.key, key)))
    );
  } catch (err) {
    console.warn("music db delete error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "cache_invalidate",
      error: err,
      failureReason: "db_invalidate_failed",
      details: { cacheKeyHash: hashMusicIdentifier(cacheKey) },
    });
  }

  const redis = getRedis();
  if (!redis) return;
  try {
    const redisIndex = redis as unknown as {
      smembers?: (key: string) => Promise<string[]>;
      srem?: (key: string, ...members: string[]) => Promise<unknown>;
    };
    const reverseKey = aliasReverseRedisKey(cacheKey);
    const reverseMembers = (await redisIndex.smembers?.(reverseKey).catch((error: unknown) => {
      emitMusicFailure({
        event: "music_cache",
        stage: "cache_invalidate",
        error,
        failureReason: "redis_reverse_index_read_failed",
        details: { cacheKeyHash: hashMusicIdentifier(cacheKey) },
      });
      return [] as string[];
    })) ?? [];
    const aliasKeys = new Set(reverseMembers.filter((key) => typeof key === "string"));
    if (rawQuery?.trim()) aliasKeys.add(queryRedisKey(rawQuery));

    const keys = [trackRedisKey(cacheKey)];
    if (youtubeId) keys.push(ytRedisKey(youtubeId));
    for (const aliasKey of aliasKeys) {
      const mappedKey = await redis.get<string>(aliasKey).catch((error: unknown) => {
        emitMusicFailure({
          event: "music_cache",
          stage: "cache_invalidate",
          error,
          failureReason: "redis_alias_read_failed",
          details: { cacheKeyHash: hashMusicIdentifier(cacheKey) },
        });
        return null;
      });
      if (mappedKey === cacheKey) {
        keys.push(aliasKey);
        await redisIndex.srem?.(reverseKey, aliasKey);
      }
    }
    keys.push(reverseKey);
    await redis.del(...keys);
  } catch (err) {
    console.warn("music redis delete error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_cache",
      stage: "cache_invalidate",
      error: err,
      failureReason: "redis_invalidate_failed",
      details: { cacheKeyHash: hashMusicIdentifier(cacheKey) },
    });
  }
}

const canvasCacheKey = (trackId: string) => `music:canvas:spotify:${trackId}`;
const CANVAS_TTL_SEC = 30 * 24 * 60 * 60;
const CANVAS_LEGACY_TTL_SEC = 90 * 24 * 60 * 60;
const CANVAS_NEGATIVE_TTL_SEC = 6 * 60 * 60;
export type SpotifyCanvasCache =
  | { kind: "animation" | "video" | "document"; fileId: string; expiresAt: number }
  | { kind: "not-found"; expiresAt: number };

function parseCanvasCache(raw: unknown, legacyExpiresAt?: number): SpotifyCanvasCache | null {
  if (typeof raw === "string") {
    if (!raw || raw.length >= 512) return null;
    return { kind: "animation", fileId: raw, expiresAt: legacyExpiresAt ?? Date.now() + CANVAS_LEGACY_TTL_SEC * 1000 };
  }
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const expiresAt = typeof data.expiresAt === "number" ? data.expiresAt : legacyExpiresAt;
  if (!expiresAt || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  if (data.kind === "not-found") return { kind: "not-found", expiresAt };
  const kind = data.kind ?? "animation";
  if ((kind === "animation" || kind === "video" || kind === "document") && typeof data.fileId === "string" && data.fileId.length > 0 && data.fileId.length < 512) return { kind, fileId: data.fileId, expiresAt };
  return null;
}

export async function lookupSpotifyCanvasFile(trackId: string): Promise<SpotifyCanvasCache | null> {
  if (!/^[A-Za-z0-9]{22}$/.test(trackId)) return null;
  const key = canvasCacheKey(trackId), redis = getRedis();
  try {
    const hit = parseCanvasCache(await redis?.get(key));
    if (hit) {
      if (hit.expiresAt > Date.now()) {
        emitMusicEvent({
          event: "music_cache",
          stage: "canvas_cache",
          status: "hit",
          level: "info",
          details: { cacheLayer: "redis", kind: hit.kind, trackHash: hashMusicIdentifier(trackId) },
        });
        return hit;
      }
      emitMusicEvent({
        event: "music_cache",
        stage: "canvas_cache",
        status: "empty",
        failureReason: "expired_cache_entry",
        details: { cacheLayer: "redis", kind: hit.kind, trackHash: hashMusicIdentifier(trackId) },
      });
    }
  } catch (error) {
    /* try database */
    emitMusicFailure({
      event: "music_cache",
      stage: "canvas_cache",
      error,
      failureReason: "canvas_redis_lookup_failed",
      details: { cacheLayer: "redis", trackHash: hashMusicIdentifier(trackId) },
    });
  }
  try {
    const [row] = await getDb().select().from(cache).where(eq(cache.key, key)).limit(1);
    const updated = row?.updatedAt instanceof Date ? row.updatedAt.getTime() : NaN;
    if (!Number.isFinite(updated) || updated > Date.now()) {
      emitMusicEvent({
        event: "music_cache",
        stage: "canvas_cache",
        status: "empty",
        failureReason: row ? "invalid_cache_timestamp" : "not_found",
        details: { cacheLayer: "database", trackHash: hashMusicIdentifier(trackId) },
      });
      return null;
    }
    const hit = parseCanvasCache(row.data, updated + CANVAS_LEGACY_TTL_SEC * 1000);
    if (!hit) {
      emitMusicEvent({
        event: "music_cache",
        stage: "canvas_cache",
        status: "invalid",
        failureReason: "canvas_cache_invalid_payload",
        details: { cacheLayer: "database", trackHash: hashMusicIdentifier(trackId) },
      });
      return null;
    }
    const remaining = Math.floor((hit.expiresAt - Date.now()) / 1000);
    if (remaining <= 0) return null;
    await redis?.set(key, hit, { ex: remaining }).catch((error: unknown) => {
      emitMusicFailure({
        event: "music_cache",
        stage: "canvas_cache",
        error,
        failureReason: "canvas_redis_warm_failed",
        details: { cacheLayer: "redis", trackHash: hashMusicIdentifier(trackId) },
      });
    });
    emitMusicEvent({
      event: "music_cache",
      stage: "canvas_cache",
      status: "hit",
      details: { cacheLayer: "database", kind: hit.kind, trackHash: hashMusicIdentifier(trackId) },
    });
    return hit;
  } catch (error) {
    emitMusicFailure({
      event: "music_cache",
      stage: "canvas_cache",
      error,
      failureReason: "canvas_db_lookup_failed",
      details: { cacheLayer: "database", trackHash: hashMusicIdentifier(trackId) },
    });
    return null;
  }
}

export async function saveSpotifyCanvasFile(trackId: string, value: { kind: "animation" | "video" | "document"; fileId: string } | { kind: "not-found" }, ttlSeconds?: number): Promise<void> {
  if (!/^[A-Za-z0-9]{22}$/.test(trackId)) return;
  if (value.kind !== "not-found" && (!value.fileId || value.fileId.length >= 512)) return;
  const maxTtl = value.kind === "not-found" ? CANVAS_NEGATIVE_TTL_SEC : CANVAS_TTL_SEC;
  const ttl = typeof ttlSeconds === "number" && Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? Math.max(1, Math.min(maxTtl, Math.floor(ttlSeconds))) : maxTtl;
  const key = canvasCacheKey(trackId), data: SpotifyCanvasCache = { ...value, expiresAt: Date.now() + ttl * 1000 };
  let redisWritten = false;
  await getRedis()?.set(key, data, { ex: ttl }).then(
    () => { redisWritten = true; },
    (error: unknown) => {
      emitMusicFailure({
        event: "music_cache",
        stage: "canvas_cache",
        error,
        failureReason: "canvas_redis_save_failed",
        details: { cacheLayer: "redis", trackHash: hashMusicIdentifier(trackId) },
      });
    }
  );
  try {
    await getDb().insert(cache).values({ key, data }).onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });
    emitMusicEvent({
      event: "music_cache",
      stage: "canvas_cache",
      status: "success",
      details: {
        operation: "save",
        kind: value.kind,
        ttlSec: ttl,
        cacheLayer: "database",
        redisWritten,
        trackHash: hashMusicIdentifier(trackId),
      },
    });
  } catch (error) {
    /* cache is optional */
    emitMusicFailure({
      event: "music_cache",
      stage: "canvas_cache",
      error,
      failureReason: "canvas_db_save_failed",
      details: { cacheLayer: "database", kind: value.kind, trackHash: hashMusicIdentifier(trackId) },
    });
  }
}

export async function invalidateSpotifyCanvasFile(trackId: string): Promise<void> {
  if (!/^[A-Za-z0-9]{22}$/.test(trackId)) return;
  const key = canvasCacheKey(trackId);
  await getRedis()?.del(key).catch((error: unknown) => {
    emitMusicFailure({
      event: "music_cache",
      stage: "canvas_cache",
      error,
      failureReason: "canvas_redis_delete_failed",
      details: { cacheLayer: "redis", trackHash: hashMusicIdentifier(trackId) },
    });
  });
  try {
    await getDb().delete(cache).where(eq(cache.key, key));
  } catch (error) {
    /* cache is optional */
    emitMusicFailure({
      event: "music_cache",
      stage: "canvas_cache",
      error,
      failureReason: "canvas_db_delete_failed",
      details: { cacheLayer: "database", trackHash: hashMusicIdentifier(trackId) },
    });
  }
}

const youtubeVideoFileCacheKey = (trackId: string) => `music:video:spotify:${trackId}`;
const YOUTUBE_VIDEO_FILE_TTL_SEC = 30 * 24 * 60 * 60;
// Keep in sync with the Upstash client's transport deadline. The race also
// protects injected/custom Redis clients and postgres.js pool waits, neither of
// which is guaranteed to settle merely because a server statement_timeout exists.
const VIDEO_CACHE_REDIS_TIMEOUT_MS = 2_000;
const VIDEO_CACHE_DB_TIMEOUT_MS = 3_500;

class VideoCacheTimeoutError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(label: string) {
    super(`${label} exceeded its cache deadline`);
    this.name = "TimeoutError";
  }
}

async function boundedVideoCacheOperation<T>(
  operation: PromiseLike<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  const pending = Promise.resolve(operation);
  // A timed-out DB query cannot always be cancelled client-side. Attach a
  // rejection handler so its eventual settlement is never an unhandled rejection.
  void pending.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new VideoCacheTimeoutError(label)), timeoutMs);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const YOUTUBE_MUSIC_VIDEO_CACHE_VERSION = 2 as const;

export interface YoutubeMusicVideoVerification {
  youtubeId: string;
  youtubeDurationSec: number;
  actualDurationSec: number;
  expectedDurationSec?: number;
}

export interface CachedYoutubeMusicVideo extends YoutubeMusicVideoVerification {
  version: typeof YOUTUBE_MUSIC_VIDEO_CACHE_VERSION;
  fileId: string;
  expiresAt: number;
}

function positiveCacheDuration(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 86_400;
}

function parseYoutubeMusicVideoVerification(raw: unknown): YoutubeMusicVideoVerification | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.youtubeId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(value.youtubeId)) return null;
  if (!positiveCacheDuration(value.youtubeDurationSec) || !positiveCacheDuration(value.actualDurationSec)) return null;
  if (!isCompleteMusicVideoDuration(value.actualDurationSec, value.youtubeDurationSec)) return null;
  if (value.expectedDurationSec !== undefined && !positiveCacheDuration(value.expectedDurationSec)) return null;
  if (!isMusicVideoDurationAcceptable(value.actualDurationSec, value.expectedDurationSec as number | undefined)) return null;
  return {
    youtubeId: value.youtubeId,
    youtubeDurationSec: value.youtubeDurationSec,
    actualDurationSec: value.actualDurationSec,
    ...(value.expectedDurationSec !== undefined ? { expectedDurationSec: value.expectedDurationSec } : {}),
  };
}

function cacheLayerFailure(
  layer: CacheLayerTrace["layer"],
  failureReason: string,
  error: unknown
): CacheLayerTrace {
  const safe = extractSafeError(error, failureReason);
  return {
    layer,
    status: "failure",
    failureReason,
    errorName: safe.errorName,
    errorCode: safe.errorCode,
    httpStatus: safe.httpStatus,
  };
}

type YoutubeVideoCacheInspection =
  | { status: "empty" | "expired"; reason?: undefined; entry?: undefined }
  | { status: "invalid"; reason: "invalid_cache_payload" | "unverified_cache_entry" | "cache_duration_mismatch"; entry?: undefined }
  | { status: "success"; reason?: undefined; entry: CachedYoutubeMusicVideo };

function inspectYoutubeVideoCachePayload(
  raw: unknown,
  legacyExpiresAt?: number,
  expectedDurationSec?: number
): YoutubeVideoCacheInspection {
  if (raw === null || raw === undefined) return { status: "empty" };
  if (typeof raw === "string") {
    if (typeof legacyExpiresAt === "number" && Number.isFinite(legacyExpiresAt) && legacyExpiresAt <= Date.now()) {
      return { status: "expired" };
    }
    // Legacy bare file_ids carry no verified YouTube identity or media duration.
    return { status: "invalid", reason: "unverified_cache_entry" };
  }
  if (typeof raw !== "object") return { status: "invalid", reason: "invalid_cache_payload" };

  const value = raw as Record<string, unknown>;
  const expiresAt = typeof value.expiresAt === "number" ? value.expiresAt : legacyExpiresAt;
  const validFileId = typeof value.fileId === "string" && value.fileId.length > 0 && value.fileId.length < 512;
  if (validFileId && typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
    return { status: "expired" };
  }
  if (!validFileId || !expiresAt || !Number.isFinite(expiresAt)) {
    return { status: "invalid", reason: "invalid_cache_payload" };
  }
  if (value.version !== YOUTUBE_MUSIC_VIDEO_CACHE_VERSION) {
    return { status: "invalid", reason: "unverified_cache_entry" };
  }
  const verification = parseYoutubeMusicVideoVerification(value);
  if (!verification) {
    return { status: "invalid", reason: "cache_duration_mismatch" };
  }
  if (!isMusicVideoDurationAcceptable(verification.actualDurationSec, expectedDurationSec)) {
    return { status: "invalid", reason: "cache_duration_mismatch" };
  }
  return {
    status: "success",
    entry: {
      version: YOUTUBE_MUSIC_VIDEO_CACHE_VERSION,
      fileId: value.fileId as string,
      expiresAt,
      ...verification,
    },
  };
}

function cacheMissReason(trace: YoutubeVideoCacheTrace): YoutubeVideoCacheTrace["missReason"] {
  if (trace.layers.some((layer) => layer.status === "expired")) return "expired";
  if (trace.layers.some((layer) => layer.failureReason === "cache_duration_mismatch")) return "duration_mismatch";
  if (trace.layers.some((layer) => layer.failureReason === "unverified_cache_entry")) return "unverified_entry";
  if (trace.layers.some((layer) => layer.status === "invalid")) return "invalid_payload";
  return "not_found";
}

function emitYoutubeVideoCacheTrace(trackId: string, trace: YoutubeVideoCacheTrace): void {
  try {
    const failedLayers = (trace.layers ?? []).filter((layer) => layer.status === "failure");
    const status: "hit" | "miss" | "success" | "failure" =
      trace.operation === "lookup"
        ? trace.hit
          ? "hit"
          : "miss"
        : failedLayers.length > 0
          ? "failure"
          : "success";
    emitMusicEvent({
      event: "music_cache",
      stage: "video_cache",
      status,
      failureReason:
        trace.operation === "lookup"
          ? trace.hit
            ? null
            : trace.missReason ?? "not_found"
          : failedLayers[0]?.failureReason ?? null,
      details: {
        operation: trace.operation,
        source: trace.source ?? null,
        cachePolicyVersion: trace.cachePolicyVersion ?? null,
        missReason: trace.missReason ?? null,
        layers: (trace.layers ?? []).map((layer) => ({
          layer: layer.layer,
          status: layer.status,
          failureReason: layer.failureReason ?? null,
        })),
        trackHash: hashMusicIdentifier(trackId),
      },
    });
  } catch {
    // Logging must stay fail-open.
  }
}

export async function lookupYoutubeMusicVideoFile(
  trackId: string,
  expectedDurationSecOrObserver?: number | YoutubeVideoCacheObserver,
  maybeObserver?: YoutubeVideoCacheObserver
): Promise<CachedYoutubeMusicVideo | null> {
  const expectedDurationSec = typeof expectedDurationSecOrObserver === "number"
    ? expectedDurationSecOrObserver
    : undefined;
  const observer = typeof expectedDurationSecOrObserver === "function"
    ? expectedDurationSecOrObserver
    : maybeObserver;
  const trace: YoutubeVideoCacheTrace = { operation: "lookup", hit: false, source: null, cachePolicyVersion: YOUTUBE_MUSIC_VIDEO_CACHE_VERSION, layers: [] };
  try {
    if (!/^[A-Za-z0-9]{22}$/.test(trackId)) {
      trace.missReason = "invalid_track_id";
      return null;
    }
    const key = youtubeVideoFileCacheKey(trackId);
    const redis = getRedis();
    if (!redis) {
      trace.layers.push({ layer: "redis", status: "skipped", failureReason: "not_configured" });
    } else {
      try {
        const inspected = inspectYoutubeVideoCachePayload(await boundedVideoCacheOperation(
          redis.get(key),
          VIDEO_CACHE_REDIS_TIMEOUT_MS,
          "music video redis lookup"
        ), undefined, expectedDurationSec);
        if (inspected.status === "success") {
          trace.layers.push({ layer: "redis", status: "success", failureReason: null });
          trace.hit = true;
          trace.source = "redis";
          return inspected.entry;
        }
        trace.layers.push({
          layer: "redis",
          status: inspected.status,
          failureReason: inspected.status === "expired"
            ? "expired_cache_entry"
            : inspected.status === "invalid" ? inspected.reason : "not_found",
        });
      } catch (error) {
        trace.layers.push(cacheLayerFailure("redis", "redis_read_failed", error));
      }
    }
    try {
      const [row] = await boundedVideoCacheOperation(
        getDb().select().from(cache).where(eq(cache.key, key)).limit(1),
        VIDEO_CACHE_DB_TIMEOUT_MS,
        "music video database lookup"
      );
      if (!row) {
        trace.layers.push({ layer: "database", status: "empty", failureReason: "not_found" });
        trace.missReason = cacheMissReason(trace);
        return null;
      }
      const updated = row.updatedAt instanceof Date ? row.updatedAt.getTime() : NaN;
      if (!Number.isFinite(updated) || updated > Date.now()) {
        trace.layers.push({ layer: "database", status: "invalid", failureReason: "invalid_cache_timestamp" });
        trace.missReason = "invalid_payload";
        return null;
      }
      const inspected = inspectYoutubeVideoCachePayload(
        row.data,
        updated + YOUTUBE_VIDEO_FILE_TTL_SEC * 1000,
        expectedDurationSec
      );
      if (inspected.status !== "success") {
        trace.layers.push({
          layer: "database",
          status: inspected.status === "empty" ? "invalid" : inspected.status,
          failureReason: inspected.status === "expired"
            ? "expired_cache_entry"
            : inspected.status === "invalid" ? inspected.reason : "invalid_cache_payload",
        });
        trace.missReason = cacheMissReason(trace);
        return null;
      }
      trace.layers.push({ layer: "database", status: "success", failureReason: null });
      const remaining = Math.floor((inspected.entry.expiresAt - Date.now()) / 1000);
      if (remaining > 0 && redis) {
        await boundedVideoCacheOperation(
          redis.set(key, inspected.entry, { ex: remaining }),
          VIDEO_CACHE_REDIS_TIMEOUT_MS,
          "music video redis warm"
        ).then(
          () => { trace.layers.push({ layer: "redis_warm", status: "success", failureReason: null }); },
          (error: unknown) => { trace.layers.push(cacheLayerFailure("redis_warm", "redis_warm_failed", error)); }
        );
      }
      trace.hit = true;
      trace.source = "database";
      return inspected.entry;
    } catch (error) {
      trace.layers.push(cacheLayerFailure("database", "database_read_failed", error));
      trace.missReason = cacheMissReason(trace);
      return null;
    }
  } finally {
    if (!trace.hit && !trace.missReason) trace.missReason = cacheMissReason(trace);
    notifyDiagnostic(observer, trace);
    emitYoutubeVideoCacheTrace(trackId, trace);
  }
}

export async function saveYoutubeMusicVideoFile(
  trackId: string,
  fileId: string,
  verification: YoutubeMusicVideoVerification,
  observer?: YoutubeVideoCacheObserver
): Promise<void> {
  const trace: YoutubeVideoCacheTrace = { operation: "save", cachePolicyVersion: YOUTUBE_MUSIC_VIDEO_CACHE_VERSION, layers: [] };
  try {
    const parsedVerification = parseYoutubeMusicVideoVerification(verification);
    if (!/^[A-Za-z0-9]{22}$/.test(trackId) || !fileId || fileId.length >= 512 || !parsedVerification) {
      trace.layers.push({ layer: "database", status: "failure", failureReason: "invalid_cache_input" });
      return;
    }
    const key = youtubeVideoFileCacheKey(trackId);
    const ttl = YOUTUBE_VIDEO_FILE_TTL_SEC;
    const data: CachedYoutubeMusicVideo = {
      version: YOUTUBE_MUSIC_VIDEO_CACHE_VERSION,
      fileId,
      expiresAt: Date.now() + ttl * 1000,
      ...parsedVerification,
    };
    const redis = getRedis();
    if (!redis) trace.layers.push({ layer: "redis", status: "skipped", failureReason: "not_configured" });
    else {
      await boundedVideoCacheOperation(
        redis.set(key, data, { ex: ttl }),
        VIDEO_CACHE_REDIS_TIMEOUT_MS,
        "music video redis save"
      ).then(
        () => { trace.layers.push({ layer: "redis", status: "success", failureReason: null }); },
        (error: unknown) => { trace.layers.push(cacheLayerFailure("redis", "redis_write_failed", error)); }
      );
    }
    try {
      await boundedVideoCacheOperation(
        getDb().insert(cache).values({ key, data })
          .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } }),
        VIDEO_CACHE_DB_TIMEOUT_MS,
        "music video database save"
      );
      trace.layers.push({ layer: "database", status: "success", failureReason: null });
    } catch (error) {
      trace.layers.push(cacheLayerFailure("database", "database_write_failed", error));
    }
  } finally {
    notifyDiagnostic(observer, trace);
    emitYoutubeVideoCacheTrace(trackId, trace);
  }
}

export async function invalidateYoutubeMusicVideoFile(
  trackId: string,
  observer?: YoutubeVideoCacheObserver
): Promise<void> {
  const trace: YoutubeVideoCacheTrace = { operation: "invalidate", layers: [] };
  try {
    if (!/^[A-Za-z0-9]{22}$/.test(trackId)) {
      trace.layers.push({ layer: "database", status: "failure", failureReason: "invalid_cache_input" });
      return;
    }
    const key = youtubeVideoFileCacheKey(trackId);
    const redis = getRedis();
    if (!redis) trace.layers.push({ layer: "redis", status: "skipped", failureReason: "not_configured" });
    else {
      await boundedVideoCacheOperation(
        redis.del(key),
        VIDEO_CACHE_REDIS_TIMEOUT_MS,
        "music video redis invalidation"
      ).then(
        () => { trace.layers.push({ layer: "redis", status: "success", failureReason: null }); },
        (error: unknown) => { trace.layers.push(cacheLayerFailure("redis", "redis_invalidate_failed", error)); }
      );
    }
    try {
      await boundedVideoCacheOperation(
        getDb().delete(cache).where(eq(cache.key, key)),
        VIDEO_CACHE_DB_TIMEOUT_MS,
        "music video database invalidation"
      );
      trace.layers.push({ layer: "database", status: "success", failureReason: null });
    } catch (error) {
      trace.layers.push(cacheLayerFailure("database", "database_invalidate_failed", error));
    }
  } finally {
    notifyDiagnostic(observer, trace);
    emitYoutubeVideoCacheTrace(trackId, trace);
  }
}
