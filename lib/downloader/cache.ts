import { eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import { getRedis } from "../rateLimit";
import { cache, downloaderCache } from "../schema";
import {
  buildDownloaderQueryHash,
  downloaderCacheKey,
  type CachedDownloaderEntry,
  type DownloadedCacheItem,
} from "./types";

const REDIS_ITEM_TTL_SEC = 60 * 60 * 24 * 30; // ۳۰ روز
const REDIS_QUERY_TTL_SEC = 60 * 60 * 24 * 7; // ۷ روز
const DB_QUERY_ALIAS_MAX_AGE_MS = 60 * 60 * 24 * 30 * 1000;

const itemRedisKey = (cacheKey: string) => `social:item:${cacheKey}`;
const queryRedisKey = (rawQuery: string) => `social:q:${buildDownloaderQueryHash(rawQuery)}`;
const queryDbAliasKey = (rawQuery: string) => `social_q:${buildDownloaderQueryHash(rawQuery)}`;

function parseEntry(raw: unknown): CachedDownloaderEntry | null {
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
  const candidate = obj as Partial<CachedDownloaderEntry>;
  if (typeof candidate.cacheKey !== "string") return null;
  if (!Array.isArray(candidate.items) || candidate.items.length === 0) return null;
  const items = candidate.items.filter(
    (item): item is DownloadedCacheItem =>
      Boolean(item) &&
      (item.type === "video" || item.type === "photo") &&
      typeof item.fileId === "string" &&
      item.fileId.length > 0
  );
  if (!items.length) return null;
  return {
    cacheKey: candidate.cacheKey,
    platform: candidate.platform === "instagram" ? "instagram" : "tiktok",
    mediaId: typeof candidate.mediaId === "string" ? candidate.mediaId : "",
    author: candidate.author ?? null,
    caption: candidate.caption ?? null,
    durationSec: typeof candidate.durationSec === "number" ? candidate.durationSec : null,
    coverUrl: candidate.coverUrl ?? null,
    items,
    provider: candidate.provider ?? null,
  };
}

function validateEntry(entry: CachedDownloaderEntry): CachedDownloaderEntry | null {
  const items = entry.items.filter(
    (item) =>
      item &&
      (item.type === "video" || item.type === "photo") &&
      typeof item.fileId === "string" &&
      item.fileId.length > 0
  );
  if (!items.length) return null;
  return { ...entry, items };
}

async function warmRedis(entry: CachedDownloaderEntry, rawQuery?: string) {
  const redis = getRedis();
  if (!redis) return;
  try {
    const payload = JSON.stringify(entry);
    const ops: Promise<unknown>[] = [
      redis.set(itemRedisKey(entry.cacheKey), payload, { ex: REDIS_ITEM_TTL_SEC }),
    ];
    if (rawQuery?.trim()) {
      ops.push(
        redis.set(queryRedisKey(rawQuery), entry.cacheKey, { ex: REDIS_QUERY_TTL_SEC })
      );
    }
    await Promise.all(ops);
  } catch (err) {
    console.warn(
      "downloader redis warm error:",
      err instanceof Error ? err.message : "unknown"
    );
  }
}

/** جستجو با alias لینک خام (لینک کوتاه/با پارامتر) — دفعهٔ دوم حتی redirect هم نمی‌خورد */
export async function lookupDownloaderByQueryAlias(
  rawQuery: string
): Promise<CachedDownloaderEntry | null> {
  if (!rawQuery.trim()) return null;

  const redis = getRedis();
  if (redis) {
    try {
      const mapped = await redis.get<string>(queryRedisKey(rawQuery));
      if (mapped && typeof mapped === "string") {
        const hit = await lookupDownloaderCache(mapped, rawQuery);
        if (hit) return hit;
      }
    } catch (err) {
      console.warn(
        "downloader redis query lookup error:",
        err instanceof Error ? err.message : "unknown"
      );
    }
  }

  try {
    const [row] = await getDb()
      .select()
      .from(cache)
      .where(eq(cache.key, queryDbAliasKey(rawQuery)))
      .limit(1);
    const mapped = (row?.data as { cacheKey?: unknown } | undefined)?.cacheKey;
    if (typeof mapped !== "string" || !mapped) return null;
    if (row.updatedAt && Date.now() - row.updatedAt.getTime() > DB_QUERY_ALIAS_MAX_AGE_MS) {
      return null;
    }
    return await lookupDownloaderCache(mapped, rawQuery);
  } catch (err) {
    console.warn(
      "downloader db query lookup error:",
      err instanceof Error ? err.message : "unknown"
    );
    return null;
  }
}

export async function lookupDownloaderCache(
  cacheKey: string,
  rawQuery?: string
): Promise<CachedDownloaderEntry | null> {
  if (!cacheKey) return null;
  const redis = getRedis();

  if (redis) {
    try {
      const hit = parseEntry(await redis.get(itemRedisKey(cacheKey)));
      if (hit) return hit;
    } catch (err) {
      console.warn(
        "downloader redis lookup error:",
        err instanceof Error ? err.message : "unknown"
      );
    }
  }

  try {
    const [row] = await getDb()
      .select()
      .from(downloaderCache)
      .where(eq(downloaderCache.cacheKey, cacheKey))
      .limit(1);
    if (!row || !row.items?.length) return null;

    const entry = validateEntry({
      cacheKey: row.cacheKey,
      platform: row.platform === "instagram" ? "instagram" : "tiktok",
      mediaId: row.mediaId,
      author: row.author,
      caption: row.caption,
      durationSec: row.durationSec,
      coverUrl: row.coverUrl,
      items: row.items as DownloadedCacheItem[],
      provider: row.provider,
    });
    if (!entry) return null;

    await warmRedis(entry, rawQuery);
    return entry;
  } catch (err) {
    console.warn(
      "downloader db lookup error:",
      err instanceof Error ? err.message : "unknown"
    );
    return null;
  }
}

export async function recordDownloaderCacheHit(cacheKey: string) {
  try {
    await getDb()
      .update(downloaderCache)
      .set({ hitCount: sql`${downloaderCache.hitCount} + 1`, updatedAt: new Date() })
      .where(eq(downloaderCache.cacheKey, cacheKey));
  } catch (err) {
    console.warn(
      "downloader hit increment error:",
      err instanceof Error ? err.message : "unknown"
    );
  }
}

export async function saveDownloaderCache(
  entry: CachedDownloaderEntry,
  rawQuery?: string
): Promise<void> {
  if (!entry.cacheKey || !entry.items.length) return;

  try {
    await getDb()
      .insert(downloaderCache)
      .values({
        cacheKey: entry.cacheKey,
        platform: entry.platform,
        mediaId: entry.mediaId.slice(0, 80),
        author: entry.author?.slice(0, 200) ?? null,
        caption: entry.caption?.slice(0, 2200) ?? null,
        durationSec: entry.durationSec ?? null,
        coverUrl: entry.coverUrl ?? null,
        provider: entry.provider?.slice(0, 40) ?? null,
        items: entry.items,
        hitCount: 1,
      })
      .onConflictDoUpdate({
        target: downloaderCache.cacheKey,
        set: {
          author: entry.author?.slice(0, 200) ?? null,
          caption: entry.caption?.slice(0, 2200) ?? null,
          durationSec: entry.durationSec ?? null,
          coverUrl: entry.coverUrl ?? null,
          provider: entry.provider?.slice(0, 40) ?? null,
          items: entry.items,
          updatedAt: new Date(),
        },
      });
  } catch (err) {
    console.error(
      "downloader db save error:",
      err instanceof Error ? err.message : "unknown"
    );
  }

  if (rawQuery?.trim()) {
    try {
      const data = { cacheKey: entry.cacheKey };
      await getDb()
        .insert(cache)
        .values({ key: queryDbAliasKey(rawQuery), data })
        .onConflictDoUpdate({
          target: cache.key,
          set: { data, updatedAt: new Date() },
        });
    } catch (err) {
      console.warn(
        "downloader db query alias save error:",
        err instanceof Error ? err.message : "unknown"
      );
    }
  }

  await warmRedis(entry, rawQuery);
}

export async function invalidateDownloaderCache(cacheKey: string, rawQuery?: string) {
  try {
    await getDb().delete(downloaderCache).where(eq(downloaderCache.cacheKey, cacheKey));
    if (rawQuery?.trim()) {
      await getDb().delete(cache).where(eq(cache.key, queryDbAliasKey(rawQuery)));
    }
  } catch (err) {
    console.warn(
      "downloader db delete error:",
      err instanceof Error ? err.message : "unknown"
    );
  }

  const redis = getRedis();
  if (!redis) return;
  try {
    const keys = [itemRedisKey(cacheKey)];
    if (rawQuery?.trim()) keys.push(queryRedisKey(rawQuery));
    await redis.del(...keys);
  } catch (err) {
    console.warn(
      "downloader redis delete error:",
      err instanceof Error ? err.message : "unknown"
    );
  }
}
