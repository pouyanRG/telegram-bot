import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { build } from "esbuild";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const dir = await mkdtemp(join(process.cwd(), ".media-jobs-test-"));
const pg = new PGlite();
try {
  await pg.exec(`
    CREATE TABLE users (telegram_id bigint, is_banned boolean, ban_until timestamptz);
    CREATE TABLE voice_jobs (id serial, status text, created_at timestamptz);
    CREATE TABLE processed_updates (created_at timestamptz);
    CREATE TABLE cache (key text PRIMARY KEY, data jsonb, updated_at timestamptz);
    CREATE TABLE music_cache (created_at timestamptz, hit_count int);
    CREATE TABLE quotas (day text);
    CREATE TABLE operational_errors (last_seen_at timestamptz);
    INSERT INTO processed_updates VALUES (now() - interval '3 days');
    INSERT INTO operational_errors VALUES (now() - interval '31 days');
  `);
  const entry = join(dir, "entry.ts");
  await writeFile(entry, `export { housekeeping } from ${JSON.stringify(join(process.cwd(), "lib/middleware.ts"))};\nexport { claimMediaJob, releaseMediaJob, reapStaleMediaJobs } from ${JSON.stringify(join(process.cwd(), "lib/videoNotePipeline.ts"))};\nexport { setDbForTests } from ${JSON.stringify(join(process.cwd(), "lib/db.ts"))};`);
  const out = join(dir, "entry.mjs");
  await build({ entryPoints: [entry], outfile: out, bundle: true, packages: "external", platform: "node", format: "esm", logLevel: "silent" });
  const m = await import(pathToFileURL(out));
  m.setDbForTests(drizzle(pg));
  const errors = [];
  const orig = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await m.housekeeping();
    assert.equal((await pg.query("select * from processed_updates")).rows.length, 0);
    assert.equal((await pg.query("select * from operational_errors")).rows.length, 0);
    const NativeDate = globalThis.Date;
    globalThis.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : [0])); }
      static now() { return NativeDate.now(); }
    };
    try {
      assert.equal(await m.claimMediaJob({ chatId: 1, messageId: 2, userId: 3, kind: "video-note" }), true);
    } finally { globalThis.Date = NativeDate; }
    const lease = await pg.query("select extract(epoch from now() - updated_at) as age from cache where key = 'media_job_lock:1:2'");
    assert.ok(Number(lease.rows[0].age) < 5, "lease timestamp must come from the DB, not the worker clock");
    assert.equal(await m.claimMediaJob({ chatId: 1, messageId: 2, userId: 3, kind: "video-note" }), false);
    await m.releaseMediaJob({ chatId: 1, messageId: 2, status: "done" });
    assert.equal(await m.claimMediaJob({ chatId: 1, messageId: 2, userId: 3, kind: "video-note" }), false);
    await pg.exec("UPDATE cache SET updated_at = now() - interval '89 seconds' WHERE key LIKE 'media_job_lock:%'");
    assert.equal(await m.claimMediaJob({ chatId: 1, messageId: 2, userId: 3, kind: "video-note" }), false, "lease not expired");
    await pg.exec("UPDATE cache SET updated_at = now() - interval '91 seconds' WHERE key LIKE 'media_job_lock:%'");
    const claims = await Promise.all(Array.from({length: 10}, () => m.claimMediaJob({ chatId: 1, messageId: 2, userId: 3, kind: "video-note" })));
    assert.equal(claims.filter(Boolean).length, 1, "only one worker may acquire an expired distributed lease");
    await m.releaseMediaJob({ chatId: 1, messageId: 2, status: "done" });
    assert.equal(await m.claimMediaJob({ chatId: 1, messageId: 2, userId: 3, kind: "video-note" }), false,
      "late release of an old worker must not unlock the new lease");
    await m.reapStaleMediaJobs();
    assert.equal(errors.length, 0, "missing optional relation must not be reported as a generic DB failure");
    await pg.exec("DROP TABLE cache");
    assert.equal(await m.claimMediaJob({ chatId: 3, messageId: 4, userId: 3, kind: "video-note" }), false,
      "a failed fallback lease must not start an unprotected conversion");
    assert.ok(errors.some(args => String(args[0]).includes("fallback lock failed")));
    await pg.exec("CREATE TABLE media_jobs (id serial, user_id bigint, chat_id bigint, message_id bigint, kind text, status text, expires_at timestamptz, finished_at timestamptz, duration_ms int, created_at timestamptz DEFAULT now(), UNIQUE(chat_id,message_id))");
    assert.equal(await m.claimMediaJob({ chatId: 1, messageId: 2, userId: 3, kind: "video-note" }), true);
    assert.equal(await m.claimMediaJob({ chatId: 1, messageId: 2, userId: 3, kind: "video-note" }), false);
    await m.releaseMediaJob({ chatId: 1, messageId: 2, status: "done" });
    assert.equal((await pg.query("select status from media_jobs")).rows[0].status, "done");
    assert.equal(await m.claimMediaJob({ chatId: 9, messageId: 9, userId: 3, kind: "video-note" }), true);
    const expiry = await pg.query("select extract(epoch from expires_at - now()) as ttl from media_jobs where chat_id = 9");
    assert.ok(Number(expiry.rows[0].ttl) > 85 && Number(expiry.rows[0].ttl) <= 90);
    await pg.exec("update media_jobs set expires_at = now() - interval '1 second' where chat_id = 9");
    await m.reapStaleMediaJobs();
    assert.equal((await pg.query("select status from media_jobs where chat_id = 9")).rows[0].status, "failed");
    assert.equal(await m.claimMediaJob({ chatId: 9, messageId: 9, userId: 3, kind: "video-note" }), false,
      "table-backed unique key still blocks a reaped row until cleanup");
  } finally { console.error = orig; }
  console.log("optional media_jobs housekeeping, claim and release: passed");
} finally {
  await pg.close();
  await rm(dir, { recursive: true, force: true });
}
