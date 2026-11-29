import { eq, or, sql } from "drizzle-orm";
import { getDb } from "../db";
import { getRedis } from "../rateLimit";
import { cache, musicCache } from "../schema";
import { buildQueryHashKey, type CachedMusicEntry } from "./types";

const REDIS_TRACK_TTL_SEC = 60 * 60 * 24 * 30; // 30 days
const REDIS_QUERY_TTL_SEC = 60 * 60 * 24 * 7; // 7 days
const DB_QUERY_ALIAS_MAX_AGE_MS = 60 * 60 * 24 * 30 * 1000; // 30 days

const trackRedisKey = (cacheKey: string) => `music:track:${cacheKey}`;
const ytRedisKey = (youtubeId: string) => `music:yt:${youtubeId}`;
const queryRedisKey = (rawQuery: string) => `music:q:${buildQueryHashKey(rawQuery)}`;
const queryDbAliasKey = (rawQuery: string) => `music_q:${buildQueryHashKey(rawQuery)}`;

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
  };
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
    if (rawQuery?.trim()) {
      ops.push(redis.set(queryRedisKey(rawQuery), entry.cacheKey, { ex: REDIS_QUERY_TTL_SEC }));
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
        if (hit) return hit;
      }
      if (youtubeId) {
        const hit = parseCachedPayload(await redis.get(ytRedisKey(youtubeId)));
        if (hit) return hit;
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
    };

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
  rawQuery?: string
): Promise<void> {
  if (!entry.cacheKey || !entry.telegramFileId) return;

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

  if (rawQuery?.trim()) {
    try {
      const aliasKey = queryDbAliasKey(rawQuery);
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

  await warmRedis(entry, rawQuery);
}

export async function invalidateMusicCache(
  cacheKey: string,
  youtubeId?: string | null,
  rawQuery?: string
) {
  try {
    await getDb().delete(musicCache).where(eq(musicCache.cacheKey, cacheKey));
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
