import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

const dir = await mkdtemp(join(process.cwd(), ".news-db-test-"));
const pg = new PGlite();
try {
  await pg.exec(`CREATE TABLE cache (key text PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());`);
  const migration = await readFile("drizzle/0002_news_delivery_queue.sql", "utf8");
  await pg.exec(migration);
  await pg.exec(migration); // Applying the migration twice must be safe.
  const entry = join(dir, "entry.ts");
  await writeFile(entry, `export * from ${JSON.stringify(join(process.cwd(), "lib/news/index.ts"))};\nexport * from ${JSON.stringify(join(process.cwd(), "lib/news/queue.ts"))};\nexport { setDbForTests } from ${JSON.stringify(join(process.cwd(), "lib/db.ts"))};`);
  const out = join(dir, "entry.mjs");
  await build({ entryPoints: [entry], outfile: out, bundle: true, packages: "external", platform: "node", format: "esm", logLevel: "silent" });
  const n = await import(pathToFileURL(out));
  n.setDbForTests(drizzle(pg));
  const story = { id: "0123456789abcdef", title: "خبر", description: "متن", url: "https://example.com", imageUrl: null,
    publishedAt: null, categoryId: "012345abcdef", categoryIds: ["012345abcdef"], category: "ایران" };
  await pg.query("INSERT INTO cache(key,data) VALUES ($1,$2::jsonb)", ["news-pref:iranintl:123", JSON.stringify({ selected: [story.categoryId], alertsEnabled: true })]);
  await Promise.all([
    n.markNewsRead(123, story.id),
    n.markNewsRead(123, "1111111111111111"),
    n.markNewsRead(123, "2222222222222222"),
  ]);
  assert.equal((await n.getNewsUserState(123)).readIds.length, 3, "concurrent state writes are preserved");
  assert.equal(await n.toggleNewsFavorite(123, story.id), true);
  assert.deepEqual((await n.getNewsUserState(123)).favoriteIds, [story.id]);
  const many = Array.from({ length: 120 }, (_, i) => i.toString(16).padStart(16, "0"));
  await pg.query("INSERT INTO cache(key,data) VALUES ($1,$2::jsonb)", ["news-state:iranintl:555", JSON.stringify({ favoriteIds: many })]);
  assert.equal((await n.getNewsUserState(555)).favoriteIds.length, 120, "favorites are not silently truncated");
  await pg.query("INSERT INTO cache(key,data) VALUES ($1,$2::jsonb), ($3,$4::jsonb)", ["news-pref:iranintl:124", JSON.stringify({ selected: [story.categoryId], alertsEnabled: true }), "news-state:iranintl:124", JSON.stringify({ deliveredIds: [story.id] })]);
  await n.archiveNewsStory(story);
  assert.equal((await n.searchNewsStories("خبر", [])).length, 1);
  assert.equal((await n.searchNewsStories("ناموجود", [])).length, 0);
  await n.archiveNewsStory({ ...story, id: "abcdefabcdefabcd", title: "کشـور", description: "" });
  assert.equal((await n.searchNewsStories("کشور", [])).length, 1, "SQL search removes tatweel like JS normalization");
  await n.saveNewsUnreadSession(123, [story.id, "abcdefabcdefabcd"]);
  assert.deepEqual(await n.getNewsUnreadSession(123), [story.id, "abcdefabcdefabcd"]);
  assert.equal(await n.getNewsUnreadSession(999), null);
  await pg.exec("UPDATE cache SET updated_at = now() - interval '31 days' WHERE key LIKE 'news-story:%'");
  await n.cleanupNewsArchive();
  assert.equal((await n.getArchivedNewsStories([story.id], [])).length, 1, "favorite survives cleanup");
  await n.toggleNewsFavorite(123, story.id);
  await Promise.all([n.changeNewsSelection(123, "toggle", ["aaaaaaaaaaaa"]), n.changeNewsSelection(123, "toggle", ["bbbbbbbbbbbb"])]);
  assert.deepEqual(new Set(await n.getNewsSelection(123)), new Set([story.categoryId, "aaaaaaaaaaaa", "bbbbbbbbbbbb"]));
  await n.cleanupNewsArchive();
  assert.equal((await n.getArchivedNewsStories([story.id], [])).length, 0, "unfavorited old item is removed");
  const lock = await n.acquireNewsWorkerLock();
  assert.ok(lock);
  assert.equal(await n.acquireNewsWorkerLock(), null);
  await n.releaseNewsWorkerLock("invalid-token");
  assert.equal(await n.acquireNewsWorkerLock(), null);
  await n.releaseNewsWorkerLock(lock);
  assert.equal((await n.enqueueNewsAlerts([])).initialized, true);
  assert.equal((await n.enqueueNewsAlerts([story])).queued, 1);
  assert.equal((await n.enqueueNewsAlerts([story])).queued, 0);
  const job = await n.claimNewsDelivery();
  assert.equal(job.story_id, story.id);
  assert.equal(await n.claimNewsDelivery(), null, "leased job cannot be double-claimed");
  await n.finishNewsDelivery({ ...job, lease_token: "wrong" }, "sent");
  assert.equal(await n.claimNewsDelivery(), null, "wrong lease cannot finish job");
  await n.finishNewsDelivery(job, "retry", 1);
  assert.equal(await n.claimNewsDelivery(), null, "retry is delayed");
  await pg.exec("UPDATE news_delivery_queue SET available_at = now() - interval '1 second'");
  const retry = await n.claimNewsDelivery();
  assert.equal(retry.story.title, "خبر", "payload survives feed removal");
  assert.equal(retry.attempts, 2);
  await pg.exec("UPDATE news_delivery_queue SET lease_until = now() - interval '1 second'");
  const reclaimed = await n.claimNewsDelivery();
  assert.equal(reclaimed.attempts, 3);
  await n.finishNewsDelivery(retry, "sent");
  assert.equal((await pg.query("SELECT status FROM news_delivery_queue")).rows[0].status, "sending", "old lease cannot finish reclaimed job");
  await n.finishNewsDelivery(reclaimed, "sent");
  const result = await pg.query("SELECT status FROM news_delivery_queue");
  assert.equal(result.rows[0].status, "sent");
  console.log("News Postgres archive, atomic state, queue and lease tests passed.");
} finally {
  await pg.close();
  await rm(dir, { recursive: true, force: true });
}
