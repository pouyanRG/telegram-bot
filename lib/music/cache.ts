import { createHash } from "node:crypto";
import { eq, or, sql } from "drizzle-orm";
import { getDb } from "../db";
import { getRedis } from "../rateLimit";
import { cache, musicCache } from "../schema";
import { buildQueryHashKey, classifyUserInput, type CachedMusicEntry, type MusicAudioEvidence } from "./types";

/**
 * آیا برای این rawQuery باید alias کش ثبت شود؟ (W-07)
 * برای ورودی شعری ثبت نمی‌شود — مگر شناسایی از LRCLIB (allowLyricAlias) آمده باشد —
 * چون یک شناسایی اشتباهِ شعری نباید برای همان قطعه قفل شود.
 */
function shouldSaveQueryAlias(rawQuery?: string, allowLyricAlias?: boolean): boolean {
  if (!rawQuery?.trim()) return false;
  if (allowLyricAlias) return true;
  return classifyUserInput(rawQuery).kind !== "lyrics";
}

const REDIS_TRACK_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const REDIS_QUERY_TTL_SEC = 60 * 60 * 24 * 7; // 7 days
const DB_QUERY_ALIAS_MAX_AGE_MS = 60 * 60 * 24 * 30 * 1000; // 30 days

const trackRedisKey = (cacheKey: string) => `music:track:${cacheKey}`;
const ytRedisKey = (youtubeId: string) => `music:yt:${youtubeId}`;
const queryRedisKey = (rawQuery: string) => `music:q:${buildQueryHashKey(rawQuery)}`;
const queryDbAliasKey = (rawQuery: string) => `music_q:${buildQueryHashKey(rawQuery)}`;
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
  audioEvidence?: MusicAudioEvidence;
  deliveryType?: "audio" | "document";
};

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
  };
  const evidence = raw.audioEvidence;
  if (evidence && typeof evidence === "object") {
    const e = evidence as Partial<MusicAudioEvidence>;
    if (
      (e.status === "probed" || e.status === "header-only") &&
      typeof e.sizeBytes === "number" && typeof e.sha256 === "string" &&
      typeof e.checkedAt === "string" && (e.transformation === "direct")
    ) {
      meta.audioEvidence = e as MusicAudioEvidence;
    }
  }
  if (raw.deliveryType === "audio" || raw.deliveryType === "document") {
    meta.deliveryType = raw.deliveryType;
  }
  if (!meta.releaseDate && !meta.coverFileId && !meta.coverThumbUrl && !meta.audioEvidence) return null;
  return meta;
}

function parseCachedPayload(raw: unknown): CachedMusicEntry | null {
  if (!raw) return null;
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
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
    youtubeId: candidate.youtubeId ?? null,
    youtubeUrl: candidate.youtubeUrl ?? null,
    mp3Url: candidate.mp3Url ?? null,
    telegramFileId: candidate.telegramFileId,
    durationSec: typeof candidate.durationSec === "number" ? candidate.durationSec : null,
    coverUrl: candidate.coverUrl ?? null,
    coverThumbUrl: typeof candidate.coverThumbUrl === "string" ? candidate.coverThumbUrl : null,
    coverFileId: typeof candidate.coverFileId === "string" ? candidate.coverFileId : null,
    releaseDate: coerceDateString(candidate.releaseDate),
    audioEvidence: coerceMetaObject(candidate)?.audioEvidence,
    deliveryType: candidate.deliveryType === "document" ? "document" : candidate.deliveryType === "audio" ? "audio" : undefined,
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
  }
}

async function warmRedis(
  entry: CachedMusicEntry,
  rawQuery?: string,
  allowLyricAlias?: boolean
) {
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
    if (shouldSaveQueryAlias(rawQuery, allowLyricAlias)) {
      ops.push(redis.set(queryRedisKey(rawQuery!), entry.cacheKey, { ex: REDIS_QUERY_TTL_SEC }));
    }
    await Promise.all(ops);
  } catch (err) {
    console.warn("music redis warm error:", err instanceof Error ? err.message : "unknown");
  }
}

