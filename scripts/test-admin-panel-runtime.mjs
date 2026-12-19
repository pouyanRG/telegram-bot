import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "admin-panel-runtime-test-"));
try {
  const entry = join(dir, "entry.mjs");
  writeFileSync(
    entry,
    `export * from ${JSON.stringify(join(root, "lib/adminPanelRuntime"))};`,
    "utf8"
  );
  const bundled = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const out = join(dir, "runtime.mjs");
  writeFileSync(out, bundled.outputFiles[0].text, "utf8");
  const runtime = await import(`file://${out}`);
  const {
    acquireAdminPanelLock,
    releaseAdminPanelLock,
    resetAdminPanelLocksForTests,
    createStaleWhileRevalidateCache,
  } = runtime;

  resetAdminPanelLocksForTests();
  const firstLock = acquireAdminPanelLock(42, 100, 1_000);
  assert.ok(firstLock, "first lock should be acquired");
  assert.equal(acquireAdminPanelLock(42, 100, 1_050), null, "active lock should reject duplicate entry");
  releaseAdminPanelLock({ ...firstLock, token: Symbol("stale token") });
  assert.equal(acquireAdminPanelLock(42, 100, 1_050), null, "foreign release must not unlock the owner lock");
  const replacement = acquireAdminPanelLock(42, 100, 1_100);
  assert.ok(replacement, "expired lock should be replaceable");
  releaseAdminPanelLock(firstLock);
  assert.equal(acquireAdminPanelLock(42, 100, 1_101), null, "old finally must not release replacement lock");
  releaseAdminPanelLock(replacement);
  assert.ok(acquireAdminPanelLock(42, 100, 1_101), "matching token should release lock");

  let now = 0;
  let loads = 0;
  const cache = createStaleWhileRevalidateCache(100, 500);
  const clock = () => now;
  const load = async () => {
    loads++;
    return `value-${loads}`;
  };
  assert.equal(await cache.get(load, clock), "value-1");
  now = 99;
  assert.equal(await cache.get(load, clock), "value-1", "fresh cache should not reload");
  assert.equal(loads, 1);

  now = 100;
  let finishRefresh;
  const slowLoad = () => {
    loads++;
    return new Promise((resolve) => { finishRefresh = resolve; });
  };
  assert.equal(await cache.get(slowLoad, clock), "value-1", "stale data should return without waiting");
  assert.equal(await cache.get(slowLoad, clock), "value-1", "stale concurrent callers should share refresh");
  assert.equal(loads, 2, "only one stale refresh should be in flight");
  finishRefresh("value-2");
  await new Promise((resolve) => setImmediate(resolve));
  now = 150;
  assert.equal(await cache.get(load, clock), "value-2", "successful refresh should replace cached value");
  assert.equal(loads, 2, "fresh refreshed value should be reused");

  now = 700;
  let completeExpiredRefresh;
  const expiredLoad = () => {
    loads++;
    return new Promise((resolve) => { completeExpiredRefresh = resolve; });
  };
  const expired = cache.get(expiredLoad, clock);
  assert.equal(loads, 3, "expired cache should start a blocking refresh");
  completeExpiredRefresh("value-3");
  assert.equal(await expired, "value-3", "expired cache should await refresh");

  console.log("✅ admin panel lock and stale-while-revalidate tests passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
