import { sql, like } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { getDb } from "../db";
import { cache, newsDeliveryQueue } from "../schema";
import type { NewsStory } from "./index";
import { getNewsAlertSubscribers } from "./index";

function resultRows(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)) return result.rows;
  return [];
}

const CURSOR_KEY = "news:alerts:cursor:v1";

const LOCK_KEY = "news:alerts:worker-lock:v1";
export async function acquireNewsWorkerLock() {
  const token = randomUUID();
  const data = JSON.stringify({ token });
  const result = await getDb().execute(sql`
    INSERT INTO cache (key, data, updated_at) VALUES (${LOCK_KEY}, ${data}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET data = excluded.data, updated_at = now()
    WHERE cache.updated_at < now() - interval '65 seconds'
    RETURNING key
  `);
  return resultRows(result).length ? token : null;
}
export async function releaseNewsWorkerLock(token: string) {
  await getDb().execute(sql`DELETE FROM cache WHERE key = ${LOCK_KEY} AND data->>'token' = ${token}`);
}

/** Persist the full payload before advancing the feed cursor, in one transaction. */
export async function enqueueNewsAlerts(stories: NewsStory[]) {
  const subscribers = await getNewsAlertSubscribers();
  // Preserve deliveries made by the previous implementation during rollout.
  const states = new Map<number, Set<string>>();
  const stateRows = await getDb().select().from(cache).where(like(cache.key, "news-state:iranintl:%"));
  for (const row of stateRows) {
    const id = Number(row.key.slice("news-state:iranintl:".length));
    const data = (row.data && typeof row.data === "object" ? row.data : {}) as { deliveredIds?: unknown };
    if (Number.isSafeInteger(id) && Array.isArray(data.deliveredIds)) {
      states.set(id, new Set(data.deliveredIds.filter((value): value is string => typeof value === "string")));
    }
  }
  return getDb().transaction(async (tx) => {
    await tx.insert(cache).values({ key: CURSOR_KEY, data: {} }).onConflictDoNothing();
    const result = await tx.execute(sql`SELECT data FROM cache WHERE key = ${CURSOR_KEY} FOR UPDATE`);
    const row = resultRows(result)[0] as { data?: { ids?: unknown } } | undefined;
    const previous = row?.data?.ids;
    const currentIds = stories.map((story) => story.id);
    if (!Array.isArray(previous)) {
      await tx.execute(sql`UPDATE cache SET data = ${JSON.stringify({ ids: currentIds })}::jsonb, updated_at = now() WHERE key = ${CURSOR_KEY}`);
      return { initialized: true, queued: 0 };
    }
    const old = new Set(previous.filter((id): id is string => typeof id === "string"));
    const rows: { userId: number; storyId: string; story: NewsStory }[] = [];
    for (const story of stories) {
      if (old.has(story.id)) continue;
      for (const sub of subscribers) {
        if ((story.categoryIds ?? [story.categoryId]).some((id) => sub.selected.includes(id)) && !states.get(sub.userId)?.has(story.id)) {
          rows.push({ userId: sub.userId, storyId: story.id, story });
        }
      }
    }
    // Keep query parameter counts bounded for large subscriber populations.
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(newsDeliveryQueue).values(rows.slice(i, i + 500)).onConflictDoNothing();
    }
    await tx.execute(sql`UPDATE cache SET data = ${JSON.stringify({ ids: currentIds })}::jsonb, updated_at = now() WHERE key = ${CURSOR_KEY}`);
    return { initialized: false, queued: rows.length };
  });
}

export type NewsDelivery = { user_id: number | string; story_id: string; story: NewsStory; attempts: number; lease_token: string };

/** An expired lease is reclaimable after a crash. SKIP LOCKED separates workers. */
export async function claimNewsDelivery(): Promise<NewsDelivery | null> {
  const token = randomUUID();
  const rows = await getDb().execute(sql`
    WITH candidate AS (
      SELECT user_id, story_id FROM news_delivery_queue
      WHERE (status = 'pending' AND available_at <= now()) OR (status = 'sending' AND lease_until < now())
      ORDER BY created_at, user_id FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE news_delivery_queue q SET status = 'sending', attempts = q.attempts + 1,
      lease_until = now() + interval '2 minutes', lease_token = ${token}
    FROM candidate c WHERE q.user_id = c.user_id AND q.story_id = c.story_id
    RETURNING q.user_id, q.story_id, q.story, q.attempts, q.lease_token
  `);
  return (resultRows(rows)[0] as NewsDelivery | undefined) ?? null;
}

export async function finishNewsDelivery(job: NewsDelivery, outcome: "sent" | "cancelled" | "retry", delaySeconds = 60) {
  // Include the lease token, so an expired worker cannot overwrite a newer claim.
  await getDb().execute(sql`
    UPDATE news_delivery_queue SET status = ${outcome === "retry" ? "pending" : outcome},
      available_at = now() + (${Math.max(1, Math.min(86400, delaySeconds))} * interval '1 second'),
      finished_at = CASE WHEN ${outcome} = 'retry' THEN NULL ELSE now() END, lease_until = NULL, lease_token = NULL
    WHERE user_id = ${job.user_id} AND story_id = ${job.story_id} AND status = 'sending' AND lease_token = ${job.lease_token}
  `);
}

export async function cleanupNewsQueue() {
  await getDb().execute(sql`DELETE FROM news_delivery_queue WHERE status IN ('sent', 'cancelled') AND finished_at < now() - interval '30 days'`);
}