export async function lookupMusicByQueryAlias(rawQuery: string): Promise<CachedMusicEntry | null> {
  if (!rawQuery.trim()) return null;

  // 1) Fast L1 path: Upstash Redis
  const redis = getRedis();
  if (redis) {
    try {
      const mappedKey = await redis.get<string>(queryRedisKey(rawQuery));
      if (mappedKey && typeof mappedKey === "string") {
        const hit = await lookupMusicCache({ cacheKey: mappedKey, rawQuery });
        if (hit) return hit;
      }
    } catch (err) {
      console.warn("music redis query lookup error:", err instanceof Error ? err.message : "unknown");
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
    if (typeof mappedKey !== "string" || !mappedKey) return null;

    if (row.updatedAt && Date.now() - row.updatedAt.getTime() > DB_QUERY_ALIAS_MAX_AGE_MS) {
      return null;
    }

    return await lookupMusicCache({ cacheKey: mappedKey, rawQuery });
  } catch (err) {
    console.warn("music db query lookup error:", err instanceof Error ? err.message : "unknown");
    return null;
  }
}

export async function lookupMusicCache(params: {
  cacheKey?: string;
  youtubeId?: string;
  rawQuery?: string;
}): Promise<CachedMusicEntry | null> {
  const { cacheKey, youtubeId, rawQuery } = params;
  const redis = getRedis();

  // 1) Fast path: Upstash Redis
  if (redis) {
    try {
      if (cacheKey) {
        const hit = parseCachedPayload(await redis.get(trackRedisKey(cacheKey)));
        if (hit?.audioEvidence?.status === "probed" && hit.deliveryType) return hit;
      }
      if (youtubeId) {
        const hit = parseCachedPayload(await redis.get(ytRedisKey(youtubeId)));
        if (hit?.audioEvidence?.status === "probed" && hit.deliveryType) return hit;
      }
    } catch (err) {
      console.warn("music redis lookup error:", err instanceof Error ? err.message : "unknown");
    }
  }

  // 2) Fallback: Supabase / PostgreSQL via Drizzle ORM
  try {
    const db = getDb();
    const condition =
      cacheKey && youtubeId
        ? or(eq(musicCache.cacheKey, cacheKey), eq(musicCache.youtubeId, youtubeId))
        : cacheKey
          ? eq(musicCache.cacheKey, cacheKey)
          : youtubeId
            ? eq(musicCache.youtubeId, youtubeId)
            : null;

    if (!condition) return null;

    const [row] = await db.select().from(musicCache).where(condition).limit(1);
    if (!row || !row.telegramFileId) return null;

    const meta = await loadTrackMeta(row.cacheKey);
    const entry: CachedMusicEntry = {
      cacheKey: row.cacheKey,
      title: row.title,
      artist: row.artist,
      source: row.source,
      youtubeId: row.youtubeId,
      youtubeUrl: row.youtubeUrl,
      mp3Url: row.mp3Url,
      telegramFileId: row.telegramFileId,
      durationSec: row.durationSec,
      coverUrl: row.coverUrl,
      coverThumbUrl: meta?.coverThumbUrl ?? null,
      coverFileId: meta?.coverFileId ?? null,
      releaseDate: meta?.releaseDate ?? null,
      audioEvidence: meta?.audioEvidence,
      deliveryType: meta?.deliveryType,
    };

    // Historical file_id records have no evidence for the bytes delivered; treat them as legacy.
    if (entry.audioEvidence?.status !== "probed" || !entry.deliveryType) return null;

    // Warm Upstash Redis for sub-second future hits
    await warmRedis(entry, rawQuery);
    return entry;
  } catch (err) {
    console.warn("music db lookup error:", err instanceof Error ? err.message : "unknown");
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
  }
}

export async function saveMusicCache(
  entry: CachedMusicEntry,
  rawQuery?: string,
  options?: { allowLyricAlias?: boolean }
): Promise<void> {
  // Never promote historical/unprobed Telegram file IDs into the quality cache.
  if (!entry.cacheKey || !entry.telegramFileId || entry.audioEvidence?.status !== "probed" || !entry.deliveryType) return;

  try {
    await getDb()
      .insert(musicCache)
      .values({
        cacheKey: entry.cacheKey,
        title: entry.title.slice(0, 200),
        artist: entry.artist.slice(0, 200),
        source: entry.source.slice(0, 40),
        youtubeId: entry.youtubeId ?? null,
        youtubeUrl: entry.youtubeUrl ?? null,
        mp3Url: entry.mp3Url ?? null,
        telegramFileId: entry.telegramFileId,
        durationSec: entry.durationSec ?? null,
        coverUrl: entry.coverUrl ?? null,
        hitCount: 1,
      })
      .onConflictDoUpdate({
        target: musicCache.cacheKey,
        set: {
          title: entry.title.slice(0, 200),
          artist: entry.artist.slice(0, 200),
          source: entry.source.slice(0, 40),
          youtubeId: entry.youtubeId ?? null,
          youtubeUrl: entry.youtubeUrl ?? null,
          mp3Url: entry.mp3Url ?? null,
          telegramFileId: entry.telegramFileId,
          durationSec: entry.durationSec ?? null,
          coverUrl: entry.coverUrl ?? null,
          updatedAt: new Date(),
        },
      });
  } catch (err) {
    console.error("music db save error:", err instanceof Error ? err.message : "unknown");
  }

  await saveTrackMeta(entry.cacheKey, {
    releaseDate: entry.releaseDate ?? null,
    coverFileId: entry.coverFileId ?? null,
    coverThumbUrl: entry.coverThumbUrl ?? null,
    audioEvidence: entry.audioEvidence,
    deliveryType: entry.deliveryType,
  });

  if (shouldSaveQueryAlias(rawQuery, options?.allowLyricAlias)) {
    try {
      const aliasKey = queryDbAliasKey(rawQuery!);
      const data = { cacheKey: entry.cacheKey };
      await getDb()
        .insert(cache)
        .values({ key: aliasKey, data })
        .onConflictDoUpdate({
          target: cache.key,
          set: { data, updatedAt: new Date() },
        });
    } catch (err) {
      console.warn("music db query alias save error:", err instanceof Error ? err.message : "unknown");
    }
  }

  await warmRedis(entry, rawQuery, options?.allowLyricAlias);
}

export async function invalidateMusicCache(
  cacheKey: string,
  youtubeId?: string | null,
  rawQuery?: string
) {
  try {
    await getDb().delete(musicCache).where(eq(musicCache.cacheKey, cacheKey));
    await getDb().delete(cache).where(eq(cache.key, trackMetaDbKey(cacheKey)));
    if (rawQuery?.trim()) {
      await getDb().delete(cache).where(eq(cache.key, queryDbAliasKey(rawQuery)));
    }
  } catch (err) {
    console.warn("music db delete error:", err instanceof Error ? err.message : "unknown");
  }

  const redis = getRedis();
  if (!redis) return;
  try {
    const keys = [trackRedisKey(cacheKey)];
    if (youtubeId) keys.push(ytRedisKey(youtubeId));
    if (rawQuery?.trim()) keys.push(queryRedisKey(rawQuery));
    await redis.del(...keys);
  } catch (err) {
    console.warn("music redis delete error:", err instanceof Error ? err.message : "unknown");
  }
}
