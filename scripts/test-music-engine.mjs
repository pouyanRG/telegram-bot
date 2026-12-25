/**
 * تست‌های واحد و خط تولید کامل موتور موزیک و شزم (بدون نیاز به اینترنت بیرونی):
 *  - نرمال‌سازی متن فارسی/انگلیسی، تشخیص شعر، بی‌کلام و امنیت SSRF
 *  - پارسر cheerio برای سایت موزیکفا (انتخاب کیفیت 320 و اولویت نسبت به 128/دمو)
 *  - جستجو و امتیازدهی youtube-sr
 *  - کلاینت Cobalt API (tunnel / redirect / picker / error / timeout)
 *  - شزم (node-shazam + shazamio-core WASM + پاک‌سازی temp)
 *  - کش دولایه Upstash Redis + Drizzle (Redis hit، DB hit + warm-up، invalidate)
 *  - جریان‌های کامل ۴ ورودی + stream fallback هنگام خطای 400 تلگرام
 * اجرا: npm run test:music
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();

// ---------- حفاظ شبکه: هیچ تستی نباید به اینترنت واقعی وصل شود ----------
const __origFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const isCatalog = /itunes\.apple\.com|api\.deezer\.com/.test(url);
  if (isCatalog && !globalThis.__allowEnrichFetch) {
    return new Response("blocked in tests", { status: 404 });
  }
  return __origFetch(input, init);
};

const dir = mkdtempSync(join(tmpdir(), "music-engine-test-"));
const entry = join(dir, "entry.ts");

await writeFile(
  entry,
  [
    `export * from ${JSON.stringify(join(root, "lib/music/types"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/persian"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/songMatch"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/cobalt"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/providers"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/musicVideoRules"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/shazam"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/cache"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/pipeline"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/musicDiagnostics"))};`,
    `export { detectAudioContainerExt, hasValidAudioSignature, isBogusUpstreamPayload, fetchCoverBuffer, transcodeWebmToM4a, tagNonMp3Audio, tagNonMp3AudioOrKeepOriginal, AudioTagToolUnavailableError, sendMusicAudioMessage, setHandlerFfmpegForTests, buildMusicCaptionHtml, updateCoverCaption, detectId3v2TagSize, stripId3v2Tag, buildId3v2Tag, applyId3v2ToMp3Buffer, inspectId3v23Output, prepareAudioThumbnail, scaleCoverToJpeg, createId3RewrittenMp3Stream } from ${JSON.stringify(join(root, "lib/music/handler"))};`,
    `export { setFfmpegBinariesForTests } from ${JSON.stringify(join(root, "lib/ffmpeg"))};`,
    `export { setDbForTests } from ${JSON.stringify(join(root, "lib/db"))};`,
    `export { setRedisForTests } from ${JSON.stringify(join(root, "lib/rateLimit"))};`,
    `export { Shazam } from "node-shazam";`,
    `export { drizzle } from "drizzle-orm/postgres-js";`,
    `export * as schema from ${JSON.stringify(join(root, "lib/schema"))};`,
  ].join("\n") + "\n",
  "utf8"
);

const bundled = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "node22",
  absWorkingDir: root,
  plugins: [
    {
      name: "external-deps",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          const imp = args.path;
          if (imp.startsWith("node:")) return;
          if (!imp.startsWith(".") && !imp.startsWith("/") && !imp.startsWith("@/")) {
            return { path: imp, external: true };
          }
          if (imp.startsWith("@/")) {
            const resolved = join(root, imp.slice(2)).replace(/\.ts$/, "");
            return { path: existsSync(resolved) ? resolved : `${resolved}.ts` };
          }
          return undefined;
        });
      },
    },
  ],
});

const outFile = join(root, ".arena-music-test-bundle.mjs");
await writeFile(outFile, bundled.outputFiles[0].text, "utf8");

let failures = 0;
try {
const m = await import("file://" + outFile);
async function test(name, fn) {
  try {
    await fn();
    console.log("  ✅ " + name);
  } catch (err) {
    failures++;
    console.error("  ❌ " + name + "\n     " + (err?.stack || err?.message || err));
  }
}

/** همان هدفی که از متن خام کاربر، بدون شناسایی قبلی، ساخته می‌شود */
const textTarget = (query) => m.buildSongTarget({ ...m.parseArtistAndTitle(query), identifiedBy: "query" }, query);

// ---------- In-memory Redis & Drizzle mocks ----------
function createMockRedis() {
  const store = new Map();
  const expirations = new Map();
  return {
    store,
    expirations,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value, options = {}) {
      store.set(key, value);
      if (typeof options.ex === "number") expirations.set(key, options.ex);
      return "OK";
    },
    async del(...keys) {
      let count = 0;
      for (const k of keys) {
        if (store.delete(k)) count++;
        expirations.delete(k);
      }
      return count;
    },
    async sadd(key, ...members) {
      let values = store.get(key);
      if (!(values instanceof Set)) {
        values = new Set();
        store.set(key, values);
      }
      let added = 0;
      for (const member of members) {
        if (!values.has(member)) added++;
        values.add(member);
      }
      return added;
    },
    async srem(key, ...members) {
      const values = store.get(key);
      if (!(values instanceof Set)) return 0;
      let removed = 0;
      for (const member of members) if (values.delete(member)) removed++;
      return removed;
    },
    async smembers(key) {
      const values = store.get(key);
      return values instanceof Set ? [...values] : [];
    },
    async expire() {
      return 1;
    },
  };
}

function createMockDb() {
  const rows = new Map();
  const cacheRows = new Map();
  const fakeSql = Object.assign(
    () => Promise.resolve([]),
    {
      options: { parsers: {}, serializers: {} },
      unsafe(query, rawParams = []) {
        const sqlText = String(query).trim();
        const params = Array.isArray(rawParams[rawParams.length - 1])
          ? rawParams[rawParams.length - 1]
          : rawParams;

        const exec = () => {
          if (/^select\b/i.test(sqlText) && /from\s+"?music_cache"?/i.test(sqlText)) {
            const list = [...rows.values()];
            const ck = sqlText.match(/"cache_key"\s*=\s*\$(\d+)/);
            const yt = sqlText.match(/"youtube_id"\s*=\s*\$(\d+)/);
            const filtered = list.filter((r) => {
              const mCk = ck ? r.cache_key === params[Number(ck[1]) - 1] : false;
              const mYt = yt ? r.youtube_id === params[Number(yt[1]) - 1] : false;
              return ck && yt ? mCk || mYt : ck ? mCk : yt ? mYt : true;
            });
            const colsMatch = sqlText.match(/^select\s+([\s\S]*?)\s+from\s/i);
            const cols = colsMatch
              ? colsMatch[1].split(",").map((c) => c.trim().replace(/^.*\./, "").replace(/"/g, ""))
              : [];
            const selected = /\blimit\b/i.test(sqlText) ? filtered.slice(0, 1) : filtered;
            return selected.map((obj) => cols.map((c) => obj[c] ?? null));
          }
          if (/^select\b/i.test(sqlText) && /from\s+"?cache"?/i.test(sqlText)) {
            const k = sqlText.match(/"key"\s*=\s*\$(\d+)/);
            const list = k
              ? [...cacheRows.values()].filter((r) => r.key === params[Number(k[1]) - 1])
              : [...cacheRows.values()];
            const colsMatch = sqlText.match(/^select\s+([\s\S]*?)\s+from\s/i);
            const cols = colsMatch
              ? colsMatch[1].split(",").map((c) => c.trim().replace(/^.*\./, "").replace(/"/g, ""))
              : [];
            const selected = /\blimit\b/i.test(sqlText) ? list.slice(0, 1) : list;
            return selected.map((obj) => cols.map((c) => obj[c] ?? null));
          }
          if (/^insert\s+into\s+"?music_cache"?/i.test(sqlText)) {
            const colMatch = sqlText.match(/\(([^)]*)\)\s*values\s*\(([^)]*)\)/i);
            const cols = colMatch[1].split(",").map((c) => c.trim().replace(/"/g, ""));
            const slots = colMatch[2].split(",").map((c) => c.trim());
            const rec = {};
            slots.forEach((slot, i) => {
              const pm = slot.match(/^\$(\d+)$/);
              rec[cols[i]] = pm ? params[Number(pm[1]) - 1] : 1;
            });
            rows.set(rec.cache_key, {
              id: rows.size + 1,
              ...rec,
              created_at: new Date(),
              updated_at: new Date(),
            });
            return [];
          }
          if (/^insert\s+into\s+"?cache"?/i.test(sqlText)) {
            const colMatch = sqlText.match(/\(([^)]*)\)\s*values\s*\(([^)]*)\)/i);
            const cols = colMatch[1].split(",").map((c) => c.trim().replace(/"/g, ""));
            const slots = colMatch[2].split(",").map((c) => c.trim());
            const rec = {};
            slots.forEach((slot, i) => {
              const pm = slot.match(/^\$(\d+)$/);
              rec[cols[i]] = pm ? params[Number(pm[1]) - 1] : new Date();
            });
            cacheRows.set(rec.key, {
              key: rec.key,
              data: typeof rec.data === "string" ? JSON.parse(rec.data) : rec.data,
              updated_at: new Date(),
            });
            return [];
          }
          if (/^update\s+"?music_cache"?/i.test(sqlText)) {
            const ck = sqlText.match(/"cache_key"\s*=\s*\$(\d+)/);
            if (ck) {
              const r = rows.get(params[Number(ck[1]) - 1]);
              if (r) r.hit_count = (r.hit_count || 1) + 1;
            }
            return [];
          }
          if (/^delete\s+from\s+"?music_cache"?/i.test(sqlText)) {
            const ck = sqlText.match(/"cache_key"\s*=\s*\$(\d+)/);
            if (ck) rows.delete(params[Number(ck[1]) - 1]);
            else rows.clear();
            return [];
          }
          if (/^delete\s+from\s+"?cache"?/i.test(sqlText)) {
            const k = sqlText.match(/"key"\s*=\s*\$(\d+)/);
            if (k) cacheRows.delete(params[Number(k[1]) - 1]);
            else cacheRows.clear();
            return [];
          }
          return [];
        };

        const p = Promise.resolve().then(exec);
        return {
          then: (res, rej) => p.then(res, rej),
          values: () => p,
          catch: (fn) => p.catch(fn),
        };
      },
    }
  );
  const db = m.drizzle(fakeSql, { schema: m.schema });
  db.rows = rows;
  db.cacheRows = cacheRows;
  return db;
}

console.log("\n--- تست‌های واحد و پایپ‌لاین موتور موزیک و شزم ---\n");

await test("types: نرمال‌سازی فارسی، تشخیص بی‌کلام، شعر و پارس خواننده/عنوان", async () => {
  assert.equal(m.normalizeMusicText("موسيقي  يک  بي\u200cکلام"), "موسیقی یک بی کلام");
  assert.equal(m.normalizeTrackIdentity("𝐁𝐚𝐛𝐲𝐝𝐨𝐥𝐥 [Official Audio]"), "babydoll");
  assert.equal(m.isPersianText("محسن چاوشی"), true);
  assert.equal(m.isPersianText("Coldplay"), false);
  assert.equal(m.isLikelyInstrumental("آهنگ بی کلام پیانو"), true);
  assert.equal(m.isLikelyInstrumental("Hans Zimmer Time"), false);
  assert.equal(m.classifyUserInput("وقتی که دلت تنگ شده و بارون میباره تو شب").kind, "search_phrase");
  assert.equal(m.classifyUserInput("شادمهر عقیلی - تقدیر").kind, "exact_artist_title");

  const parsed = m.parseArtistAndTitle(
    "Shadmehr Aghili - Taghdir (Official Music Video) | شادمهر عقیلی - تقدیر"
  );
  assert.equal(parsed.artist, "شادمهر عقیلی");
  assert.equal(parsed.title, "تقدیر");

  const parsedEn = m.parseArtistAndTitle("Shape of You [Official Audio]", "Ed Sheeran - Topic");
  assert.equal(parsedEn.artist, "Ed Sheeran");
  assert.equal(parsedEn.title, "Shape of You");

  assert.equal(
    m.buildTrackCacheKey("Ed Sheeran", "Shape of You!"),
    m.buildTrackCacheKey("ed sheeran", "shape of you")
  );
});

await test("types: مسدودسازی آدرس‌های ناامن (SSRF protection)", async () => {
  assert.equal(m.isSafeHttpUrl("https://dl.music-fa.com/tag/song.mp3"), true);
  assert.equal(m.isSafeHttpUrl("http://127.0.0.1/secret.mp3"), false);
  assert.equal(m.isSafeHttpUrl("http://localhost:3000/test.mp3"), false);
  assert.equal(m.isSafeHttpUrl("http://169.254.169.254/latest/meta-data"), false);
  assert.equal(m.isSafeHttpUrl("http://10.0.0.5/file.mp3"), false);
  assert.equal(m.isSafeHttpUrl("http://192.168.1.1/file.mp3"), false);
  assert.equal(m.isSafeHttpUrl("https://user:pass@example.com/a.mp3"), false);
  assert.equal(m.isSafeHttpUrl("ftp://example.com/a.mp3"), false);
});

await test("cheerio persian parser: جستجو و استخراج لینک 320kbps بالاتر از 128 و دمو", async () => {
  const searchHtml = `
    <html><body>
      <article><h2><a href="/music/mohsen-chavoshi-kooh-remix/" title="دانلود ریمیکس محسن چاوشی کوه">ریمیکس کوه</a></h2></article>
      <article><h2><a href="/music/mohsen-chavoshi-kooh/" title="دانلود آهنگ محسن چاوشی کوه">دانلود آهنگ محسن چاوشی کوه</a></h2></article>
      <a href="/category/pop/">پاپ</a>
    </body></html>
  `;
  const candidates = m.parseMusicFaSearchHtml(searchHtml, "https://music-fa.com", "محسن چاوشی کوه");
  assert.deepEqual(candidates.map((c) => c.url), ["https://music-fa.com/music/mohsen-chavoshi-kooh/"], "ریمیکس وقتی خواسته نشده اصلاً نامزد نیست");

  const postHtml = `
    <html><head>
      <meta property="og:title" content="دانلود آهنگ محسن چاوشی - کوه با کیفیت 320" />
      <meta property="og:image" content="https://music-fa.com/uploads/kooh.jpg" />
    </head><body>
      <h1>محسن چاوشی - کوه</h1>
      <a href="https://dl.music-fa.com/Tagdl/1403/Mohsen%20Chavoshi%20-%20Kooh%20(128).mp3">دانلود آهنگ با کیفیت 128</a>
      <a href="https://dl.music-fa.com/Tagdl/1403/Mohsen%20Chavoshi%20-%20Kooh%20(320).mp3">دانلود آهنگ با کیفیت 320</a>
      <a href="https://dl.music-fa.com/Tagdl/1403/kooh-demo.mp3">پخش دمو</a>
      <a href="http://127.0.0.1/evil.mp3">لینک ناامن 320</a>
    </body></html>
  `;
  const sourced = m.parseMusicFaPostHtml(postHtml, "https://music-fa.com/music/mohsen-chavoshi-kooh/");
  assert.ok(sourced);
  assert.equal(sourced.source, "persian");
  assert.equal(sourced.qualityLabel, "320kbps");
  assert.equal(sourced.mp3Url, "https://dl.music-fa.com/Tagdl/1403/Mohsen%20Chavoshi%20-%20Kooh%20(320).mp3");
  assert.equal(sourced.coverUrl, "https://music-fa.com/uploads/kooh.jpg");
});

await test("youtube-sr wrapper: امتیازدهی دقیق، حذف لایو و میکس بالای ۱۵ دقیقه", async () => {
  m.setYoutubeSearchForTests(async () => [
    {
      id: "live1",
      title: "Daft Punk 24/7 Live Radio",
      url: "https://www.youtube.com/watch?v=live1",
      duration: 0,
      live: true,
      shorts: false,
      views: 999999,
      channel: { name: "Radio", verified: true },
    },
    {
      id: "mix1",
      title: "Daft Punk 1 Hour Mix",
      url: "https://www.youtube.com/watch?v=mix1",
      duration: 3600_000,
      live: false,
      shorts: false,
      views: 500000,
      channel: { name: "Mixes", verified: false },
    },
    {
      id: "best1",
      title: "Daft Punk - Instant Crush (Official Audio)",
      url: "https://www.youtube.com/watch?v=best1",
      duration: 337_000,
      live: false,
      shorts: false,
      views: 1000000,
      channel: { name: "Daft Punk", verified: true },
      music: [{ title: "Instant Crush", artist: "Daft Punk" }],
    },
  ]);

  const track = await m.searchYoutubeTrack("and we will never be alone again instant crush");
  assert.ok(track);
  assert.equal(track.youtubeId, "best1");
  assert.equal(track.artist, "Daft Punk");
  assert.equal(track.title, "Instant Crush");
  assert.equal(track.durationSec, 337);
  m.setYoutubeSearchForTests(null);
});

await test("Shazam YouTube search continues with fallback queries after youtube-sr browseId parser errors", async () => {
  const queries = [];
  m.setYoutubeSearchForTests(async (query) => {
    queries.push(query);
    if (queries.length === 1) throw new TypeError("Cannot read properties of undefined (reading 'browseId')");
    return [{
      id: "shazamHit001",
      title: "Babydoll (Official Audio)",
      url: "https://www.youtube.com/watch?v=shazamHit001",
      duration: 213000,
      channel: { name: "DANZO Topic", verified: true },
      music: [{ title: "Babydoll", artist: "DANZO. & Ell3ven" }],
    }];
  });
  const found = await m.searchYoutubeTrack("DANZO. & Ell3ven music Babydoll", {
    expectedTitle: "Babydoll",
    expectedArtist: "DANZO. & Ell3ven music",
    identifiedByShazam: true,
  });
  assert.ok(found, "a transient youtube-sr parsing error must not abort Shazam resolution");
  assert.equal(found.youtubeId, "shazamHit001");
  assert.ok(queries.length >= 2);
  assert.equal(queries[0], "danzo ell3ven Babydoll", "generic Shazam artist suffixes should not pollute the search query");
  m.setYoutubeSearchForTests(null);
});

await test("یوتیوب یک بار خطا داد: همان جستجو فقط یک بار دیگر انجام می‌شود", async () => {
  const babydoll = [{
    id: "babydoll001",
    title: "DANZO. & Ell3ven - Babydoll (Official Audio)",
    url: "https://www.youtube.com/watch?v=babydoll001",
    duration: 213000,
    live: false,
    shorts: false,
    views: 1000,
    channel: { name: "DANZO.", verified: true },
    music: [{ title: "Babydoll", artist: "DANZO. & Ell3ven" }],
  }];
  const queries = [];
  let trace;
  const track = await m.searchYoutubeTrack("DANZO. & Ell3ven Babydoll", { musicVideoObserver: (value) => { trace = value; } });
  assert.ok(track === null || track.youtubeId === "babydoll001");
  m.setYoutubeSearchForTests(async (query) => {
    queries.push(query);
    if (queries.length === 1) throw new TypeError("fetch failed");
    return babydoll;
  });
  const found = await m.searchYoutubeTrack("DANZO. & Ell3ven Babydoll", { musicVideoObserver: (value) => { trace = value; } });
  assert.equal(found?.youtubeId, "babydoll001");
  assert.deepEqual(queries, ["DANZO. & Ell3ven Babydoll", "DANZO. & Ell3ven Babydoll"], "همان جستجو، یک بار دیگر");
  assert.equal(trace.searchAttempts, 2);
  assert.equal(trace.searchError, undefined);
  m.setYoutubeSearchForTests(null);
});

await test("یوتیوب همیشه خطا می‌دهد: یک تلاش دیگر و نه بیشتر؛ لغو درخواست تلاش دیگری ندارد", async () => {
  let calls = 0;
  m.setYoutubeSearchForTests(async () => { calls++; throw new TypeError("fetch failed"); });
  const startedAt = Date.now();
  let trace;
  const track = await m.searchYoutubeTrack("Some Artist Some Song", { musicVideoObserver: (value) => { trace = value; } });
  assert.equal(track, null);
  assert.equal(calls, 2);
  assert.equal(trace.searchAttempts, 2);
  assert.equal(trace.failureReason, "network_error");
  assert.ok(Date.now() - startedAt < 1_000);

  const aborted = new AbortController();
  aborted.abort();
  calls = 0;
  assert.equal(await m.searchYoutubeTrack("Some Artist Some Song", { signal: aborted.signal }), null);
  assert.equal(calls, 1, "درخواست لغوشده دوباره جستجو نمی‌کند");

  // جستجویی که هیچ‌وقت جواب نمی‌دهد: تلاش اول بعد از ۹ ثانیه و تلاش دوم بعد از ۵ ثانیه رها می‌شود
  calls = 0;
  m.setYoutubeSearchForTests(() => { calls++; return new Promise(() => {}); });
  const hungAt = Date.now();
  assert.equal(await m.searchYoutubeTrack("Some Artist Some Song"), null);
  const hungMs = Date.now() - hungAt;
  assert.equal(calls, 2);
  assert.ok(hungMs >= 13_800 && hungMs < 8_000 + 5_000 + 1_500, `${hungMs}ms`);
  m.setYoutubeSearchForTests(null);
});

await test("لغو بین جستجوی خالی و جستجوی جایگزین: تلاش دوباره انجام نمی‌شود", async () => {
  const controller = new AbortController();
  const queries = [];
  m.setYoutubeSearchForTests(async (query) => {
    queries.push(query);
    controller.abort();
    return [];
  });
  try {
    assert.equal(await m.searchYoutubeTrack("hello adele (Lyrics)", { signal: controller.signal }), null);
    assert.equal(queries.length, 1, "بعد از لغو نباید عبارت جایگزین هم پرسیده شود");
  } finally {
    m.setYoutubeSearchForTests(null);
  }
});

await test("یوتیوب خطا می‌دهد: همان جستجو یک بار دیگر؛ جستجوی موفقِ خالی دوباره نمی‌شود و عبارتِ خودِ کاربر پرسیده می‌شود", async () => {
  const hello = [{
    id: "helloadele1",
    title: "Adele - Hello (Official Audio)",
    url: "https://www.youtube.com/watch?v=helloadele1",
    duration: 295000,
    live: false,
    shorts: false,
    views: 1000,
    channel: { name: "Adele", verified: true },
    music: [{ title: "Hello", artist: "Adele" }],
  }];
  const queries = [];
  m.setYoutubeSearchForTests(async (query) => {
    queries.push(query);
    throw new TypeError("socket hang up");
  });
  assert.equal(await m.searchYoutubeTrack("hello adele (Lyrics)"), null);
  assert.deepEqual(queries, ["hello adele (Lyrics)", "hello adele (Lyrics)"], "خطا: فقط همان جستجو، یک بار دیگر");

  // جستجوی موفق بدون نتیجه دوباره نمی‌شود؛ عبارتِ خودِ کاربر، بدون «(Lyrics)»، پرسیده می‌شود
  queries.length = 0;
  m.setYoutubeSearchForTests(async (query) => { queries.push(query); return []; });
  assert.equal(await m.searchYoutubeTrack("hello adele (Lyrics)"), null);
  assert.deepEqual(queries, ["hello adele (Lyrics)", "hello adele"]);
  // عبارتی که «song» به آن اضافه شده بود و نتیجه نداد: بدون آن پسوند یک بار دیگر
  queries.length = 0;
  m.setYoutubeSearchForTests(async (query) => { queries.push(query); return []; });
  assert.equal(await m.searchYoutubeTrack("hello adele\nhello from the other side"), null);
  assert.deepEqual(queries, ["hello adele hello from the other side song", "hello adele hello from the other side"]);
  // ویدیویی که با عبارتِ خودِ کاربر پیدا شد
  m.setYoutubeSearchForTests(async (query) => { queries.push(query); return query === "hello adele hello from the other side" ? hello : []; });
  assert.equal((await m.searchYoutubeTrack("hello adele\nhello from the other side"))?.youtubeId, "helloadele1");
  // اگر خودِ جستجوی پاک‌شده هم خطا داد، همان عبارت پاک‌شده یک بار دیگر تکرار می‌شود، نه جستجوی اولیه
  queries.length = 0;
  let plainAttempts = 0;
  m.setYoutubeSearchForTests(async (query) => {
    queries.push(query);
    if (query === "hello adele") {
      plainAttempts += 1;
      if (plainAttempts === 1) throw new TypeError("fallback failed");
      return hello;
    }
    return [];
  });
  assert.equal((await m.searchYoutubeTrack("hello adele (Lyrics)"))?.youtubeId, "helloadele1");
  assert.deepEqual(queries, ["hello adele (Lyrics)", "hello adele", "hello adele"]);
  // یوتیوب شزم: بعد از خطا، اول همان جستجو یک بار دیگر
  queries.length = 0;
  m.setYoutubeSearchForTests(async (query) => {
    queries.push(query);
    if (queries.length === 1) throw new TypeError("socket hang up");
    return [{
      id: "babydoll002",
      title: "DANZO. & Ell3ven - Babydoll (Official Audio)",
      url: "https://www.youtube.com/watch?v=babydoll002",
      duration: 213000,
      channel: { name: "DANZO.", verified: true },
      music: [{ title: "Babydoll", artist: "DANZO. & Ell3ven" }],
    }];
  });
  const fromShazam = await m.searchYoutubeTrack("DANZO. & Ell3ven Babydoll", { expectedTitle: "Babydoll", expectedArtist: "DANZO. & Ell3ven", identifiedByShazam: true });
  assert.equal(fromShazam?.youtubeId, "babydoll002");
  assert.deepEqual(queries, ["danzo ell3ven Babydoll", "danzo ell3ven Babydoll"], "پرس‌وجوهای بازیابی بعد از تلاش دوم‌اند");
  m.setYoutubeSearchForTests(null);
});

await test("Shazam title-only identity does not require a fabricated Unknown Artist match", async () => {
  m.setYoutubeSearchForTests(async () => [{
    id: "titleOnly1234",
    title: "Rare Song (Official Audio)",
    url: "https://www.youtube.com/watch?v=titleOnly1234",
    duration: 180000,
    channel: { name: "Verified Topic", verified: true },
    music: [{ title: "Rare Song" }],
  }]);
  const found = await m.searchYoutubeTrack("Rare Song", {
    expectedTitle: "Rare Song",
    expectedArtist: "Unknown Artist",
    identifiedByShazam: true,
  });
  assert.equal(found?.youtubeId, "titleOnly1234");
  m.setYoutubeSearchForTests(null);
});

await test("YouTube music-video preference ranks the official video above audio uploads", async () => {
  m.setYoutubeSearchForTests(async () => [
    {
      id: "audio1234567",
      title: "M83 - Midnight City (Official Audio)",
      url: "https://www.youtube.com/watch?v=audio1234567",
      duration: 240000,
      channel: { name: "M83 - Topic", verified: false },
      music: [{ title: "Midnight City", artist: "M83" }],
    },
    {
      id: "video1234567",
      title: "M83 - Midnight City (Official Music Video)",
      url: "https://www.youtube.com/watch?v=video1234567",
      duration: 240000,
      channel: { name: "M83", verified: true },
      music: [{ title: "Midnight City", artist: "M83" }],
    },
  ]);
  const video = await m.searchYoutubeTrack("M83 Midnight City official music video", {
    expectedTitle: "Midnight City",
    expectedArtist: "M83",
    expectedDurationSec: 240,
    preferMusicVideo: true,
  });
  assert.equal(video?.youtubeId, "video1234567");
  m.setYoutubeSearchForTests(async () => [{
    id: "audio1234567",
    title: "M83 - Midnight City (Official Audio)",
    url: "https://www.youtube.com/watch?v=audio1234567",
    duration: 240000,
    channel: { name: "M83 - Topic", verified: false },
    music: [{ title: "Midnight City", artist: "M83" }],
  }]);
  assert.equal(await m.searchYoutubeTrack("M83 Midnight City official music video", {
    expectedTitle: "Midnight City",
    expectedArtist: "M83",
    expectedDurationSec: 240,
    preferMusicVideo: true,
  }), null, "audio-only uploads must not be sent as music videos");
  m.setYoutubeSearchForTests(null);
});

await test("Music Video selection rejects shortened/variant uploads and prefers a complete cinematic cut", async () => {
  const candidate = (id, durationSec, title = "M83 - Midnight City (Official Music Video)", patch = {}) => ({
    id,
    title,
    url: `https://www.youtube.com/watch?v=${id}`,
    duration: durationSec * 1000,
    live: false,
    shorts: false,
    views: 1_000_000,
    channel: { name: "M83", verified: true },
    music: [{ title: "Midnight City", artist: "M83" }],
    ...patch,
  });
  const results = [
    // Spotify is 3:00. This 2:00 upload was the regression case.
    candidate("short000001", 120),
    candidate("radio000001", 120, "M83 - Midnight City (Radio Edit)"),
    candidate("teaser00001", 180, "M83 - Midnight City (Official Teaser)"),
    candidate("cover000001", 180, "M83 - Midnight City (Cover)"),
    candidate("shorts00001", 180, "M83 - Midnight City", { shorts: true }),
    candidate("wrong000001", 180, "Other Artist - Another Song (Official Video)", {
      channel: { name: "Other Artist", verified: true },
      music: [{ title: "Another Song", artist: "Other Artist" }],
    }),
    candidate("unknown0001", 0),
    // A slightly shorter encode is eligible, but the full 3:45 film cut wins.
    candidate("trimmed0001", 174),
    candidate("cinema00001", 225),
  ];
  let trace;
  m.setYoutubeSearchForTests(async (_query, options) => {
    assert.equal(options.limit, 10, "MV search should inspect enough candidates to skip short edits");
    return results;
  });
  const selected = await m.searchYoutubeTrack("M83 Midnight City official music video", {
    expectedTitle: "Midnight City",
    expectedArtist: "M83",
    expectedDurationSec: 180,
    preferMusicVideo: true,
    musicVideoObserver: (value) => { trace = value; },
  });
  assert.equal(selected?.youtubeId, "cinema00001");
  const rejected = Object.fromEntries(trace.candidates
    .filter((item) => item.disposition === "rejected")
    .map((item) => [item.youtubeId, item.rejectionReason]));
  assert.equal(trace.candidates.length, results.length);
  assert.deepEqual(rejected, {
    short000001: "duration_too_short",
    radio000001: "variant_short_edit",
    teaser00001: "variant_preview",
    cover000001: "variant_cover",
    shorts00001: "shorts_upload",
    wrong000001: "identity_mismatch",
    unknown0001: "missing_duration",
  });
  assert.equal(trace.candidates.find((item) => item.disposition === "selected")?.youtubeId, "cinema00001");
  assert.equal(trace.candidates.find((item) => item.youtubeId === "trimmed0001")?.rejectionReason, "lower_match_score");

  m.setYoutubeSearchForTests(async () => results.slice(0, 7));
  assert.equal(await m.searchYoutubeTrack("M83 Midnight City official music video", {
    expectedTitle: "Midnight City",
    expectedArtist: "M83",
    expectedDurationSec: 180,
    preferMusicVideo: true,
  }), null, "a short or wrong version must fail closed rather than become the fallback");
  m.setYoutubeSearchForTests(null);
});

await test("Music Video shared rules preserve requested variants and asymmetric duration bounds", async () => {
  assert.equal(m.musicVideoDurationRejection(120, 180), "duration_too_short");
  assert.equal(m.musicVideoDurationRejection(173, 180), null, "normal mastering/padding tolerance remains bounded");
  assert.equal(m.musicVideoDurationRejection(172, 180), "duration_too_short");
  assert.equal(m.musicVideoDurationRejection(280, 180), null, "a bounded cinematic intro/outro is allowed");
  assert.equal(m.musicVideoDurationRejection(289, 180), "duration_too_long");
  assert.equal(m.musicVideoDurationRejection(null, undefined), "missing_duration");
  assert.equal(m.isCompleteMusicVideoDuration(237, 240), true);
  assert.equal(m.isCompleteMusicVideoDuration(236, 240), false);
  assert.equal(m.validateMusicVideoCandidate({
    id: "midnightvid1",
    title: "M83 - Midnight City (Official Video)",
    channelName: "M83",
    durationSec: 240,
  }, { title: "Midnight City", artist: "M83", durationSec: 180 }), null);
  assert.equal(m.validateMusicVideoCandidate({
    id: "midnightlive1",
    title: "M83 - Midnight City (Live)",
    channelName: "M83",
    durationSec: 240,
  }, { title: "Midnight City", artist: "M83", durationSec: 180 }), "variant_live");
  assert.equal(m.musicVideoVariantRejection("M83 - Midnight City Live", "Midnight City"), "variant_live");
  assert.equal(m.musicVideoVariantRejection("M83 - Midnight City (Edit)", "Midnight City"), "variant_short_edit");
  assert.equal(m.musicVideoVariantRejection("M83 - Live Forever (Official Video)", "Live Forever"), null);
  assert.equal(m.validateMusicVideoCandidate({
    id: "liveforever1",
    title: "M83 - Live (Official Video)",
    channelName: "M83",
    durationSec: 240,
  }, { title: "Live", artist: "M83", durationSec: 240 }), null);
  assert.equal(m.validateMusicVideoCandidate({
    id: "midnightaco1",
    title: "M83 - Midnight City (Acoustic)",
    channelName: "M83",
    durationSec: 240,
  }, { title: "Midnight City (Acoustic)", artist: "M83", durationSec: 240 }), null,
  "an explicitly requested recording variant must not be mistaken for an unrequested edit");
});

await test("YouTube direct resolver selects a progressive MP4 with audio under 720p", async () => {
  m.setProviderFetchForTests(async (url, init) => {
    assert.equal(url, "https://www.youtube.com/youtubei/v1/player?prettyPrint=false");
    const request = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(request.videoId, "dQw4w9WgXcQ");
    return new Response(JSON.stringify({ streamingData: { formats: [
      { itag: 22, qualityLabel: "720p", mimeType: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', url: "https://r1.googlevideo.com/720.mp4", bitrate: 1000000 },
      { itag: 18, qualityLabel: "360p", mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', url: "https://r1.googlevideo.com/360.mp4", bitrate: 500000 },
    ] } }), { status: 200 });
  });
  assert.equal(await m.fetchYoutubeProgressiveVideoUrl("dQw4w9WgXcQ"), "https://r1.googlevideo.com/360.mp4");
  assert.equal(await m.fetchYoutubeProgressiveVideoUrl("invalid"), null);
  m.setProviderFetchForTests(null);
});

await test("SaveTube video resolver requests a downloadable video rendition", async () => {
  const encryptSaveTube = (obj) => {
    const iv = randomBytes(16);
    const key = Buffer.from("C5D58EF67A7584E4A29F6C35BBC4EB12", "hex");
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    return Buffer.concat([iv, cipher.update(JSON.stringify(obj), "utf8"), cipher.final()]).toString("base64");
  };
  m.setProviderFetchForTests(async (url, init) => {
    if (url === "https://media.savetube.vip/api/random-cdn") {
      return new Response(JSON.stringify({ cdn: "cdn51.savetube.su" }), { status: 200 });
    }
    if (url === "https://cdn51.savetube.su/v2/info") {
      return new Response(JSON.stringify({ data: encryptSaveTube({ key: "video_key" }) }), { status: 200 });
    }
    if (url === "https://cdn51.savetube.su/download") {
      const payload = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(payload.downloadType, "video");
      assert.equal(payload.quality, "480");
      return new Response(JSON.stringify({ data: { downloadUrl: "https://cdn51.savetube.su/download/song.mp4" } }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  assert.equal(
    await m.fetchSaveTubeVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "https://cdn51.savetube.su/download/song.mp4"
  );
  m.setProviderFetchForTests(null);
});

await test("cobalt client: فقط ویدیو — tunnel و error", async () => {
  assert.equal(m.fetchCobaltMp3, undefined, "کبالت دیگر منبع صوت نیست؛ فقط موزیک‌ویدیو");
  m.setCobaltFetchForTests(async () =>
    new Response(JSON.stringify({ status: "error", error: { code: "error.api.link.invalid" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
  assert.equal(await m.fetchCobaltVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), null);
  m.setCobaltFetchForTests(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    assert.equal(body.downloadMode, "auto");
    assert.equal(body.videoQuality, "480");
    return new Response(JSON.stringify({ status: "tunnel", url: "https://files.example/track.mp4" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  assert.equal(
    await m.fetchCobaltVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "https://files.example/track.mp4"
  );
  m.setCobaltFetchForTests(null);
});

await test("shazam + shazamio-core WASM: تولید امضای WAV واقعی بدون دستکاری cwd", async () => {
  const beforeCwdFiles = existsSync(join(root, "node_shazam_temp.pcm")) || existsSync(join(root, "node_shazam_temp.mp3"));
  assert.equal(beforeCwdFiles, false);

  // Check shazamio-core WASM directly via node-shazam path on a real 5s 16kHz mono WAV
  const numSamples = 16000 * 5;
  const wav = Buffer.alloc(44 + numSamples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + numSamples * 2, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(numSamples * 2, 40);

  // Path traversal in filenameHint must stay strictly inside tempDir
  let receivedPath = "";
  m.setShazamFactoryForTests(() => ({
    recognise: async (filePath) => {
      receivedPath = filePath;
      assert.ok(existsSync(filePath));
      assert.ok(!filePath.includes(".."), "مسیر نباید traversal داشته باشد: " + filePath);
      return {
        matches: [{ id: "1", offset: 0, timeskew: 0, frequencyskew: 0 }],
        track: {
          title: "Behet Ghol Midam",
          subtitle: "Mohsen Yeganeh",
          images: { coverarthq: "https://cdn.shazam.example/cover.jpg" },
          sections: [{ type: "VIDEO", youtubeurl: "https://www.youtube.com/watch?v=xyz987" }],
        },
      };
    },
  }));

  const hit = await m.identifyWithShazam(wav, { durationSec: 5, filenameHint: "../../../evil/test.wav" });
  assert.ok(hit);
  assert.equal(hit.artist, "Mohsen Yeganeh");
  assert.equal(hit.title, "Behet Ghol Midam");
  assert.equal(hit.youtubeUrl, "https://www.youtube.com/watch?v=xyz987");
  assert.equal(existsSync(receivedPath), false, "فایل موقت باید بعد از اتمام پاک شود");

  // Also test real node-shazam + shazamio-core WASM signature extraction end-to-end
  m.setShazamFactoryForTests(() => {
    const sh = new m.Shazam();
    sh.endpoint.sendRecognizeRequest = async (_url, body) => {
      const parsed = JSON.parse(body);
      assert.ok(parsed.signature?.uri?.length > 20);
      return {
        matches: [{ id: "wasm1", offset: 0, timeskew: 0, frequencyskew: 0 }],
        track: { title: "Numb", subtitle: "Linkin Park" },
      };
    };
    return sh;
  });
  const wasmHit = await m.identifyWithShazam(wav, { durationSec: 5, filenameHint: "wasm.wav" });
  assert.ok(wasmHit);
  assert.equal(wasmHit.artist, "Linkin Park");
  assert.equal(wasmHit.title, "Numb");
  m.setShazamFactoryForTests(null);
});

await test("cache & pipeline: کش دولایه Redis + Supabase، مسیر فارسی و fallback یوتیوب+Cobalt", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);

  // 1) Persian song via cheerio
  m.setYoutubeSearchForTests(async () => [
    {
      id: "fa123",
      title: "شادمهر عقیلی - تقدیر",
      url: "https://www.youtube.com/watch?v=fa123",
      duration: 260_000,
      live: false,
      shorts: false,
      views: 500_000,
      channel: { name: "Shadmehr", verified: true },
    },
  ]);
  m.setPersianFetchForTests(async (url) => {
    if (url.includes("?s=")) {
      return new Response(
        `<article><h2><a href="/taghdir/">دانلود آهنگ شادمهر عقیلی تقدیر</a></h2></article>`,
        { status: 200 }
      );
    }
    return new Response(
      `<h1>شادمهر عقیلی - تقدیر</h1><a href="https://dl.music-fa.com/taghdir-320.mp3">کیفیت 320</a>`,
      { status: 200 }
    );
  });

  const faRes = await m.resolveMusicFromText("شادمهر عقیلی تقدیر");
  assert.equal(faRes.kind, "sourced", JSON.stringify(faRes));
  assert.equal(faRes.mp3.source, "persian");
  assert.equal(faRes.mp3.mp3Url, "https://dl.music-fa.com/taghdir-320.mp3");

  // Save file_id (Stage 4) and clear Redis to test Supabase -> Redis warm-up
  await m.saveMusicCache(
    {
      cacheKey: faRes.track.cacheKey,
      title: faRes.track.title,
      artist: faRes.track.artist,
      source: faRes.mp3.source,
      youtubeId: faRes.track.youtubeId,
      youtubeUrl: faRes.track.youtubeUrl,
      mp3Url: faRes.mp3.mp3Url,
      telegramFileId: "tg_cached_fa_320",
      durationSec: 260,
    },
    "شادمهر عقیلی تقدیر",
    { identifiedBy: faRes.track.identifiedBy, confidence: faRes.track.confidence }
  );
  redis.store.clear();

  // Next lookup hits Supabase DB and warms Redis!
  const hitFromDb = await m.resolveMusicFromText("شادمهر عقیلی تقدیر");
  assert.equal(hitFromDb.kind, "cache-hit");
  assert.equal(hitFromDb.entry.telegramFileId, "tg_cached_fa_320");
  assert.ok(redis.store.size > 0, "باید بعد از DB hit ردیس هم گرم شود");

  // 2) A regular YouTube upload is no longer a Cobalt audio source.
  m.setPersianFetchForTests(async () => new Response("<html><body>نتیجه‌ای یافت نشد</body></html>", { status: 200 }));
  let cobaltCalledForVideoAudio = false;
  m.setCobaltFetchForTests(async () => {
    cobaltCalledForVideoAudio = true;
    return new Response(JSON.stringify({ status: "redirect", url: "https://cdn.cobalt.tools/persian-fallback.mp3" }), { status: 200 });
  });
  m.setYoutubeSearchForTests(async () => [
    {
      id: "fa_rare",
      title: "حبیب - شهلا",
      url: "https://www.youtube.com/watch?v=fa_rare",
      duration: 210_000,
      live: false,
      shorts: false,
      views: 1000,
      channel: { name: "Habib", verified: false },
    },
  ]);

  const fallbackRes = await m.resolveMusicFromText("حبیب شهلا");
  assert.equal(fallbackRes.kind, "not-found", "a generic YouTube video must not be converted to audio");
  assert.equal(cobaltCalledForVideoAudio, false);

  // 3) Invalidate removes from both DB and Redis
  await m.invalidateMusicCache(faRes.track.cacheKey, faRes.track.youtubeId, "شادمهر عقیلی تقدیر");
  assert.equal(db.rows.size, 0);

  m.setYoutubeSearchForTests(null);
  m.setPersianFetchForTests(null);
  m.setCobaltFetchForTests(null);
  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("persian redirect & finglish: رفع باگ ریدایرکت www و تشخیص خوانندگان ایرانی لاتین در شزم", async () => {
  // Links with www.music-fa.com when baseUrl was https://music-fa.com must NOT be dropped
  const redirectedSearchHtml = `
    <html><body>
      <article><h2><a href="https://www.music-fa.com/download-song/mohsen-yeganeh-behet-ghol-midam/">دانلود آهنگ محسن یگانه بهت قول میدم</a></h2></article>
    </body></html>
  `;
  const redirectedCandidates = m.parseMusicFaSearchHtml(
    redirectedSearchHtml,
    "https://music-fa.com",
    "محسن یگانه Behet Ghol Midam"
  );
  assert.equal(redirectedCandidates.length, 1);
  assert.equal(
    redirectedCandidates[0].url,
    "https://www.music-fa.com/download-song/mohsen-yeganeh-behet-ghol-midam/"
  );

  // Finglish / Shazam Latin artist recognition & Persian query builder
  assert.equal(m.resolvePersianArtistAlias("Mohsen Yeganeh"), "محسن یگانه");
  assert.equal(m.resolvePersianArtistAlias("Erfan Tahmasbi"), "عرفان طهماسبی");
  assert.equal(m.isLikelyPersianTrack("Mohsen Yeganeh", "Behet Ghol Midam"), true);
  assert.equal(m.isLikelyPersianTrack("Coldplay", "Yellow"), false);

  const builtQueries = m.buildPersianSearchQueries({
    artist: "Mohsen Yeganeh",
    title: "Behet Ghol Midam",
  });
  assert.ok(builtQueries.some((q) => q.includes("محسن یگانه")));
});

await test("zero-config: ساندکلاد تنها منبع خارجیِ غیر۳۲۰ است و هیچ کانورتوری صدا زده نمی‌شود", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);
  m.setCobaltFetchForTests(null); // Simulate zero-config Vercel where COBALT_API_URL is unset!

  // 1) Foreign song: SoundCloud only, no YouTube converter
  const requestedHosts = new Set();
  m.setYoutubeSearchForTests(async () => [
    {
      id: "dQw4w9WgXcQ",
      title: "Daft Punk - Instant Crush (Official Audio)",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      duration: 337_000,
      live: false,
      shorts: false,
      views: 10_000_000,
      channel: { name: "Daft Punk", verified: true },
      music: [{ title: "Instant Crush", artist: "Daft Punk" }],
    },
  ]);

  m.setProviderFetchForTests(async (url) => {
    requestedHosts.add(new URL(url).hostname);
    if (url === "https://m.soundcloud.com") {
      return new Response('<html><script>window.__sc={"clientId":"scClient1234567890abcdef"}</script></html>', {
        status: 200,
      });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
      return new Response(
        JSON.stringify({
          collection: [
            // 30-second SNIP preview must be ignored!
            {
              id: 1,
              title: "Daft Punk - Instant Crush",
              duration: 30_000,
              full_duration: 337_000,
              policy: "SNIP",
              streamable: true,
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/snip",
                    snipped: true,
                    format: { protocol: "progressive", mime_type: "audio/mpeg" },
                  },
                ],
              },
            },
            // Full progressive MP3 track
            {
              id: 2,
              title: "Daft Punk - Instant Crush",
              duration: 337_000,
              full_duration: 337_000,
              policy: "ALLOW",
              streamable: true,
              track_authorization: "tok_sc_1",
              user: { username: "Daft Punk" },
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/prog1",
                    quality: "hq",
                    format: { protocol: "progressive", mime_type: "audio/mpeg" },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://api-v2.soundcloud.com/media/prog1")) {
      return new Response(
        JSON.stringify({ url: "https://cf-media.sndcdn.com/instant-crush-full.128.mp3" }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const foreignRes = await m.resolveMusicFromText("Daft Punk Instant Crush", { bypassCache: true });
  assert.equal(foreignRes.kind, "sourced");
  assert.equal(foreignRes.mp3.source, "soundcloud");
  assert.equal(foreignRes.mp3.mp3Url, "https://cf-media.sndcdn.com/instant-crush-full.128.mp3");
  assert.equal(
    [...requestedHosts].some((host) => /savetube|cnvmp3|piped|oceansaver|cobalt|saavn/i.test(host)),
    false,
    `converters must never be contacted, got: ${[...requestedHosts].join(", ")}`
  );

  // 2) Persian rap/diaspora track missing on Persian WordPress sites -> resolves via SoundCloud!
  m.setPersianFetchForTests(async () => new Response("<html><body>یافت نشد</body></html>", { status: 200 }));
  m.setYoutubeSearchForTests(async () => [
    {
      id: "shayea_yt",
      title: "شایع - تلو",
      url: "https://www.youtube.com/watch?v=shayea_yt",
      duration: 215_000,
      live: false,
      shorts: false,
      views: 400_000,
      channel: { name: "Shayea", verified: true },
    },
  ]);
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://m.soundcloud.com") {
      return new Response('{"clientId":"scClient1234567890abcdef"}', { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
      return new Response(
        JSON.stringify({
          collection: [
            {
              id: 77,
              title: "شایع - تلو (Shayea - Telo)",
              duration: 215_000,
              full_duration: 215_000,
              policy: "ALLOW",
              streamable: true,
              user: { username: "Shayea" },
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/shayea_prog",
                    format: { protocol: "progressive", mime_type: "audio/mpeg" },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://api-v2.soundcloud.com/media/shayea_prog")) {
      return new Response(
        JSON.stringify({ url: "https://cf-media.sndcdn.com/shayea-telo.mp3" }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const shayeaRes = await m.resolveMusicFromText("شایع تلو", { bypassCache: true });
  assert.equal(shayeaRes.kind, "sourced");
  assert.equal(shayeaRes.mp3.source, "soundcloud");
  assert.equal(shayeaRes.mp3.mp3Url, "https://cf-media.sndcdn.com/shayea-telo.mp3");

  m.setYoutubeSearchForTests(null);
  m.setPersianFetchForTests(null);
  m.setProviderFetchForTests(null);
  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("types & links: cleanTrackQuery و تشخیص لینک‌های یوتیوب، اسپاتیفای و ساندکلاد", async () => {
  assert.equal(
    m.cleanTrackQuery("Bruno Mars - Topic", "Bruno Mars - 24K Magic (Official Music Video) [HD] ft. Someone Prod. by X"),
    "Bruno Mars 24K Magic"
  );
  assert.equal(
    m.cleanTrackQuery("Mohsen Yeganeh", "Behet Ghol Midam (Official Audio) [Lyrics] 4K"),
    "Mohsen Yeganeh Behet Ghol Midam"
  );
  assert.equal(
    m.cleanTrackQuery("WeekndVEVO", "The Weeknd - Blinding Lights (Visualizer)"),
    "The Weeknd Blinding Lights"
  );
  assert.equal(m.cleanTrackQuery("Artist", "Song (Live)"), "Artist Song Live");
  assert.equal(m.cleanTrackQuery("Artist", "Song [Acoustic]"), "Artist Song Acoustic");
  assert.equal(m.cleanTrackQuery("Artist", "Song (Official Audio)"), "Artist Song");

  // YouTube & YouTube Music
  const ytMusic = m.parseMusicLink("https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM");
  assert.deepEqual(ytMusic, {
    kind: "youtube",
    videoId: "dQw4w9WgXcQ",
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    originalUrl: "https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM",
  });
  const ytShort = m.parseMusicLink("https://youtu.be/fJ9rUzIMcZQ?t=12");
  assert.equal(ytShort?.kind, "youtube");
  assert.equal(ytShort?.videoId, "fJ9rUzIMcZQ");
  const ytShorts = m.parseMusicLink("https://www.youtube.com/shorts/abcDEF12345");
  assert.equal(ytShorts?.kind, "youtube");
  assert.equal(ytShorts?.videoId, "abcDEF12345");

  // Spotify (standard, intl, shortlink)
  const spStd = m.parseMusicLink("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=tracking123");
  assert.equal(spStd?.kind, "spotify");
  assert.equal(spStd?.trackId, "4cOdK2wGLETKBW3PvgPWqT");
  const spIntl = m.parseMusicLink("https://open.spotify.com/intl-fa/track/6rqhFgbbKwnb9MLmUQDhG6");
  assert.equal(spIntl?.kind, "spotify");
  assert.equal(spIntl?.trackId, "6rqhFgbbKwnb9MLmUQDhG6");
  const spShort = m.parseMusicLink("https://spotify.link/abcXYZ12");
  assert.equal(spShort?.kind, "spotify");
  assert.equal(spShort?.trackId, undefined);

  // SoundCloud (track URL & shortlink; sets → unsupported_playlist)
  const scTrack = m.parseMusicLink("https://m.soundcloud.com/daft-punk-official/instant-crush?utm_source=x");
  assert.equal(scTrack?.kind, "soundcloud");
  assert.equal(scTrack?.url, "https://soundcloud.com/daft-punk-official/instant-crush");
  const scShort = m.parseMusicLink("https://on.soundcloud.com/xyz999");
  assert.equal(scShort?.kind, "soundcloud");
  const scSets = m.parseMusicLink("https://soundcloud.com/user/sets/my-playlist");
  assert.equal(scSets?.kind, "unsupported_playlist");
  assert.equal(scSets?.provider, "soundcloud");
  assert.equal(m.parseMusicLink("https://soundcloud.com/discover"), null);
  assert.equal(m.parseMusicLink("https://example.com/music"), null);
});

await test("soundcloud widget client_id: با گیت مدت زمان", async () => {
  // SoundCloud lightweight widget client_id scraping when m.soundcloud.com is blocked
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://m.soundcloud.com") return new Response("blocked", { status: 403 });
    if (url.startsWith("https://w.soundcloud.com/player/")) {
      return new Response(
        `<script src="https://widget.sndcdn.com/widget-abc.js"></script>`,
        { status: 200 }
      );
    }
    if (url === "https://widget.sndcdn.com/widget-abc.js") {
      return new Response(`var cfg={client_id:"WidgetClientId1234567890abcd"};`, { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks") && url.includes("WidgetClientId1234567890abcd")) {
      return new Response(
        JSON.stringify({
          collection: [
            {
              id: 501,
              title: "Nightcall",
              duration: 258_000,
              full_duration: 258_000,
              policy: "ALLOW",
              streamable: true,
              user: { username: "Kavinsky" },
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/sc_widget_hls",
                    format: { protocol: "hls", mime_type: "audio/mpeg" },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://api-v2.soundcloud.com/media/sc_widget_hls")) {
      return new Response(JSON.stringify({ url: "https://cf-hls-media.sndcdn.com/nightcall.m3u8" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const scWidgetRes = await m.fetchSoundCloudMp3("Kavinsky", "Nightcall (Official Audio)", 258);
  assert.ok(scWidgetRes);
  assert.equal(scWidgetRes.source, "soundcloud");
  assert.equal(scWidgetRes.mp3Url, "https://cf-hls-media.sndcdn.com/nightcall.m3u8");
  assert.equal(scWidgetRes.preferStreamUpload, true);

  m.setProviderFetchForTests(async (url) => {
    if (url === "https://m.soundcloud.com") return new Response("blocked", { status: 403 });
    if (url.startsWith("https://w.soundcloud.com/player/")) {
      return new Response(`<script src="https://widget.sndcdn.com/widget-wrong.js"></script>`, { status: 200 });
    }
    if (url === "https://widget.sndcdn.com/widget-wrong.js") {
      return new Response(`var cfg={client_id:"WidgetWrongDuration123456"};`, { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
      return new Response(JSON.stringify({ collection: [{
        id: 502,
        title: "Nightcall",
        duration: 320_000,
        full_duration: 320_000,
        policy: "ALLOW",
        streamable: true,
        user: { username: "Kavinsky" },
        media: { transcodings: [{
          url: "https://api-v2.soundcloud.com/media/sc_wrong_duration",
          format: { protocol: "progressive", mime_type: "audio/mpeg" },
        }] },
      }] }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  assert.equal(
    await m.fetchSoundCloudMp3("Kavinsky", "Nightcall", 258),
    null,
    "SoundCloud same-title candidates with a duration mismatch must be rejected"
  );
  m.setProviderFetchForTests(null);
});

await test("OceanSaver فقط برای موزیک‌ویدیو", async () => {
  m.setOceanSaverPollDelayForTests(0);
  m.setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://p.oceansaver.in/ajax/download.php")) {
      assert.match(url, /format=480/);
      return new Response(JSON.stringify({ success: true, id: "os_video_job" }), { status: 200 });
    }
    if (url === "https://p.oceansaver.in/ajax/progress.php?id=os_video_job") {
      return new Response(JSON.stringify({ success: 1, download_url: "https://cdn.oceansaver.example/music-video.mp4" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  assert.equal(
    await m.fetchOceanSaverVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "https://cdn.oceansaver.example/music-video.mp4"
  );

  m.setProviderFetchForTests(null);
});

await test("link inputs pipeline: لینک‌های YouTube Music، Spotify و SoundCloud", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);
  m.setCobaltFetchForTests(null);

  // 1) YouTube Music URL -> فقط هویت؛ صدای یوتیوب هرگز استخراج نمی‌شود
  const ytHosts = new Set();
  m.setProviderFetchForTests(async (url) => {
    ytHosts.add(new URL(url).hostname);
    if (url.startsWith("https://www.youtube.com/oembed")) {
      return new Response(
        JSON.stringify({
          title: "Coldplay - Paradise (Official Video)",
          author_name: "Coldplay",
          thumbnail_url: "https://i.ytimg.com/vi/1G4isv_Fylg/hqdefault.jpg",
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const ytLinkRes = await m.resolveMusicFromText("https://music.youtube.com/watch?v=1G4isv_Fylg&feature=share");
  assert.equal(ytLinkRes.kind, "not-found");
  assert.equal(ytLinkRes.track.artist, "Coldplay");
  assert.equal(ytLinkRes.track.title, "Paradise");
  assert.equal([...ytHosts].some((host) => /piped|savetube|cnvmp3/i.test(host)), false);

  // 2) Spotify Track URL -> metadata; a regular YouTube video is not an audio source
  m.setYoutubeSearchForTests(async (q) => {
    assert.ok(q.includes("Blinding Lights"));
    return [
      {
        id: "4NRXx6U8ABQ",
        title: "The Weeknd - Blinding Lights",
        url: "https://www.youtube.com/watch?v=4NRXx6U8ABQ",
        duration: 200_000,
        live: false,
        shorts: false,
        views: 5_000_000,
        channel: { name: "The Weeknd", verified: true },
      },
    ];
  });
  let regularYoutubeConverterCalled = false;
  m.setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://open.spotify.com/oembed")) {
      return new Response(
        JSON.stringify({
          title: "Blinding Lights",
          thumbnail_url: "https://i.scdn.co/image/blinding",
        }),
        { status: 200 }
      );
    }
    if (url === "https://open.spotify.com/embed/track/0VjIjW4GlUZAMYd2vXMi3b") {
      return new Response(
        `<html><title>Blinding Lights - song and lyrics by The Weeknd | Spotify</title><script>{"duration":200040}</script></html>`,
        { status: 200 }
      );
    }
    if (url === "https://cnvmp3.com/check_database.php") {
      regularYoutubeConverterCalled = true;
      return new Response(
        JSON.stringify({ success: true, data: { download_link: "https://cnvmp3.com/dl/blinding.mp3" } }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const spotifyRes = await m.resolveMusicFromText("https://open.spotify.com/intl-de/track/0VjIjW4GlUZAMYd2vXMi3b?si=1234");
  assert.equal(spotifyRes.kind, "not-found");
  assert.equal(spotifyRes.track?.artist, "The Weeknd");
  assert.equal(spotifyRes.track?.title, "Blinding Lights");
  assert.equal(regularYoutubeConverterCalled, false);

  // 3) SoundCloud Direct Track URL -> api-v2/resolve -> progressive MP3
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://m.soundcloud.com") {
      return new Response('{"clientId":"scResolveClient1234567890"}', { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/resolve")) {
      return new Response(
        JSON.stringify({
          kind: "track",
          id: 901,
          title: "Starboy",
          duration: 230_000,
          full_duration: 230_000,
          policy: "ALLOW",
          streamable: true,
          permalink_url: "https://soundcloud.com/theweeknd/starboy",
          user: { username: "The Weeknd" },
          media: {
            transcodings: [
              {
                url: "https://api-v2.soundcloud.com/media/starboy_prog",
                format: { protocol: "progressive", mime_type: "audio/mpeg" },
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://api-v2.soundcloud.com/media/starboy_prog")) {
      return new Response(JSON.stringify({ url: "https://cf-media.sndcdn.com/starboy.mp3" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const scLinkRes = await m.resolveMusicFromText("https://soundcloud.com/theweeknd/starboy?ref=clipboard");
  assert.equal(scLinkRes.kind, "sourced");
  assert.equal(scLinkRes.track.artist, "The Weeknd");
  assert.equal(scLinkRes.track.title, "Starboy");
  assert.equal(scLinkRes.mp3.source, "soundcloud");
  assert.equal(scLinkRes.mp3.mp3Url, "https://cf-media.sndcdn.com/starboy.mp3");

  m.setYoutubeSearchForTests(null);
  m.setProviderFetchForTests(null);
  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("audio container signatures: پذیرش mp3, m4a (ftyp), mp4, ogg (OggS), webm و رد HTML", async () => {
  const m4aBytes = Uint8Array.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20]); // ftypM4A
  const oggBytes = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]); // OggS
  const webmBytes = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]); // EBML
  const mp3Bytes = Uint8Array.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]); // ID3
  const htmlBytes = Buffer.from("<!DOCTYPE html><html><body>Error</body></html>", "utf8");

  assert.equal(m.hasValidAudioSignature(m4aBytes), true);
  assert.equal(m.isBogusUpstreamPayload(m4aBytes, "application/octet-stream"), false);
  assert.equal(m.detectAudioContainerExt(m4aBytes, "application/octet-stream"), "m4a");
  assert.equal(m.detectAudioContainerExt(m4aBytes, "audio/mp4", "mp4"), "mp4");

  assert.equal(m.hasValidAudioSignature(oggBytes), true);
  assert.equal(m.isBogusUpstreamPayload(oggBytes, "audio/ogg"), false);
  assert.equal(m.detectAudioContainerExt(oggBytes, "application/octet-stream"), "ogg");

  assert.equal(m.hasValidAudioSignature(webmBytes), true);
  assert.equal(m.isBogusUpstreamPayload(webmBytes, "audio/webm"), false);
  assert.equal(m.detectAudioContainerExt(webmBytes, "application/octet-stream"), "webm");

  assert.equal(m.hasValidAudioSignature(mp3Bytes), true);
  assert.equal(m.detectAudioContainerExt(mp3Bytes, "audio/mpeg"), "mp3");

  assert.equal(m.hasValidAudioSignature(htmlBytes), false);
  assert.equal(m.isBogusUpstreamPayload(htmlBytes, "text/html"), true);
});

await test("persian m4a & wp rest: پشتیبانی از لینک‌های m4a و بازیابی از WP REST API", async () => {
  // 1) parseMusicFaPostHtml accepts .m4a and still prefers .mp3 at equal bitrate
  const m4aOnlyPost = `
    <html><body>
      <h1>عرفان طهماسبی - ستاره</h1>
      <a href="https://dl.music-fa.com/setareh.m4a">دانلود کیفیت عالی</a>
    </body></html>
  `;
  const m4aHit = m.parseMusicFaPostHtml(m4aOnlyPost, "https://music-fa.com/setareh/");
  assert.ok(m4aHit);
  assert.equal(m4aHit.fileExtension, "m4a");
  assert.equal(m4aHit.mp3Url, "https://dl.music-fa.com/setareh.m4a");

  // 2) searchSingleSiteWpRest resolves via /wp-json/wp/v2/posts when HTML search fails
  m.setPersianFetchForTests(async (url) => {
    if (url.includes("?s=")) {
      return new Response("<html><body>یافت نشد</body></html>", { status: 200 });
    }
    if (url.includes("/wp-json/wp/v2/posts")) {
      return new Response(
        JSON.stringify([
          {
            link: "https://music-fa.com/ali-yasini-mah/",
            title: { rendered: "دانلود آهنگ علی یاسینی ماه" },
            content: {
              rendered: `<p><a href="https://dl.music-fa.com/Ali-Yasini-Mah-320.mp3">کیفیت 320</a></p>`,
            },
          },
        ]),
        { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const wpHit = await m.searchSingleSiteWpRest("https://music-fa.com", "علی یاسینی ماه");
  assert.ok(wpHit);
  assert.equal(wpHit.source, "persian");
  assert.equal(wpHit.qualityLabel, "320kbps");
  assert.equal(wpHit.mp3Url, "https://dl.music-fa.com/Ali-Yasini-Mah-320.mp3");

  // And findPersianSongs automatically falls back to WP REST when ?s= HTML has no match
  const [endToEndWp] = await m.findPersianSongs(textTarget("علی یاسینی ماه"), ["علی یاسینی ماه"]);
  assert.ok(endToEndWp);
  assert.equal(endToEndWp.mp3Url, "https://dl.music-fa.com/Ali-Yasini-Mah-320.mp3");

  m.setPersianFetchForTests(null);
});

await test("soundcloud client_id redis & db alias cache: کش توزیع‌شده، پاک‌سازی 401 و کش کوئری بدون Redis", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);

  // 1) SoundCloud client_id saved to Redis (key: music:sc:client_id) and reused on cold start
  let scrapeCalls = 0;
  let force401Once = false;
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://m.soundcloud.com") {
      scrapeCalls++;
      const cid = scrapeCalls === 1 ? "RedisCachedClientId123456" : "RefreshedClientId78901234";
      return new Response(JSON.stringify({ clientId: cid }), { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
      if (force401Once && url.includes("RedisCachedClientId123456")) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response(
        JSON.stringify({
          collection: [
            {
              id: 300,
              title: "Midnight City",
              duration: 243_000,
              full_duration: 243_000,
              policy: "ALLOW",
              streamable: true,
              user: { username: "M83" },
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/m83_prog",
                    format: { protocol: "progressive", mime_type: "audio/mpeg" },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://api-v2.soundcloud.com/media/m83_prog")) {
      return new Response(JSON.stringify({ url: "https://cf-media.sndcdn.com/m83.mp3" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const firstSc = await m.fetchSoundCloudMp3("M83", "Midnight City", 243);
  assert.ok(firstSc);
  assert.equal(scrapeCalls, 1);
  assert.equal(redis.store.get("music:sc:client_id"), "RedisCachedClientId123456");

  // Simulate Vercel Cold Start: reset in-memory _scClientId via setProviderFetchForTests with same mock
  const prevMock = async (url) => {
    if (url === "https://m.soundcloud.com") {
      scrapeCalls++;
      return new Response(JSON.stringify({ clientId: "RefreshedClientId78901234" }), { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
      if (force401Once && url.includes("RedisCachedClientId123456")) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response(
        JSON.stringify({
          collection: [
            {
              id: 300,
              title: "Midnight City",
              duration: 243_000,
              full_duration: 243_000,
              policy: "ALLOW",
              streamable: true,
              user: { username: "M83" },
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/m83_prog",
                    format: { protocol: "progressive", mime_type: "audio/mpeg" },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://api-v2.soundcloud.com/media/m83_prog")) {
      return new Response(JSON.stringify({ url: "https://cf-media.sndcdn.com/m83.mp3" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  m.setProviderFetchForTests(prevMock);
  const coldStartSc = await m.fetchSoundCloudMp3("M83", "Midnight City", 243);
  assert.ok(coldStartSc);
  assert.equal(scrapeCalls, 1, "در Cold Start باید client_id از Redis خوانده شود و دوباره اسکرپ نکند");

  // 401 triggers Redis eviction + re-scrape of new client_id
  force401Once = true;
  m.setProviderFetchForTests(prevMock);
  const refreshedSc = await m.fetchSoundCloudMp3("M83", "Midnight City", 243);
  assert.ok(refreshedSc);
  assert.equal(scrapeCalls, 2);
  assert.equal(redis.store.get("music:sc:client_id"), "RefreshedClientId78901234");

  // 2) DB Query Alias Cache works even when Redis is completely disabled (null)
  await m.saveMusicCache(
    {
      cacheKey: "track:m83 - midnight city",
      title: "Midnight City",
      artist: "M83",
      source: "soundcloud",
      telegramFileId: "tg_m83_alias_test",
      durationSec: 243,
    },
    "M83 Midnight City",
    { identifiedBy: "spotify", confidence: "high" }
  );
  assert.ok(db.cacheRows.size >= 1, "کلید alias باید در جدول cache دیتابیس ذخیره شود");

  m.setRedisForTests(null); // Disable Redis completely!
  const dbAliasHit = await m.lookupMusicByQueryAlias("M83 Midnight City");
  assert.ok(dbAliasHit);
  assert.equal(dbAliasHit.telegramFileId, "tg_m83_alias_test");

  await m.invalidateMusicCache(
    "track:m83 - midnight city",
    null,
    "M83 Midnight City"
  );
  assert.equal(db.cacheRows.size, 0, "ابطال کش باید alias دیتابیس را هم حذف کند");

  // Verify middleware housekeeping SQL includes music_cache (>90 days) & music_q:% (>30 days)
  const mwSrc = await readFile(join(root, "lib/middleware.ts"), "utf8");
  assert.ok(mwSrc.includes("delete from music_cache") && mwSrc.includes("90 days") && mwSrc.includes("hit_count <= 1"));
  assert.ok(mwSrc.includes("music_q:%"));

  m.setProviderFetchForTests(null);
  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("shazam 3 windows + cover download + webm->m4a transcode", async () => {
  // 1) Shazam 3rd window (65% capped at 45s) triggers when dur >= 36 and windows 1 & 2 miss
  const ssOffsets = [];
  m.setShazamFfmpegForTests(async (args) => {
    const ssIdx = args.indexOf("-ss");
    if (ssIdx >= 0) ssOffsets.push(Number(args[ssIdx + 1]));
    const outPath = args[args.length - 1];
    await writeFile(outPath, Buffer.alloc(100));
  });
  m.setShazamFactoryForTests(() => ({
    recognise: async (filePath) => {
      if (filePath.endsWith("clip3.wav")) {
        return {
          matches: [{ id: "w3", offset: 0, timeskew: 0, frequencyskew: 0 }],
          track: { title: "Late Chorus", subtitle: "Test Band" },
        };
      }
      return null;
    },
  }));

  const hit3 = await m.identifyWithShazam(Buffer.from("dummy-audio"), { durationSec: 45, filenameHint: "clip.mp4" });
  assert.ok(hit3);
  assert.equal(hit3.title, "Late Chorus");
  assert.deepEqual(ssOffsets, [0, 15, 29], "سه پنجره باید در زمان‌های 0، 15 و 29 ثانیه استخراج شوند");

  m.setShazamFfmpegForTests(null);
  m.setShazamFactoryForTests(null);

  // 2) Cover buffer validation: JPEG up to 2MB accepted (پیام کاور)، بزرگ‌تر و HTML رد می‌شود
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const s = String(url);
    if (s.includes("good.jpg")) {
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    if (s.includes("mid.jpg")) {
      return new Response(Buffer.alloc(900 * 1024, 0xff), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    if (s.includes("huge.jpg")) {
      return new Response(Buffer.alloc(2100 * 1024, 0xff), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    return new Response("<html>err</html>", { status: 200, headers: { "content-type": "text/html" } });
  };
  try {
    const okCover = await m.fetchCoverBuffer("https://cdn.example/good.jpg");
    assert.equal(okCover?.length, 6);
    // سقف جدید 2MB برای پیام تصویر: کااور ۹۰۰ کیلوبایتی پذیرفته و ۲.۱ مگابایتی رد می‌شود
    assert.equal((await m.fetchCoverBuffer("https://cdn.example/mid.jpg"))?.length, 900 * 1024);
    assert.equal((await m.fetchCoverBuffer("https://cdn.example/huge.jpg"))?.length, undefined);
    assert.equal(await m.fetchCoverBuffer("https://cdn.example/bad.html"), undefined);
    assert.equal(await m.fetchCoverBuffer("http://127.0.0.1/ssrf.jpg"), undefined);
    // سقف سخت‌گیرانهٔ thumbnail تلگرام (<200KB) هنگام درخواست با maxBytes اعمال می‌شود
    assert.equal(await m.fetchCoverBuffer("https://cdn.example/mid.jpg", 195 * 1024), undefined);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3) transcodeWebmToM4a never raises the bitrate and falls back safely when ffmpeg missing
  let capturedArgs = null;
  m.setHandlerFfmpegForTests(async (args) => {
    capturedArgs = args;
    const outPath = args[args.length - 1];
    await writeFile(outPath, Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]));
  });
  const m4aOut = await m.transcodeWebmToM4a(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]));
  assert.ok(m4aOut);
  assert.ok(capturedArgs.includes("-vn") && capturedArgs.includes("aac"));
  assert.equal(capturedArgs[capturedArgs.indexOf("-b:a") + 1], "64k", "بیت‌ریتِ نامعلوم نباید به ۱۹۲ بالا برود");

  m.setHandlerFfmpegForTests(async () => {
    throw new Error("ffmpeg error");
  });
  const failedTranscode = await m.transcodeWebmToM4a(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]));
  assert.equal(failedTranscode, null);
  m.setHandlerFfmpegForTests(null);
});

await test("خروجی دو مرحله‌ای: کپشن بولد پیام کاور (Artist/Track/Release date)", async () => {
  const caption = m.buildMusicCaptionHtml({
    artist: "Younes Bayat",
    title: "Bia To Migam",
    releaseDate: "2019-04-11",
  });
  assert.equal(
    caption,
    "<b>Artist : Younes Bayat\nTrack : Bia To Migam\n\nRelease date: 2019-04-11</b>"
  );

  // نبود تاریخ انتشار → Unknown و فرار کاراکترهای HTML در نام‌ها
  const unknown = m.buildMusicCaptionHtml({ artist: "Unknown Artist", title: "A&B <x>" });
  assert.equal(
    unknown,
    "<b>Artist : Unknown Artist\nTrack : A&amp;B &lt;x&gt;\n\nRelease date: Unknown</b>"
  );

  // فقط سال مشخص باشد، همان سال درج می‌شود
  assert.equal(
    m.buildMusicCaptionHtml({ artist: "X", title: "Y", releaseDate: "1998" }),
    "<b>Artist : X\nTrack : Y\n\nRelease date: 1998</b>"
  );

  // normalizeReleaseDate: ISO، تاریخ شمسی/میلادی متنی، yyyy/mm/dd و سال خالی
  assert.equal(m.normalizeReleaseDate("2019-04-11T00:00:00Z"), "2019-04-11");
  assert.equal(m.normalizeReleaseDate("2019/4/11"), "2019-04-11");
  assert.equal(m.normalizeReleaseDate("Jun 15, 2011"), "2011-06-15");
  assert.equal(m.normalizeReleaseDate("15 June 2011"), "2011-06-15");
  assert.equal(m.normalizeReleaseDate("2011"), "2011");
  assert.equal(m.normalizeReleaseDate("نامعلوم"), undefined);
  assert.equal(m.formatReleaseDateLabel(undefined), "Unknown");
  assert.equal(m.formatReleaseDateLabel(" 2020-01-02 "), "2020-01-02");

  // نگاشت لینک کاور: نسخهٔ بزرگ برای پیام و 300x300 برای تامبنیل
  const art = "https://is1-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg";
  assert.equal(m.toLargeCoverUrl(art), "https://is1-ssl.mzstatic.com/image/thumb/Music/600x600bb.jpg");
  assert.equal(m.toSmallCoverUrl(art), "https://is1-ssl.mzstatic.com/image/thumb/Music/300x300bb.jpg");
  assert.equal(
    m.toSmallCoverUrl("https://cdn.deezer.com/cover/1/2/3/cover_xl-1000x1000.jpg"),
    "https://cdn.deezer.com/cover/1/2/3/cover_medium-1000x1000.jpg"
  );
});

await test("ID3v2.3: حذف تگ تبلیغاتی و نوشتن TIT2/TPE1/APIC در ابتدای MP3", async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x01, 0x02, 0xff, 0xd9]);

  // 1) ساخت تگ استاندارد با JPEG کاور
  const tag = m.buildId3v2Tag({ title: "Shape of You", artist: "Ed Sheeran", coverJpeg: jpeg });
  assert.ok(tag);
  assert.equal(tag.subarray(0, 3).toString("ascii"), "ID3");
  assert.equal(tag[3], 0x03, "نسخهٔ تگ باید ID3v2.3 باشد");
  assert.equal(tag.subarray(10, 14).toString("ascii"), "TIT2");
  assert.ok(tag.includes(Buffer.from("Shape of You", "utf16le")));
  assert.ok(tag.includes(Buffer.from("Ed Sheeran", "utf16le")));
  const apicIdx = tag.indexOf("APIC", "ascii");
  assert.ok(apicIdx > 0);
  assert.ok(tag.subarray(apicIdx).includes(Buffer.from("image/jpeg", "latin1")));
  assert.ok(tag.subarray(apicIdx + 10).includes(jpeg), "تصویر کاور باید در فریم APIC باشد");

  // 2) اندازهٔ synchsafe هدر باید با طول بدنه بخواند
  const bodySize = ((tag[6] & 0x7f) << 21) | ((tag[7] & 0x7f) << 14) | ((tag[8] & 0x7f) << 7) | (tag[9] & 0x7f);
  assert.equal(bodySize, tag.length - 10);

  // 3) متن فارسی با UTF-16 (BOM) و بدون تگ برای عنوان خالی
  const faTag = m.buildId3v2Tag({ title: "تقدیر", artist: "شادمهر عقیلی" });
  assert.ok(faTag.includes(Buffer.from([0x01, 0xff, 0xfe])));
  assert.ok(faTag.includes(Buffer.from("تقدیر", "utf16le")));
  assert.ok(m.buildId3v2Tag({ title: "Unknown Track", artist: "Unknown Artist" }), "fallback metadata should always produce required ID3 fields");

  const audioBytes = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x11, 0x22]);
  const outputBytes = m.applyId3v2ToMp3Buffer(audioBytes, {
    title: "Billie Eilish - ocean eyes", artist: "Billie Eilish", releaseDate: "2015-11-18",
  }, jpeg);
  const outputTags = m.inspectId3v23Output(outputBytes);
  assert.equal(outputTags.title, "ocean eyes", "TIT2 must contain track title only");
  assert.equal(outputTags.artist, "Billie Eilish");
  assert.equal(outputTags.album, "ocean eyes");
  assert.equal(outputTags.albumArtist, "Billie Eilish");
  assert.equal(outputTags.year, "2015");
  assert.equal(outputTags.trackNumber, "1");
  assert.equal(outputTags.hasCover, true);
  assert.equal(outputTags.coverBytes, jpeg.length);

  // 4) تگ تبلیغاتی قبلی باید رد شود و تگ تازه جایش بنشیند
  const adTag = m.buildId3v2Tag({ title: "DOWNLOAD FROM MUSIC-FA", artist: "MUSIC-FA" });
  const mp3Body = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x01, 0x02, 0x03, 0x04]);
  const dirty = Buffer.concat([adTag, mp3Body]);
  assert.equal(m.detectId3v2TagSize(dirty), adTag.length - 10);
  assert.equal(m.stripId3v2Tag(dirty).equals(mp3Body), true);

  const clean = Buffer.concat([m.buildId3v2Tag({ title: "Kooh", artist: "Mohsen Chavoshi", coverJpeg: jpeg }), mp3Body]);
  assert.equal(clean.subarray(m.detectId3v2TagSize(clean) + 10).equals(mp3Body), true);
  assert.ok(!clean.includes(Buffer.from("MUSIC-FA", "latin1")), "تگ تبلیغاتی نباید باقی بماند");

  // 5) فایل بدون تگ: detect صفر و strip بدون تغییر
  const bare = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), mp3Body]);
  assert.equal(m.detectId3v2TagSize(bare), 0);
  assert.equal(m.stripId3v2Tag(bare).equals(bare), true);

  // 6) تگ خراب/نامعتبر (نسخهٔ ناشناخته یا اندازهٔ فراتر از حد): صدا نباید بلعیده شود
  const malformed = Buffer.concat([Buffer.from("ID3-part1-", "latin1"), mp3Body]);
  assert.equal(m.detectId3v2TagSize(malformed), 0);
  assert.equal(m.stripId3v2Tag(malformed).equals(malformed), true);
  const oversized = Buffer.concat([
    Buffer.from("ID3"),
    Buffer.from([0x04, 0x00, 0x00]),
    Buffer.from([0x7f, 0x7f, 0x7f, 0x7f]), // ~256MB
    mp3Body,
  ]);
  assert.equal(m.detectId3v2TagSize(oversized), 0);
});

await test("استریم MP3: حفظ فریم‌های معتبر و تکمیل هویت ناقص بدون تغییر بایت‌های صوت", async () => {
  const cover = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x11, 0x22, 0xff, 0xd9]);
  const adTag = m.buildId3v2Tag({ title: "MUSIC-FA.TLD", artist: "MUSIC-FA" });
  const albumText = Buffer.from("Album Name", "latin1");
  const albumPayload = Buffer.concat([Buffer.from([0]), albumText]);
  const albumFrame = Buffer.alloc(10 + albumPayload.length);
  albumFrame.write("TALB", 0, "ascii"); albumFrame.writeUInt32BE(albumPayload.length, 4); albumPayload.copy(albumFrame, 10);
  const sourceTag = Buffer.concat([adTag.subarray(0, 10), adTag.subarray(10), albumFrame]);
  sourceTag.writeUInt32BE(sourceTag.length - 10, 6);
  sourceTag[6] = ((sourceTag.length - 10) >>> 21) & 0x7f;
  sourceTag[7] = ((sourceTag.length - 10) >>> 14) & 0x7f;
  sourceTag[8] = ((sourceTag.length - 10) >>> 7) & 0x7f;
  sourceTag[9] = (sourceTag.length - 10) & 0x7f;
  const frame1 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0xaa, 0xbb, 0xcc, 0xdd]);
  const frame2 = Buffer.from([0xff, 0xfb, 0x90, 0x01, 0x11, 0x22, 0x33, 0x44]);
  const dirty = Buffer.concat([sourceTag, frame1, frame2]);

  async function* source() {
    // قطعات ریز: هدر ID3 روی چند بخش پخش شده تا مسیر «هنوز هدر کامل نشده» هم پوشش داده شود
    for (let i = 0; i < dirty.length; i += 7) yield dirty.subarray(i, Math.min(i + 7, dirty.length));
  }

  const out = [];
  for await (const chunk of m.createId3RewrittenMp3Stream(source(), { title: "Viva La Vida", artist: "Coldplay" }, cover)) {
    out.push(chunk);
  }
  const result = Buffer.concat(out);

  assert.equal(result.subarray(0, 3).toString("ascii"), "ID3");
  const mergedTagSize = 10 + m.detectId3v2TagSize(result);
  assert.equal(result[3], 0x03, "output must always use ID3v2.3");
  assert.ok(result.subarray(0, mergedTagSize).includes(Buffer.from("TALB", "ascii")), "Album frame must be present");
  assert.ok(result.subarray(0, mergedTagSize).includes(Buffer.from("Viva La Vida", "utf16le")), "title/album use track title only");
  assert.ok(result.subarray(0, mergedTagSize).includes(Buffer.from("Coldplay", "utf16le")));
  assert.ok(result.subarray(0, mergedTagSize).includes(cover), "provided artwork should be added");
  assert.equal(result.subarray(mergedTagSize).equals(Buffer.concat([frame1, frame2])), true, "MPEG audio bytes must remain byte-identical");
  assert.ok(!result.subarray(0, mergedTagSize).includes(Buffer.from("MUSIC-FA", "latin1")), "obvious provider ad tags should be replaced");

  // Source identity is untrusted: output always replaces it with verified ID3v2.3 metadata.
  const complete = m.buildId3v2Tag({ title: "Existing Title", artist: "Existing Artist", coverJpeg: cover });
  const completeFile = Buffer.concat([complete, frame1]);
  const rewritten = m.applyId3v2ToMp3Buffer(completeFile, { title: "New title", artist: "New artist" }, cover);
  assert.equal(rewritten[3], 0x03);
  assert.ok(rewritten.includes(Buffer.from("New title", "utf16le")));
  assert.ok(!rewritten.includes(Buffer.from("Existing Title", "utf16le")));

  // ID3v2.4 inputs are rewritten to v2.3 for Android compatibility.
  const v24 = Buffer.from(m.buildId3v2Tag({ title: "V2.4 Title", artist: "V2.4 Artist" }));
  v24[3] = 4;
  let frameOffset = 10;
  while (frameOffset + 10 <= v24.length) {
    const frameSize = v24.readUInt32BE(frameOffset + 4);
    v24[frameOffset + 4] = (frameSize >>> 21) & 0x7f;
    v24[frameOffset + 5] = (frameSize >>> 14) & 0x7f;
    v24[frameOffset + 6] = (frameSize >>> 7) & 0x7f;
    v24[frameOffset + 7] = frameSize & 0x7f;
    frameOffset += 10 + frameSize;
  }
  const v24Size = v24.length - 10;
  v24[6] = (v24Size >>> 21) & 0x7f; v24[7] = (v24Size >>> 14) & 0x7f;
  v24[8] = (v24Size >>> 7) & 0x7f; v24[9] = v24Size & 0x7f;
  const v24File = m.applyId3v2ToMp3Buffer(Buffer.concat([v24, frame1]), { title: "New title", artist: "New artist" }, cover);
  assert.equal(v24File[3], 3, "ID3 version should be normalized to v2.3");
  assert.ok(v24File.includes(Buffer.from("New title", "utf16le")) && v24File.includes(Buffer.from("New artist", "utf16le")));
  assert.ok(v24File.includes(Buffer.from("APIC", "ascii")) && v24File.includes(cover));
  const largeCover = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(300, 1), Buffer.from([0xff, 0xd9])]);
  const largeV24 = m.applyId3v2ToMp3Buffer(Buffer.concat([v24, frame1]), { title: "Title", artist: "Artist" }, largeCover);
  const apic = largeV24.indexOf(Buffer.from("APIC"));
  const apicSize = largeV24.readUInt32BE(apic + 4);
  assert.equal(apicSize, largeCover.length + 17, "APIC must include UTF-16 description encoding and JPEG front-cover fields");
  assert.ok(v24File.subarray(10 + m.detectId3v2TagSize(v24File)).equals(frame1), "v2.4 tagging must not alter MPEG frames");
});

await test("M4A: embedded Unicode title and artist survive remux without transcoding", async () => {
  const require = createRequire(import.meta.url);
  const ffmpeg = require("@ffmpeg-installer/ffmpeg").path;
  const ffprobe = require("ffprobe-static").path;
  assert.ok(existsSync(ffmpeg) && existsSync(ffprobe), "real FFmpeg and FFprobe are required for this test");
  const input = join(dir, "metadata-input.m4a");
  const output = join(dir, "metadata-output.m4a");
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", input]);
  const tagged = await m.tagNonMp3Audio(await readFile(input), "m4a", { title: "آهنگ نمونه", artist: "خواننده" });
  await writeFile(output, tagged);
  const probe = path => JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", "format_tags=title,artist:stream=codec_name,duration", "-of", "json", path], { encoding: "utf8" }));
  const before = probe(input), after = probe(output);
  assert.equal(after.format.tags.title, "آهنگ نمونه");
  assert.equal(after.format.tags.artist, "خواننده");
  assert.equal(after.streams[0].codec_name, before.streams[0].codec_name);
  assert.equal(after.streams[0].duration, before.streams[0].duration);
});

await test("M4A: preserve source fields and artwork, fill missing values and copy AAC packets", async () => {
  const require = createRequire(import.meta.url);
  const ffmpeg = require("@ffmpeg-installer/ffmpeg").path;
  const ffprobe = require("ffprobe-static").path;
  assert.ok(existsSync(ffmpeg) && existsSync(ffprobe), "real FFmpeg and FFprobe are required for this test");
  const input = join(dir, "m4a-preserve-input.m4a");
  const output = join(dir, "m4a-preserve-output.m4a");
  const coverPath = join(dir, "metadata-cover.jpg");
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=32x32", "-frames:v", "1", coverPath]);
  const cover = await readFile(coverPath);
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "aac", "-metadata", "album=Original album", "-metadata", "genre=Jazz", input]);
  const probe = (path, entries) => JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", entries, "-of", "json", path], { encoding: "utf8" }));
  const before = probe(input, "format_tags:stream=codec_name,sample_rate,channels,duration");
  assert.equal(before.format.tags.title, undefined);
  assert.equal(before.format.tags.artist, undefined);
  const hashes = path => JSON.parse(execFileSync(ffprobe, ["-v", "error", "-select_streams", "a:0", "-show_packets", "-show_data_hash", "sha256", "-show_entries", "packet=data_hash", "-of", "json", path], { encoding: "utf8" })).packets.map(p => p.data_hash);
  const tagged = await m.tagNonMp3Audio(await readFile(input), "m4a", { title: "عنوان", artist: "خواننده", releaseDate: "2020-02-01" }, cover);
  await writeFile(output, tagged);
  const after = probe(output, "format_tags:stream=codec_name,sample_rate,channels,duration:stream_disposition=attached_pic");
  assert.equal(after.format.tags.title, "عنوان");
  assert.equal(after.format.tags.artist, "خواننده");
  assert.equal(after.format.tags.date, "2020");
  assert.equal(after.format.tags.album, "عنوان", "album defaults to title when source album is not trusted");
  assert.equal(after.format.tags.album_artist, "خواننده");
  assert.equal(after.format.tags.track, "1");
  assert.equal(after.streams[0].codec_name, "aac");
  assert.equal(after.streams[0].sample_rate, before.streams[0].sample_rate);
  assert.equal(after.streams[0].channels, before.streams[0].channels);
  assert.equal(after.streams[0].duration, before.streams[0].duration);
  assert.ok(after.streams.some(stream => stream.disposition?.attached_pic === 1));
  const extractArtwork = path => execFileSync(ffmpeg, ["-v", "error", "-i", path, "-map", "0:v:0", "-c", "copy", "-f", "image2pipe", "pipe:1"]);
  const firstArtwork = extractArtwork(output);
  assert.deepEqual(firstArtwork, cover, "the embedded artwork bytes must match the actual input image");
  assert.deepEqual(hashes(output), hashes(input));
  const replacementPath = join(dir, "different-cover.jpg");
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=32x32", "-frames:v", "1", replacementPath]);
  const replacementCover = await readFile(replacementPath);
  assert.notDeepEqual(replacementCover, cover);
  const retagged = await m.tagNonMp3Audio(tagged, "m4a", { title: "Different", artist: "Different", releaseDate: "2022" }, replacementCover);
  await writeFile(output, retagged);
  const again = probe(output, "format_tags:stream=codec_name:stream_disposition=attached_pic");
  assert.equal(again.format.tags.title, "Different");
  assert.equal(again.format.tags.artist, "Different");
  assert.equal(again.format.tags.album, "Different");
  assert.equal(again.format.tags.album_artist, "Different");
  assert.equal(again.format.tags.date, "2022");
  assert.equal(again.streams.filter(stream => stream.disposition?.attached_pic === 1).length, 1);
  assert.deepEqual(extractArtwork(output), replacementCover, "the selected cover must be embedded in the actual output");
  assert.deepEqual(hashes(output), hashes(input));
  const noInfo = await m.tagNonMp3Audio(await readFile(input), "m4a", { title: "Unknown Track", artist: "Unknown Artist" });
  await writeFile(output, noInfo);
  const unknown = probe(output, "format_tags:stream=codec_name:stream_disposition=attached_pic");
  assert.equal(unknown.format.tags.title, "Unknown Track");
  assert.equal(unknown.format.tags.artist, "Unknown Artist");
  assert.equal(unknown.format.tags.album, "Unknown Track");
  assert.equal(unknown.format.tags.track, "1");
  assert.equal(unknown.format.tags.date, undefined);
  assert.ok(!unknown.streams.some(stream => stream.disposition?.attached_pic === 1));
});

await test("sendAudio passes Telegram title, performer, duration and thumbnail independently", async () => {
  let captured;
  const ctx = { replyWithAudio: async (audio, options) => { captured = { audio, options }; return {}; } };
  const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  await m.sendMusicAudioMessage(ctx, "file-id", { title: "عنوان", artist: "خواننده", durationSec: 157 }, thumb, 123);
  assert.equal(captured.audio, "file-id");
  assert.equal(captured.options.title, "عنوان");
  assert.equal(captured.options.performer, "خواننده");
  assert.equal(captured.options.duration, 157);
  assert.ok(captured.options.thumbnail);
  assert.equal(captured.options.reply_parameters.message_id, 123);
  await m.sendMusicAudioMessage(ctx, "file-id", { title: "Track", artist: "Unknown Artist" });
  assert.equal(captured.options.performer, undefined);
  assert.equal(captured.options.thumbnail, undefined);
});

await test("MP3, OGG and FLAC container regression with real audio", async () => {
  const require = createRequire(import.meta.url);
  const ffmpeg = require("ffmpeg-static");
  const ffprobe = require("@ffprobe-installer/ffprobe").path;
  if (!ffmpeg || !existsSync(ffmpeg) || !existsSync(ffprobe)) return;
  const probe = path => JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", "format_tags:stream=codec_name:stream_tags", "-of", "json", path], { encoding: "utf8" }));
  for (const [ext, codec] of [["mp3", "libmp3lame"], ["ogg", "libvorbis"], ["flac", "flac"]]) {
    const input = join(dir, `regression.${ext}`), output = join(dir, `regression-out.${ext}`);
    execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", codec, input]);
    const buf = await readFile(input);
    if (ext === "flac") {
      // FLAC is not supported by the existing ingestion path; do not relabel it as supported here.
      assert.equal(m.hasValidAudioSignature(buf), false);
      assert.equal(probe(input).streams[0].codec_name, "flac");
      continue;
    }
    const result = ext === "mp3"
      ? m.applyId3v2ToMp3Buffer(buf, { title: "Test Song", artist: "Test Artist" })
      : await m.tagNonMp3Audio(buf, "ogg", { title: "Test Song", artist: "Test Artist" });
    await writeFile(output, result);
    const before = probe(input), after = probe(output);
    assert.equal(after.streams[0].codec_name, before.streams[0].codec_name);
    if (ext === "mp3") {
      assert.equal(after.format.tags.title, "Test Song");
      assert.equal(after.format.tags.artist, "Test Artist");
    } else {
      assert.equal(after.streams[0].tags.title, "Test Song");
      assert.equal(after.streams[0].tags.artist, "Test Artist");
    }
  }
});

await test("thumbnail تلگرام: JPEG حداکثر 320x320 و کمتر از 200KB (ffmpeg + fallback)", async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x01, 0x02, 0xff, 0xd9]);
  const origFetch = globalThis.fetch;

  // 1) با ffmpeg: مقیاس 300 و فرمت image2 اعمال می‌شود
  let ffmpegArgs = null;
  globalThis.fetch = async () => new Response("nope", { status: 404 });
  m.setHandlerFfmpegForTests(async (args) => {
    ffmpegArgs = args;
    await writeFile(args[args.length - 1], Buffer.concat([jpeg, Buffer.alloc(1200, 0x7f)]));
  });
  const thumb = await m.prepareAudioThumbnail(jpeg, null);
  assert.ok(thumb && thumb.length < 195 * 1024);
  assert.ok(ffmpegArgs.includes("-frames:v"));
  assert.ok(String(ffmpegArgs).includes("scale=300:300:force_original_aspect_ratio=decrease"));
  assert.ok(ffmpegArgs.includes("image2"));
  m.setHandlerFfmpegForTests(null);

  // 2) نسخهٔ کوچکِ آمادهٔ کاور (300x300bb) بدون نیاز به ffmpeg پذیرفته می‌شود
  globalThis.fetch = async (url) => {
    if (String(url).includes("300x300bb")) {
      return new Response(Buffer.concat([jpeg, Buffer.alloc(40 * 1024, 0x7f)]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    return new Response("nope", { status: 404 });
  };
  const smallThumb = await m.prepareAudioThumbnail(null, "https://mzstatic.example/300x300bb.jpg");
  assert.ok(smallThumb && smallThumb.length > jpeg.length);

  // 3) PNG و فایل بیش‌ازحد بزرگ رد می‌شوند (تلگرام فقط JPEG کوچک را می‌پذیرد)
  globalThis.fetch = async () =>
    new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  assert.equal(await m.prepareAudioThumbnail(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]), null), undefined);

  globalThis.fetch = origFetch;

  // 4) بدون ffmpeg: فقط JPEG کوچک‌تر از سقف مجاز است
  assert.equal((await m.prepareAudioThumbnail(jpeg, null))?.length, jpeg.length);
});

await test("enrichTrackMetadata: iTunes (تاریخ دقیق + کاور 600/300) و Deezer (cover_xl + /track/id)", async () => {
  const origFetch = globalThis.fetch;
  globalThis.__allowEnrichFetch = true;
  m.setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://itunes.apple.com/search")) {
      assert.ok(url.includes("term=Ed%20Sheeran%20Shape%20of%20You"));
      assert.ok(url.includes("entity=song"));
      return new Response(
        JSON.stringify({
          resultCount: 2,
          results: [
            { artistName: "Someone Else", trackName: "Other Song", releaseDate: "2001-01-01T00:00:00Z", artworkUrl100: "https://mzstatic.example/100x100bb.jpg" },
            {
              artistName: "Ed Sheeran",
              trackName: "Shape of You",
              releaseDate: "2017-01-06T00:00:00Z",
              artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg",
              trackTimeMillis: 234_000,
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("nope", { status: 404 });
  });

  const meta = await m.enrichTrackMetadata({ artist: "Ed Sheeran", title: "Shape of You", durationSec: 234 });
  assert.ok(meta);
  assert.equal(meta.releaseDate, "2017-01-06");
  assert.equal(meta.artist, "Ed Sheeran");
  assert.equal(meta.title, "Shape of You");
  assert.equal(meta.coverUrl, "https://is1-ssl.mzstatic.com/image/thumb/Music/600x600bb.jpg");
  assert.equal(meta.coverThumbUrl, "https://is1-ssl.mzstatic.com/image/thumb/Music/300x300bb.jpg");
  assert.equal(meta.matched, true);

  // Deezer fallback: جستجو تاریخ ندارد → از /track/{id} گرفته می‌شود و cover_xl برای پیام استفاده می‌شود
  m.setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://api.deezer.com/search")) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 9911,
              title: "Bia To Migam",
              artist: { name: "Younes Bayat" },
              album: {
                cover_xl: "https://cdn.deezer.com/cover_xl-1000x1000.jpg",
                cover_medium: "https://cdn.deezer.com/cover_medium-250x250.jpg",
              },
              duration: 231,
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url === "https://api.deezer.com/track/9911") {
      return new Response(JSON.stringify({ id: 9911, release_date: "2019-04-11" }), { status: 200 });
    }
    return new Response("nope", { status: 404 });
  });

  const faMeta = await m.enrichTrackMetadata({ artist: "Younes Bayat", title: "Bia To Migam" });
  assert.ok(faMeta);
  assert.equal(faMeta.releaseDate, "2019-04-11");
  assert.equal(faMeta.coverUrl, "https://cdn.deezer.com/cover_xl-1000x1000.jpg");
  assert.equal(faMeta.coverThumbUrl, "https://cdn.deezer.com/cover_medium-250x250.jpg");

  // آهنگی که در هیچ منبعی نیست → null (تاریخ جعلی به کاربر نشان داده نمی‌شود)
  m.setProviderFetchForTests(async () => new Response(JSON.stringify({ results: [], data: [] }), { status: 200 }));
  assert.equal(await m.enrichTrackMetadata({ artist: "Nobody", title: "Nothing At All" }), null);

  m.setProviderFetchForTests(null);
  globalThis.__allowEnrichFetch = false;
  globalThis.fetch = origFetch;
});

await test("pipeline: غنی‌سازی تزئینی هویت و cacheKey را تغییر نمی‌دهد", async () => {
  const base = {
    title: "Shape of You (Official Video)",
    artist: "edsheeranVEVO",
    cacheKey: "track:edsheeranvevo - shape of you",
    isPersian: false,
    identifiedBy: "youtube",
    coverUrl: "https://i.ytimg.com/vi/x/hqdefault.jpg",
  };

  // حتی تطابق مطمئن iTunes فقط تاریخ/کاور را کامل می‌کند؛ identity قفل است.
  const strong = m.applyMetadataEnrichment(base, {
    artist: "Ed Sheeran",
    title: "Shape of You",
    releaseDate: "2017-01-06",
    coverUrl: "https://mzstatic.example/600x600bb.jpg",
    coverThumbUrl: "https://mzstatic.example/300x300bb.jpg",
    matched: true,
  });
  assert.equal(strong.artist, "edsheeranVEVO");
  assert.equal(strong.title, "Shape of You (Official Video)");
  assert.equal(strong.releaseDate, "2017-01-06");
  assert.equal(strong.coverUrl, "https://mzstatic.example/600x600bb.jpg");
  assert.equal(strong.coverThumbUrl, "https://mzstatic.example/300x300bb.jpg");
  assert.equal(strong.cacheKey, base.cacheKey);

  // تطابق ضعیف: فقط تاریخ/کاور در صورت نبود، نام‌ها دست‌نخورده
  const weak = m.applyMetadataEnrichment(base, {
    artist: "Someone Else",
    title: "Other",
    releaseDate: "1999-09-09",
    coverUrl: "https://mzstatic.example/other.jpg",
    matched: false,
  });
  assert.equal(weak.artist, "edsheeranVEVO");
  assert.equal(weak.title, "Shape of You (Official Video)");
  assert.equal(weak.releaseDate, "1999-09-09");
  // تطابق ضعیف: کاور موجود (یوتیوب) با کاور منبع نامطمئن جایگزین نمی‌شود
  assert.equal(weak.coverUrl, "https://i.ytimg.com/vi/x/hqdefault.jpg");

  // کاشتن غنی‌سازی در جریان جستجوی متنی (iTunes mock) → track تاریخ و تامبنیل می‌گیرد
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);
  m.setYoutubeSearchForTests(async () => [
    {
      id: "bayat1",
      title: "Younes Bayat - Bia To Migam (Official Audio)",
      url: "https://www.youtube.com/watch?v=bayat1",
      duration: 231_000,
      live: false,
      shorts: false,
      views: 900_000,
      channel: { name: "Younes Bayat", verified: true },
    },
  ]);
  m.setPersianFetchForTests(async () => new Response("<html><body>یافت نشد</body></html>", { status: 200 }));
  m.setCobaltFetchForTests(null);
  globalThis.__allowEnrichFetch = true;
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://m.soundcloud.com") {
      return new Response('{"clientId":"scBayatClient1234567890"}', { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
      return new Response(
        JSON.stringify({
          collection: [
            {
              id: 4411,
              title: "Bia To Migam",
              duration: 231_000,
              full_duration: 231_000,
              policy: "ALLOW",
              streamable: true,
              release_date: "2019-04-11T00:00:00Z",
              user: { username: "Younes Bayat" },
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/bayat_prog",
                    format: { protocol: "progressive", mime_type: "audio/mpeg" },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://api-v2.soundcloud.com/media/bayat_prog")) {
      return new Response(JSON.stringify({ url: "https://cf-media.sndcdn.com/bayat.mp3" }), { status: 200 });
    }
    if (url.startsWith("https://itunes.apple.com/search")) {
      return new Response(
        JSON.stringify({
          resultCount: 1,
          results: [
            {
              artistName: "Younes Bayat",
              trackName: "Bia To Migam",
              releaseDate: "2019-04-11T00:00:00Z",
              artworkUrl100: "https://is1-ssl.mzstatic.com/x/100x100bb.jpg",
              trackTimeMillis: 231_000,
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("nope", { status: 404 });
  });

  const res = await m.resolveMusicFromText("Younes Bayat Bia To Migam", { bypassCache: true });
  assert.equal(res.kind, "sourced");
  assert.equal(res.mp3.mp3Url, "https://cf-media.sndcdn.com/bayat.mp3");
  assert.equal(res.track.releaseDate, "2019-04-11");
  assert.equal(res.track.coverThumbUrl, "https://is1-ssl.mzstatic.com/x/300x300bb.jpg");
  assert.equal(res.track.coverUrl, "https://is1-ssl.mzstatic.com/x/600x600bb.jpg");
  assert.equal(res.track.title, "Bia To Migam");
  assert.equal(res.track.artist, "Younes Bayat");

  m.setYoutubeSearchForTests(null);
  m.setPersianFetchForTests(null);
  m.setProviderFetchForTests(null);
  globalThis.__allowEnrichFetch = false;
  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("تاریخ انتشار از منابع موجود: Spotify، SoundCloud، Shazam و سایت فارسی", async () => {
  // 1) SoundCloud: release_date / display_date / created_at
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://m.soundcloud.com") {
      return new Response('{"clientId":"scDateClient1234567890ab"}', { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
      return new Response(
        JSON.stringify({
          collection: [
            {
              id: 900,
              title: "Nightcall",
              duration: 258_000,
              full_duration: 258_000,
              policy: "ALLOW",
              streamable: true,
              release_date: "2013-02-28T12:00:00Z",
              created_at: "2020-01-01T00:00:00Z",
              user: { username: "Kavinsky" },
              artwork_url: "https://i1.sndcdn.com/artworks-000-abc-large.jpg",
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/date_prog",
                    format: { protocol: "progressive", mime_type: "audio/mpeg" },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.startsWith("https://api-v2.soundcloud.com/media/date_prog")) {
      return new Response(JSON.stringify({ url: "https://cf-media.sndcdn.com/nightcall.mp3" }), { status: 200 });
    }
    return new Response("nope", { status: 404 });
  });
  const sc = await m.fetchSoundCloudMp3("Kavinsky", "Nightcall", 258);
  assert.ok(sc);
  assert.equal(sc.releaseDate, "2013-02-28", "نخست release_date و بعد display_date/created_at خوانده می‌شود");
  assert.equal(sc.coverThumbUrl, "https://i1.sndcdn.com/artworks-000-abc-t300x300.jpg");
  m.setProviderFetchForTests(null);

  // 3) Spotify: موزیک‌تگ‌های صفحهٔ Embed و JSON درون‌خطی
  m.setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://open.spotify.com/oembed")) {
      return new Response(JSON.stringify({ title: "Blinding Lights" }), { status: 200 });
    }
    if (url.startsWith("https://open.spotify.com/embed/track/")) {
      return new Response(
        `<html><head>
           <meta property="music:release_date" content="2019-11-29" />
           <meta property="og:image" content="https://i.scdn.co/image/abcover" />
         </head><title>Blinding Lights - song and lyrics by The Weeknd | Spotify</title></html>`,
        { status: 200 }
      );
    }
    return new Response("nope", { status: 404 });
  });
  const sp = await m.resolveSpotifyLinkMeta({
    kind: "spotify",
    url: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
    originalUrl: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
    trackId: "4cOdK2wGLETKBW3PvgPWqT",
  });
  assert.ok(sp);
  assert.equal(sp.releaseDate, "2019-11-29");
  assert.equal(sp.coverUrl, "https://i.scdn.co/image/abcover");
  m.setProviderFetchForTests(null);

  await test("Spotify buttons: lyrics are returned only for the requested artist/title", async () => {
    m.setProviderFetchForTests(async (url) => {
      if (url.startsWith("https://lrclib.net/api/get")) {
        return new Response(
          JSON.stringify({
            trackName: "Never Gonna Give You Up",
            artistName: "Wrong Artist",
            duration: 213,
            plainLyrics: "wrong lyrics",
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("https://lrclib.net/api/search")) {
        return new Response(
          JSON.stringify([
            {
              trackName: "Never Gonna Give You Up",
              artistName: "Wrong Artist",
              duration: 213,
              plainLyrics: "wrong lyrics",
            },
            {
              trackName: "Never Gonna Give You Up",
              artistName: "Rick Astley",
              duration: 213,
              syncedLyrics: "[00:01.00]We're no strangers\n[00:03.00]to love",
            },
          ]),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    });
    const lyrics = await m.fetchSpotifyTrackLyrics({
      artist: "Rick Astley",
      title: "Never Gonna Give You Up",
      durationSec: 213,
    });
    assert.equal(lyrics, "We're no strangers\nto love");
    m.setProviderFetchForTests(null);
  });

  // 4) Shazam: sections[].metadata با برچسب Released
  const mapped = m.mapShazamResult({
    matches: [],
    analyzeurl: "",
    track: {
      title: "Happier",
      subtitle: "Marshmello",
      images: { coverarthq: "https://cdn.shazam.example/cover.jpg" },
      sections: [
        { type: "SONG", tabname: "Overview", metadata: [{ title: "Released", text: "22 June 2018" }] },
      ],
    },
  });
  assert.equal(mapped.releaseDate, "2018-06-22");
  assert.equal(mapped.coverUrl, "https://cdn.shazam.example/cover.jpg");

  // 5) سایت فارسی: متا تگ article:published_time و فیلد date در WP REST API
  const postHtml = `
    <html><head>
      <meta property="article:published_time" content="2024-05-11T08:30:00+03:30" />
      <meta property="og:image" content="https://music-fa.com/uploads/kooh.jpg" />
    </head><body>
      <h1>محسن چاوشی - کوه</h1>
      <a href="https://dl.music-fa.com/Kooh-320.mp3">کیفیت 320</a>
    </body></html>`;
  const faPost = m.parseMusicFaPostHtml(postHtml, "https://music-fa.com/kooh/");
  assert.equal(faPost.releaseDate, "2024-05-11");

  m.setPersianFetchForTests(async (url) => {
    if (url.includes("?s=")) return new Response("<html><body>نیافتم</body></html>", { status: 200 });
    if (url.includes("/wp-json/wp/v2/posts")) {
      return new Response(
        JSON.stringify([
          {
            link: "https://music-fa.com/ali-yasini-mah/",
            date: "2023-08-02T10:00:00",
            title: { rendered: "دانلود آهنگ علی یاسینی ماه" },
            content: { rendered: '<p><a href="https://dl.music-fa.com/Mah-320.mp3">320</a></p>' },
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("nope", { status: 404 });
  });
  const wpHit = await m.searchSingleSiteWpRest("https://music-fa.com", "علی یاسینی ماه");
  assert.ok(wpHit);
  assert.equal(wpHit.releaseDate, "2023-08-02", "تاریخ WP REST باید به فرمت YYYY-MM-DD استخراج شود");
  m.setPersianFetchForTests(null);
});

await test("کش: ذخیرهٔ releaseDate و coverFileId در Redis و کنارِ ردیف دیتابیس (بدون تغییر اسکما)", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);

  const cacheKey = "track:younes bayat - bia to migam";
  await m.saveMusicCache(
    {
      cacheKey,
      title: "Bia To Migam",
      artist: "Younes Bayat",
      source: "persian",
      telegramFileId: "tg_audio_bayat",
      durationSec: 231,
      coverUrl: "https://mzstatic.example/600x600bb.jpg",
      coverThumbUrl: "https://mzstatic.example/300x300bb.jpg",
      coverFileId: "tg_cover_bayat",
      releaseDate: "2019-04-11",
    },
    "Younes Bayat Bia To Migam"
  );

  // 1) پیلود ردیس شامل فیلدهای تازه است
  const raw = JSON.parse(redis.store.get(`music:track:${cacheKey}`));
  assert.equal(raw.releaseDate, "2019-04-11");
  assert.equal(raw.coverFileId, "tg_cover_bayat");
  assert.equal(raw.coverThumbUrl, "https://mzstatic.example/300x300bb.jpg");

  const redisHit = await m.lookupMusicCache({ cacheKey });
  assert.equal(redisHit.releaseDate, "2019-04-11");
  assert.equal(redisHit.coverFileId, "tg_cover_bayat");

  // 2) پس از خالی‌شدن Redis، ردیف دیتابیس + متادیتای جانبی (جدول cache) بازیابی می‌شود
  redis.store.clear();
  const dbHit = await m.lookupMusicCache({ cacheKey });
  assert.ok(dbHit);
  assert.equal(dbHit.telegramFileId, "tg_audio_bayat");
  assert.equal(dbHit.releaseDate, "2019-04-11");
  assert.equal(dbHit.coverFileId, "tg_cover_bayat");
  assert.ok(redis.store.size > 0, "پس از DB hit باید ردیس دوباره گرم شود");
  assert.equal(JSON.parse(redis.store.get(`music:track:${cacheKey}`)).releaseDate, "2019-04-11");

  // 3) جدول music_cache تغییر اسکیمای مخربی ندارد (بدون ستون جدید)
  const schemaSrc = await readFile(join(root, "lib/schema.ts"), "utf8");
  const musicTable = schemaSrc.slice(schemaSrc.indexOf("export const musicCache"), schemaSrc.indexOf("music_cache_yt_idx"));
  assert.ok(!/release_date|cover_file_id/.test(musicTable), "نباید ستون تازه به جدول اضافه شود");
  const cacheSrc = await readFile(join(root, "lib/music/cache.ts"), "utf8");
  assert.ok(cacheSrc.includes("music_meta:"), "متادیتای جانبی باید در جدول jsonb کش ذخیره شود");

  // 4) ابطال کش، ردیف متادیتا را هم پاک می‌کند
  await m.invalidateMusicCache(cacheKey, null, "Younes Bayat Bia To Migam");
  assert.equal(db.rows.size, 0);
  assert.equal([...db.cacheRows.keys()].filter((k) => k.startsWith("music_meta:")).length, 0);

  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

// ---------- رگرسیون P0/P1/P2: ماتریس شکست بخش E ----------

await test("classifyUserInput: ماتریس تشخیص شعر/خواننده+آهنگ روی متن خام", async () => {
  // چندخطی واقعی با ≥۳ کلمه = شعر (حتی با کمتر از ۶ کلمه)
  const multi = m.classifyUserInput("دلت تنگ شده\nبارون میباره");
  assert.equal(multi.kind, "lyrics");
  assert.equal(multi.hasNewlines, true);
  assert.equal(multi.isPersian, true);

  // تک‌خطی ۵ کلمه‌ای دیگر شعر نیست (رفع اختلاف دو تعریف قدیمی: Ludwig van Beethoven)
  assert.equal(m.classifyUserInput("Ludwig van Beethoven Moonlight Sonata").kind, "search_phrase");

  // الگوی Artist - Title حتی با بیش از ۶ کلمه، شعر محسوب نمی‌شود
  const dash = m.classifyUserInput("Ludwig van Beethoven - Moonlight Sonata Piano Sonata No 14");
  assert.equal(dash.kind, "exact_artist_title");

  // حذف نویز جستجو: «دانلود آهنگ» و «کیفیت ۳۲۰» نباید وارد کوئری شوند
  const noisy = m.classifyUserInput("دانلود آهنگ محسن چاوشی کوه کیفیت ۳۲۰");
  assert.equal(noisy.cleanQuery, "محسن چاوشی کوه");
  assert.equal(noisy.kind, "search_phrase");

  const noisyEn = m.classifyUserInput("Ed Sheeran Shape of You Official Video");
  assert.equal(noisyEn.kind, "search_phrase");
  assert.ok(!noisyEn.cleanQuery.toLowerCase().includes("official"), noisyEn.cleanQuery);

  // نیم‌فاصله کلمه را نمی‌شکند: «می‌خوام برم خونه‌ی من» = ۴ کلمه، نه ۶
  const zwnj = m.classifyUserInput("می\u200cخوام برم خونه\u200cی من");
  assert.equal(zwnj.wordCount, 4);
  assert.equal(zwnj.kind, "search_phrase");

  // بی‌کلام بالاترین اولویت را دارد
  assert.equal(m.classifyUserInput("آهنگ بی کلام پیانو").kind, "instrumental");

  // پرچم فارسی
  assert.equal(m.classifyUserInput("Mohsen Chavoshi Kooh").isPersian, true);
  assert.equal(m.classifyUserInput("Daft Punk Instant Crush").isPersian, false);
});

await test("buildTrackCacheKey: هرگز کلید فقط-عنوان + یکپارچگی ارقام فارسی", async () => {
  const unknownA = m.buildTrackCacheKey("Unknown Artist", "Kooh");
  const unknownB = m.buildTrackCacheKey("", "Kooh");
  const unknownC = m.buildTrackCacheKey("Some Singer", "Kooh", "vid12345678");
  assert.notEqual(unknownA, "track:kooh");
  assert.ok(unknownA.startsWith("track:unknown - kooh:"), unknownA);
  assert.notEqual(unknownA, unknownB);
  assert.notEqual(unknownA, unknownC);
  assert.ok(m.buildTrackCacheKey("youtube.com", "Kooh").startsWith("track:unknown - kooh:"));
  assert.equal(m.isGenericMusicArtist("A"), true);
  assert.ok(m.buildTrackCacheKey("A", "Song").startsWith("track:unknown - song:"));
  assert.equal(m.buildTrackCacheKey("A", "Song", undefined, "sp_one_char_artist"), "track:spotify:sp_one_char_artist");
  // با youtubeId، هویت دقیق ویدیو وارد کلید می‌شود
  assert.ok(m.buildTrackCacheKey("", "Kooh", "vid12345678").endsWith(":vid12345678"));
  // ارقام فارسی و لاتین یک کلید می‌سازند
  assert.equal(
    m.buildTrackCacheKey("گروه", "آهنگ ۳۲۰"),
    m.buildTrackCacheKey("گروه", "آهنگ 320")
  );
  assert.equal(m.buildTrackCacheKey("Various Artists", "Kooh", "yt123"), "track:yt:yt123");
  assert.equal(m.buildTrackCacheKey("Known Artist", "Kooh", "known-yt-id"), "track:yt:known-yt-id");
  assert.equal(
    m.buildTrackCacheKey("Unknown Artist", "Kooh", undefined, "spotify123"),
    "track:spotify:spotify123"
  );
  assert.equal(
    m.buildTrackCacheKey("Known Artist", "Song", undefined, "spotify-known-id"),
    "track:spotify:spotify-known-id",
    "Spotify catalog IDs are deterministic identities even with a known artist"
  );
  assert.notEqual(
    m.buildTrackCacheKey("Artist", "Song"),
    m.buildTrackCacheKey("Artist", "Song (Live)")
  );
  assert.match(m.cleanMediaTitle("Artist - Song [Live]"), /Live/i);
});

await test("music cache: version/identity/duration gate، read-time duration و quality overwrite guard", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);

  const cacheKey = m.buildTrackCacheKey("Example Artist", "Example Song");
  const entry = {
    cacheKey,
    title: "Example Song",
    artist: "Example Artist",
    source: "soundcloud",
    telegramFileId: "tg_example_high",
    durationSec: 210,
  };
  await m.saveMusicCache(entry, "Example Artist Example Song", { identifiedBy: "spotify" });
  assert.equal(JSON.parse(redis.store.get(`music:track:${cacheKey}`)).cacheVersion, m.MUSIC_CACHE_VERSION);
  assert.equal(m.MUSIC_CACHE_VERSION, 5);

  const closeDuration = await m.lookupMusicCache({ cacheKey, expectedDurationSec: 215 });
  assert.equal(closeDuration?.telegramFileId, "tg_example_high");
  assert.equal((await m.lookupMusicCache({ cacheKey, expectedDurationSec: 240 }))?.telegramFileId, "tg_example_high");
  assert.equal(await m.lookupMusicCache({ cacheKey, expectedDurationSec: 241 }), null);
  assert.equal(
    (await m.lookupMusicCache({
      cacheKey,
      expectedIdentity: { artist: "Example Artist", title: "Example Song", durationSec: 210 },
    }))?.telegramFileId,
    "tg_example_high"
  );
  assert.equal(
    await m.lookupMusicCache({
      cacheKey,
      expectedIdentity: { artist: "Different Artist", title: "Example Song" },
    }),
    null,
    "known artist mismatch must be a cache miss"
  );
  assert.equal(
    await m.lookupMusicCache({
      cacheKey,
      expectedIdentity: { artist: "Example Artist", title: "Example Song (Live)" },
    }),
    null,
    "recording variants must not cross cache identities"
  );

  const tolerantWriteKey = m.buildTrackCacheKey("Tolerance Artist", "Tolerance Song");
  await m.saveMusicCache(
    {
      cacheKey: tolerantWriteKey,
      title: "Tolerance Song",
      artist: "Tolerance Artist",
      source: "soundcloud",
      telegramFileId: "tg_tolerance_ok",
      durationSec: 270,
    },
    undefined,
    { identifiedBy: "spotify", expectedDurationSec: 300 }
  );
  assert.ok(db.rows.has(tolerantWriteKey), "30s and 10% duration delta should remain cacheable");
  const shortTrackKey = m.buildTrackCacheKey("Short Artist", "Short Track");
  await m.saveMusicCache(
    {
      cacheKey: shortTrackKey,
      title: "Short Track",
      artist: "Short Artist",
      source: "soundcloud",
      telegramFileId: "tg_tolerance_bad",
      durationSec: 50,
    },
    undefined,
    { identifiedBy: "spotify", expectedDurationSec: 40 }
  );
  assert.equal(db.rows.has(shortTrackKey), false, "duration differences over 20% must not be cached");
  const wrongWriteKey = m.buildTrackCacheKey("Locked Artist", "Expected Song", undefined, "sp_write_gate");
  await m.saveMusicCache({
    cacheKey: wrongWriteKey,
    title: "Unexpected Song",
    artist: "Locked Artist",
    source: "soundcloud",
    spotifyId: "sp_write_gate",
    telegramFileId: "tg_wrong_identity_write",
    durationSec: 210,
  }, undefined, {
    identifiedBy: "spotify",
    expectedIdentity: { artist: "Locked Artist", title: "Expected Song", durationSec: 210 },
  });
  assert.equal(db.rows.has(wrongWriteKey), false, "writes must honor the caller's locked artist/title identity");

  const healthyRedisPayload = redis.store.get(`music:track:${cacheKey}`);
  const wrongLookupKey = m.buildTrackCacheKey("Other Artist", "Other Song");
  redis.store.set(`music:track:${wrongLookupKey}`, healthyRedisPayload);
  assert.equal(await m.lookupMusicCache({ cacheKey: wrongLookupKey }), null);
  assert.equal(
    redis.store.get(`music:track:${cacheKey}`),
    healthyRedisPayload,
    "a misplaced Redis pointer must not evict the healthy target entry"
  );

  await m.saveMusicCache(
    { ...entry, telegramFileId: "tg_example_low" },
    "Example Artist Example Song",
    { identifiedBy: "query" }
  );
  const preserved = await m.lookupMusicCache({ cacheKey });
  assert.equal(preserved?.telegramFileId, "tg_example_high", "کیفیت پایین نباید file_id معتبر را بازنویسی کند");

  const immutableKey = m.buildTrackCacheKey("Locked Artist", "Locked Song", undefined, "sp_immutable");
  await m.saveMusicCache({
    cacheKey: immutableKey,
    title: "Locked Song",
    artist: "Locked Artist",
    source: "soundcloud",
    spotifyId: "sp_immutable",
    telegramFileId: "tg_locked_identity",
    durationSec: 210,
  }, undefined, { identifiedBy: "spotify" });
  await m.saveMusicCache({
    cacheKey: immutableKey,
    title: "Locked Song (Live)",
    artist: "Locked Artist",
    source: "soundcloud",
    spotifyId: "sp_immutable",
    telegramFileId: "tg_conflicting_identity",
    durationSec: 210,
  }, undefined, { identifiedBy: "spotify" });
  const immutableHit = await m.lookupMusicCache({ cacheKey: immutableKey, spotifyId: "sp_immutable" });
  assert.equal(immutableHit?.title, "Locked Song");
  assert.equal(immutableHit?.telegramFileId, "tg_locked_identity", "same-tier conflicting metadata must not relabel a locked provider ID");

  const secondAlias = "Example Song Example Artist";
  await m.saveMusicCache(entry, secondAlias, { identifiedBy: "spotify" });
  assert.ok([...db.cacheRows.keys()].filter((key) => key.startsWith("music_q:")).length >= 2);
  await m.invalidateMusicCache(cacheKey, null, "Example Artist Example Song");
  assert.equal([...db.cacheRows.keys()].filter((key) => key.startsWith("music_q:")).length, 0);
  assert.equal(db.rows.has(cacheKey), false);

  const invalidKey = m.buildTrackCacheKey("Wrong Artist", "Wrong Song");
  await m.saveMusicCache(
    { ...entry, cacheKey: invalidKey, title: "Different Song", artist: "Another Artist", durationSec: 210 },
    undefined,
    { identifiedBy: "spotify" }
  );
  assert.equal(await m.lookupMusicCache({ cacheKey: invalidKey }), null);

  const staleKey = m.buildTrackCacheKey("Stale Artist", "Stale Recording");
  const staleQuery = "Stale Artist Stale Recording";
  await m.saveMusicCache(
    {
      cacheKey: staleKey,
      title: "Stale Recording",
      artist: "Stale Artist",
      source: "soundcloud",
      telegramFileId: "tg_stale",
      durationSec: 210,
    },
    staleQuery,
    { identifiedBy: "spotify" }
  );
  await redis.del(`music:track:${staleKey}`);
  db.rows.get(staleKey).created_at = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
  assert.equal(await m.lookupMusicCache({ cacheKey: staleKey }), null, "DB track cache must expire after its max age");
  assert.equal(db.rows.has(staleKey), false);
  assert.equal(
    [...db.cacheRows.keys()].some((key) => key.startsWith("music_q:")),
    false,
    "invalidating an expired cache record must remove its persistent aliases"
  );

  const legacyKey = m.buildTrackCacheKey("Legacy Artist", "Legacy Song");
  db.rows.set(legacyKey, {
    id: 999,
    cache_key: legacyKey,
    title: "Legacy Song",
    artist: "Legacy Artist",
    source: "soundcloud",
    youtube_id: null,
    youtube_url: null,
    mp3_url: null,
    telegram_file_id: "tg_legacy",
    duration_sec: 200,
    cover_url: null,
    hit_count: 1,
    created_at: new Date(),
    updated_at: new Date(),
  });
  const legacyPayload = {
    cacheKey: legacyKey,
    title: "Legacy Song",
    artist: "Legacy Artist",
    source: "soundcloud",
    telegramFileId: "tg_legacy",
    durationSec: 200,
    cacheVersion: 2,
    qualityScore: 3,
  };
  redis.store.set(`music:track:${legacyKey}`, JSON.stringify(legacyPayload));
  const legacyMetaKey = `music_meta:${createHash("sha256").update(legacyKey).digest("hex").slice(0, 32)}`;
  db.cacheRows.set(legacyMetaKey, {
    key: legacyMetaKey,
    data: { cacheVersion: 2, qualityScore: 3 },
    updated_at: new Date(),
  });
  const legacyAliasQuery = "Legacy Artist Legacy Song";
  const legacyRedisAlias = `music:q:${m.buildQueryHashKey(legacyAliasQuery)}`;
  redis.store.set(legacyRedisAlias, legacyKey);
  await redis.sadd(`music:aliases_of:${legacyKey}`, legacyRedisAlias);
  const legacyDbAlias = `music_q:${m.buildQueryHashKey(legacyAliasQuery)}`;
  db.cacheRows.set(legacyDbAlias, {
    key: legacyDbAlias,
    data: { cacheKey: legacyKey },
    updated_at: new Date(),
  });

  assert.equal(await m.lookupMusicCache({ cacheKey: legacyKey }), null);
  assert.equal(db.rows.has(legacyKey), false, "نسخهٔ قدیمی باید هنگام خواندن lazy-delete شود");
  assert.equal(db.cacheRows.has(legacyDbAlias), false, "alias دیتابیسِ ورودی unhealthy باید حذف شود");
  assert.equal(redis.store.has(legacyRedisAlias), false, "alias ردیسِ ورودی unhealthy باید حذف شود");

  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("parseMusicLink + pipeline: پلی‌لیست/آلبوم/sets لینک پشتیبانی‌نشده است", async () => {
  const ytPl = m.parseMusicLink("https://www.youtube.com/playlist?list=PL123abc");
  assert.equal(ytPl?.kind, "unsupported_playlist");
  assert.equal(ytPl?.provider, "youtube");

  const spAlbum = m.parseMusicLink("https://open.spotify.com/album/4aLy5aMf22eQatbdiVwlLQ");
  assert.equal(spAlbum?.kind, "unsupported_playlist");
  assert.equal(spAlbum?.provider, "spotify");

  const spPlaylist = m.parseMusicLink("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M");
  assert.equal(spPlaylist?.kind, "unsupported_playlist");

  // ویدیوی یوتیوب همراه با لیست همچنان تک‌آهنگ است (تست قبلی همین را پوشش می‌دهد)
  const res = await m.resolveMusicFromText("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M");
  assert.equal(res.kind, "unsupported_playlist");
  assert.equal(res.provider, "spotify");
});

await test("youtube threshold: کاندیدای نامرتبط رد می‌شود (bestScore >= 20) + پسوند song یونیکد-ایمن", async () => {
  m.setYoutubeSearchForTests(async () => [
    {
      id: "unrel1",
      title: "Cooking Tutorial Pasta Making Basics",
      url: "https://www.youtube.com/watch?v=unrel1",
      duration: 0,
      live: false,
      shorts: false,
      views: 10,
      channel: { name: "Chef", verified: false },
    },
  ]);
  assert.equal(await m.searchYoutubeTrack("Mohsen Chavoshi Kooh"), null);

  // Without an independent reference duration, duration alone must not make a random video acceptable.
  m.setYoutubeSearchForTests(async () => [
    {
      id: "unrel2",
      title: "Random Vlog Episode",
      url: "https://www.youtube.com/watch?v=unrel2",
      duration: 240_000,
      live: false,
      shorts: false,
      views: 5,
      channel: { name: "Vlogger", verified: false },
    },
  ]);
  assert.equal(await m.searchYoutubeTrack("Mohsen Chavoshi Kooh"), null);

  m.setYoutubeSearchForTests(async () => [
    {
      id: "exact1",
      title: "Mohsen Chavoshi - Kooh (Official Audio)",
      url: "https://www.youtube.com/watch?v=exact1",
      duration: 240_000,
      live: false,
      shorts: false,
      views: 10,
      channel: { name: "Mohsen Chavoshi", verified: true },
      music: [{ title: "Kooh", artist: "Mohsen Chavoshi" }],
    },
  ]);
  const exact = await m.searchYoutubeTrack("Mohsen Chavoshi Kooh");
  assert.ok(exact);
  assert.equal(exact.youtubeId, "exact1");

  // پسوند song فقط برای شعر؛ و اگر متن از قبل «آهنگ» داشته باشد اضافه نمی‌شود (regex یونیکد-ایمن، بدون \b)
  // (توجه: وقتی سرچ با پسوند خالی برگردد، یک fallback با کوئری پاک هم صدا زده می‌شود)
  let seenQueries = [];
  m.setYoutubeSearchForTests(async (q) => {
    seenQueries.push(q);
    return [];
  });
  await m.searchYoutubeTrack("وقتی که دلت تنگ شده\nبارون میباره");
  assert.ok(seenQueries[0].endsWith(" song"), seenQueries[0]);
  seenQueries = [];
  await m.searchYoutubeTrack("این آهنگ وقتی که دلت تنگ شده بارون میباره");
  assert.equal(seenQueries.length, 1);
  assert.ok(!seenQueries[0].endsWith(" song"), seenQueries[0]);
  m.setYoutubeSearchForTests(null);
});

await test("LRCLIB: شناسایی ترک از روی شعر، رد instrumental", async () => {
  m.setProviderFetchForTests(async (url) => {
    assert.ok(String(url).includes("lrclib.net/api/search"), String(url));
    return new Response(
      JSON.stringify([
        { trackName: "Kooh Karaoke", artistName: "Someone", duration: 200, instrumental: true },
        { trackName: "Kooh", artistName: "Mohsen Chavoshi", duration: 231, instrumental: false, plainLyrics: "kooh mohsen chavoshi" },
      ]),
      { status: 200 }
    );
  });
  const track = await m.resolveTrackFromLyricsLrclib("kooh mohsen chavoshi");
  assert.ok(track);
  assert.equal(track.title, "Kooh");
  assert.equal(track.artist, "Mohsen Chavoshi");
  assert.equal(track.durationSec, 231);

  m.setProviderFetchForTests(async () => new Response(JSON.stringify([
    { trackName: "Wrong", artistName: "Artist", plainLyrics: "different words only here" },
    { trackName: "Unknown", artistName: "Artist" },
  ]), { status: 200 }));
  assert.equal(await m.resolveTrackFromLyricsLrclib("kooh mohsen chavoshi"), null);
  m.setProviderFetchForTests(async () => new Response("[]", { status: 200 }));
  assert.equal(await m.resolveTrackFromLyricsLrclib("kooh mohsen chavoshi"), null);

  m.setProviderFetchForTests(async () => new Response("err", { status: 500 }));
  assert.equal(await m.resolveTrackFromLyricsLrclib("kooh mohsen chavoshi"), null);
  m.setProviderFetchForTests(null);
});

await test("persian best-hit: بهترین پست برنده است، نه اولین هیت (no first-hit-wins)", async () => {
  const searchRemix = `<html><body>
    <article><h2><a href="/music/kooh-remix/" title="دانلود آهنگ محسن چاوشی کوه ریمیکس">دانلود آهنگ محسن چاوشی کوه ریمیکس</a></h2></article>
  </body></html>`;
  const searchExact = `<html><body>
    <article><h2><a href="/music/kooh/" title="دانلود آهنگ محسن چاوشی کوه">دانلود آهنگ محسن چاوشی کوه</a></h2></article>
  </body></html>`;
  const postRemix = `<html><head>
      <meta property="og:title" content="دانلود آهنگ محسن چاوشی - کوه ریمیکس با کیفیت 320" />
    </head><body><h1>محسن چاوشی - کوه ریمیکس</h1>
      <a href="https://dl.music-fa.com/kooh-remix-320.mp3">دانلود با کیفیت 320</a>
    </body></html>`;
  const postExact = `<html><head>
      <meta property="og:title" content="دانلود آهنگ محسن چاوشی - کوه با کیفیت 320" />
    </head><body><h1>محسن چاوشی - کوه</h1>
      <a href="https://dl.musics-fa.com/kooh-320.mp3">دانلود با کیفیت 320</a>
    </body></html>`;

  m.setPersianFetchForTests(async (url) => {
    const u = String(url);
    if (u.includes("musics-fa.com") && u.includes("?s=")) return new Response(searchExact, { status: 200 });
    if (u.includes("music-fa.com") && u.includes("?s=")) return new Response(searchRemix, { status: 200 });
    if (u.includes("/music/kooh-remix/")) return new Response(postRemix, { status: 200 });
    if (u.includes("/music/kooh/")) return new Response(postExact, { status: 200 });
    if (u.includes("/wp-json/")) {
      return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  });

  const hits = await m.findPersianSongs(textTarget("محسن چاوشی کوه"), ["محسن چاوشی کوه"]);
  assert.deepEqual(hits.map((hit) => hit.mp3Url), ["https://dl.musics-fa.com/kooh-320.mp3"]);
  assert.equal(hits[0].match.confidence, 2);
  m.setPersianFetchForTests(null);
});

await test("Shazam: حدس نام فایل از نتیجهٔ تشخیص آکوستیک جداست", async () => {
  m.setShazamFactoryForTests(() => ({
    recognise: async () => ({}),
  }));
  const acousticMiss = await m.identifyWithShazam(Buffer.from("fake audio bytes"), {
    durationSec: 5,
    filenameHint: "Mohsen Chavoshi - Kooh.mp3",
  });
  assert.equal(acousticMiss, null, "Shazam باید برای عدم تشخیص آکوستیک null برگرداند");

  const hint = m.identifyFromFilenameHint("Mohsen Chavoshi - Kooh.mp3");
  assert.ok(hint);
  assert.equal(hint.artist, "Mohsen Chavoshi");
  assert.equal(hint.title, "Kooh");
  assert.equal(hint.identifiedBy, "filename_hint");
  assert.equal(m.identifyFromFilenameHint("kooh.mp3"), null);
  m.setShazamFactoryForTests(null);
});

await test("media filename hint: فقط کاتالوگ تأییدشده و مدت فایل کامل پذیرفته می‌شود", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);
  m.setShazamFactoryForTests(() => ({ recognise: async () => null }));
  m.setYoutubeSearchForTests(async () => []);
  m.setPersianFetchForTests(async () => new Response("<html><body>not found</body></html>", { status: 200 }));

  const spotifyResponse = (durationMs) => async (url) => {
    const u = String(url);
    if (u.includes("open.spotify.com/get_access_token")) {
      return new Response(JSON.stringify({
        accessToken: "tok_media_test",
        accessTokenExpirationTimestampMs: Date.now() + 3600_000,
      }), { status: 200 });
    }
    if (u.includes("api.spotify.com/v1/search")) {
      return new Response(JSON.stringify({ tracks: { items: [{
        id: "sp_kooh_media",
        name: "Kooh",
        artists: [{ name: "Mohsen Chavoshi" }],
        duration_ms: durationMs,
        popularity: 50,
        external_urls: { spotify: "https://open.spotify.com/track/sp_kooh_media" },
      }] } }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  m.setProviderFetchForTests(spotifyResponse(210_000));
  const mismatch = await m.resolveMusicFromMedia(Buffer.from("fake audio"), {
    filenameHint: "Mohsen Chavoshi - Kooh.mp3",
    durationSec: 300,
    fullTrack: true,
  });
  assert.equal(mismatch.kind, "not-found");
  assert.equal(mismatch.reason, "track_not_found", "نام فایل با مدت کاتالوگ ناسازگار است");

  const unknownArtist = await m.resolveMusicFromMedia(Buffer.from("fake audio"), {
    filenameHint: "Unknown Artist - Kooh.mp3",
    durationSec: 200,
    fullTrack: true,
  });
  assert.equal(unknownArtist.kind, "not-found", "عنوان تنها نباید به کاندیدای هنرمند ناشناس canonicalize شود");

  m.setProviderFetchForTests(spotifyResponse(200_000));
  const verified = await m.resolveMusicFromMedia(Buffer.from("fake audio"), {
    filenameHint: "Mohsen Chavoshi - Kooh.mp3",
    durationSec: 200,
    fullTrack: true,
  });
  assert.equal(verified.kind, "not-found");
  assert.equal(verified.reason, "mp3_not_found");
  assert.equal(verified.track?.identifiedBy, "spotify");
  assert.equal(verified.track?.durationSec, 200);

  m.setShazamFactoryForTests(null);
  m.setYoutubeSearchForTests(null);
  m.setPersianFetchForTests(null);
  m.setProviderFetchForTests(null);
  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("cache alias guard: URL و شعر alias نمی‌گیرند؛ کوئری دقیق خواننده+عنوان می‌گیرد", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);

  const entry = {
    cacheKey: m.buildTrackCacheKey("Mohsen Chavoshi", "Kooh"),
    title: "Kooh",
    artist: "Mohsen Chavoshi",
    source: "persian",
    telegramFileId: "tg_kooh_alias_test",
    durationSec: 231,
  };
  const lyric = "وقتی که دلت تنگ شده\nو بارون میباره تو شب";

  await m.saveMusicCache(entry, lyric, { identifiedBy: "spotify", allowLyricAlias: true });
  assert.equal(await m.lookupMusicByQueryAlias(lyric), null);
  const linkQuery = "https://open.spotify.com/track/1234567890123456789012";
  await m.saveMusicCache(entry, linkQuery, { identifiedBy: "spotify" });
  assert.equal(await m.lookupMusicByQueryAlias(linkQuery), null);
  const embeddedLink = "Mohsen Chavoshi Kooh https://open.spotify.com/track/1234567890123456789012";
  await m.saveMusicCache(entry, embeddedLink, { identifiedBy: "spotify" });
  assert.equal(await m.lookupMusicByQueryAlias(embeddedLink), null);

  // نام تنها مبهم است و alias نمی‌گیرد.
  await m.saveMusicCache(entry, "Kooh", { identifiedBy: "spotify" });
  assert.equal(await m.lookupMusicByQueryAlias("Kooh"), null);

  // تطابق medium-confidence نباید به alias دائمی تبدیل شود.
  const mediumQuery = "Mohsen Chavoshi Kooh medium";
  await m.saveMusicCache(entry, mediumQuery, { identifiedBy: "youtube", confidence: "medium" });
  assert.equal(await m.lookupMusicByQueryAlias(mediumQuery), null);

  // کوئری دقیق خواننده+عنوان با هویت high-confidence alias می‌گیرد.
  await m.saveMusicCache(entry, "Mohsen Chavoshi Kooh", { identifiedBy: "spotify" });
  const canonicalQuery = "Mohsen Chavoshi Kooh";
  const hit = await m.lookupMusicByQueryAlias(canonicalQuery);
  assert.ok(hit);
  assert.equal(hit.telegramFileId, "tg_kooh_alias_test");
  const redisAliasKey = `music:q:${m.buildQueryHashKey(canonicalQuery)}`;
  assert.equal(redis.expirations.get(redisAliasKey), 2 * 24 * 60 * 60, "Redis aliases should have a short two-day TTL");

  const dbAliasKey = `music_q:${m.buildQueryHashKey(canonicalQuery)}`;
  const dbAlias = db.cacheRows.get(dbAliasKey);
  dbAlias.updated_at = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await redis.del(redisAliasKey);
  assert.equal(await m.lookupMusicByQueryAlias(canonicalQuery), null, "expired DB aliases must be evicted");
  assert.equal(db.cacheRows.has(dbAliasKey), false);

  await m.saveMusicCache(entry, canonicalQuery, { identifiedBy: "spotify" });
  assert.equal(
    await m.lookupMusicByQueryAlias(canonicalQuery, { artist: "Mohsen Chavoshi", title: "Kooh (Live)" }),
    null,
    "alias lookup must honor a caller's expected recording identity"
  );

  const shortAliasKey = `music:q:${m.buildQueryHashKey("Kooh")}`;
  const shortDbAliasKey = `music_q:${m.buildQueryHashKey("Kooh")}`;
  redis.store.set(shortAliasKey, entry.cacheKey);
  await redis.sadd(`music:aliases_of:${entry.cacheKey}`, shortAliasKey);
  db.cacheRows.set(shortDbAliasKey, { key: shortDbAliasKey, data: { cacheKey: entry.cacheKey }, updated_at: new Date() });
  assert.equal(await m.lookupMusicByQueryAlias("Kooh"), null, "short legacy aliases must miss");
  assert.equal(redis.store.has(shortAliasKey), false);
  assert.equal(db.cacheRows.has(shortDbAliasKey), false);

  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("cache alias warm: خواندن کش نباید alias معتبرِ ترک مبهم دیگری را بازنویسی کند", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);

  const baseKey = m.buildTrackCacheKey("Example Band", "Moonlight");
  const liveKey = m.buildTrackCacheKey("Example Band", "Moonlight Live");
  const ambiguousQuery = "Example Band Moonlight Live";
  const base = {
    cacheKey: baseKey,
    title: "Moonlight",
    artist: "Example Band",
    source: "soundcloud",
    telegramFileId: "tg_moonlight_base",
    durationSec: 210,
  };
  const live = {
    ...base,
    cacheKey: liveKey,
    title: "Moonlight Live",
    telegramFileId: "tg_moonlight_live",
    durationSec: 245,
  };

  await m.saveMusicCache(live, ambiguousQuery, { identifiedBy: "spotify", confidence: "high" });
  await m.saveMusicCache(base, undefined, { identifiedBy: "spotify", confidence: "high" });
  await redis.del(`music:track:${baseKey}`);
  const dbHit = await m.lookupMusicCache({ cacheKey: baseKey, rawQuery: ambiguousQuery });
  assert.equal(dbHit?.telegramFileId, "tg_moonlight_base");

  const aliasKey = `music:q:${m.buildQueryHashKey(ambiguousQuery)}`;
  assert.equal(redis.store.get(aliasKey), liveKey, "Redis alias must retain its verified live-version target");
  const dbAliasKey = [...db.cacheRows.keys()].find((key) => key.startsWith("music_q:"));
  assert.equal(db.cacheRows.get(dbAliasKey)?.data.cacheKey, liveKey);

  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("enrich strict: بازنویسی نام فقط با titleRatio>=0.7 و artistRatio>=0.6", async () => {
  globalThis.__allowEnrichFetch = true;
  m.setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://itunes.apple.com/search")) {
      return new Response(
        JSON.stringify({
          resultCount: 1,
          results: [
            {
              artistName: "Ed Sheeran",
              trackName: "Shape of You",
              releaseDate: "2017-01-06T00:00:00Z",
              artworkUrl100: "https://mzstatic.example/100x100bb.jpg",
              trackTimeMillis: 234_000,
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("nope", { status: 404 });
  });

  // عنوان کاندیدا فقط ۳ از ۵ توکن عنوان کاربر را دارد (۰٫۶ < ۰٫۷)؛ قبلاً با قاعدهٔ سست matched می‌شد و نام بازنویسی می‌شد
  const meta = await m.enrichTrackMetadata({
    artist: "Ed Sheeran",
    title: "Shape of You Darling Tonight",
    durationSec: 234,
  });
  assert.ok(meta);
  assert.equal(meta.matched, false);
  assert.equal(meta.title, undefined);
  assert.equal(meta.artist, undefined);

  const track = {
    title: "Shape of You Darling Tonight",
    artist: "Ed Sheeran",
    cacheKey: m.buildTrackCacheKey("Ed Sheeran", "Shape of You Darling Tonight"),
    identifiedBy: "query",
  };
  const applied = m.applyMetadataEnrichment(track, meta);
  assert.equal(applied.title, "Shape of You Darling Tonight");
  assert.equal(applied.artist, "Ed Sheeran");

  m.setProviderFetchForTests(null);
  globalThis.__allowEnrichFetch = false;
});

await test("deadline: کل resolve سقف ۲۸ ثانیه دارد و با timeout برمی‌گردد", async () => {
  assert.equal(m.MUSIC_RESOLVE_DEADLINE_MS, 28_000);
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);
  m.setYoutubeSearchForTests(() => new Promise(() => {}));

  const res = await m.resolveMusicFromText("Some Artist Some Title", { deadlineMs: 60 });
  assert.equal(res.kind, "not-found");
  assert.equal(res.reason, "timeout");

  m.setYoutubeSearchForTests(null);
  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});


await test("alias read-gate: شعر از alias قدیمی خوانده نمی‌شود؛ قفل و سقف طول متن در هندلر", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);

  const entry = {
    cacheKey: m.buildTrackCacheKey("Mohsen Chavoshi", "Kooh"),
    title: "Kooh",
    artist: "Mohsen Chavoshi",
    source: "persian",
    telegramFileId: "tg_kooh_readgate_test",
    durationSec: 231,
  };
  const lyric = "وقتی که دلت تنگ شده\nو بارون میباره تو شب";

  // Alias شعری در خود لایهٔ کش هم ذخیره/خوانده نمی‌شود.
  await m.saveMusicCache(entry, lyric, { allowLyricAlias: true, identifiedBy: "spotify" });
  assert.equal(await m.lookupMusicByQueryAlias(lyric), null);

  m.setProviderFetchForTests(async (url) => {
    if (String(url).includes("lrclib.net/api/search")) {
      return new Response(
        JSON.stringify([{ trackName: "Different", artistName: "Someone Else", duration: 180, instrumental: false }]),
        { status: 200 }
      );
    }
    return new Response("nope", { status: 404 });
  });
  m.setPersianFetchForTests(async () => new Response("<html><body>یافت نشد</body></html>", { status: 200 }));
  m.setYoutubeSearchForTests(async () => []);

  const lyricRes = await m.resolveMusicFromText(lyric);
  assert.equal(lyricRes.kind, "not-found");

  // alias غیرشعری همچنان در پایپ‌لاین خوانده می‌شود (cache-hit فوری، بدون شبکه)
  await m.saveMusicCache(entry, "Mohsen Chavoshi Kooh", { identifiedBy: "spotify" });
  const phraseRes = await m.resolveMusicFromText("Mohsen Chavoshi Kooh");
  assert.equal(phraseRes.kind, "cache-hit");

  m.setProviderFetchForTests(null);
  m.setPersianFetchForTests(null);
  m.setYoutubeSearchForTests(null);
  m.setRedisForTests(undefined);
  m.setDbForTests(null);

  // گاردهای هندلر: TTL قفل باید مسیر retryFresh را پوشش دهد؛ سقف متن ۲۰۰۰ نویسه است
  const handlerSrc = await readFile(join(root, "lib/music/handler.ts"), "utf8");
  const lockTtl = Number(/const LOCK_TTL_SEC = (\d+)/.exec(handlerSrc)?.[1] ?? 0);
  assert.ok(lockTtl >= 90, `LOCK_TTL_SEC=${lockTtl}`);
  assert.ok(handlerSrc.includes("MAX_MUSIC_TEXT_CHARS = 2000"), "سقف طول متن باید ۲۰۰۰ باشد");
  assert.ok(!handlerSrc.includes("۶۰۰ نویسه"), "پیام رد قدیمی ۶۰۰ نباید بماند");
});


// ---------- اسپاتیفای‌محور: شناسایی اصلی، ضد آهنگِ هم‌خواننده، و بالک آرتیست ----------

await test("spotify search+pick: عنوان دقیق برنده است؛ هم‌عنوانِ خوانندهٔ دیگر رد می‌شود", async () => {
  m.setProviderFetchForTests(async (url) => {
    const u = String(url);
    if (u.includes("open.spotify.com/get_access_token")) {
      return new Response(
        JSON.stringify({
          accessToken: "tok123",
          accessTokenExpirationTimestampMs: Date.now() + 3600_000,
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.spotify.com/v1/search")) {
      return new Response(
        JSON.stringify({
          tracks: {
            items: [
              {
                id: "sp_happier",
                name: "Happier Than Ever",
                artists: [{ name: "Billie Eilish" }],
                duration_ms: 300000,
                popularity: 95,
                album: { images: [{ url: "https://i.scdn.co/image/happier" }] },
                external_urls: { spotify: "https://open.spotify.com/track/sp_happier" },
              },
              {
                id: "sp_lovely",
                name: "lovely (with Khalid)",
                artists: [{ name: "Billie Eilish" }, { name: "Khalid" }],
                duration_ms: 200000,
                popularity: 85,
                album: { images: [{ url: "https://i.scdn.co/image/lovely" }] },
                external_urls: { spotify: "https://open.spotify.com/track/sp_lovely" },
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("nope", { status: 404 });
  });

  const refs = await m.searchSpotifyTracks("Lovely Billie Eilish");
  assert.equal(refs.length, 2);

  assert.equal(m.classifyUserInput("آهنگ Lovely از Billie Eilish").kind, "exact_artist_title");
  assert.deepEqual(m.parseArtistAndTitle(m.classifyUserInput("آهنگ Lovely از Billie Eilish").cleanQuery), { artist: "Billie Eilish", title: "Lovely" });
  assert.equal(m.classifyUserInput("آهنگ Happier Than Ever").cleanQuery, "Happier Than Ever");
  assert.equal(m.resolveLatinArtistAlias("محسن چاوشی"), "mohsen chavoshi");
  assert.equal(m.resolveLatinArtistAlias("هنرمند ناشناخته"), null);
  assert.equal(m.pickBestSpotifyTrack([{ ...refs[1], title: "Lovely Day" }], { artist: "Billie Eilish", title: "Lovely" }), null);
  assert.equal(m.pickBestSpotifyTrack([{ ...refs[1], title: "Love" }], { artist: "Billie Eilish", title: "Lovely" }), null);
  assert.equal(
    m.pickBestSpotifyTrack([{ ...refs[1], title: "Lovely Is My Favorite Song" }], {
      artist: "Billie Eilish",
      title: "Lovely Is My Favorite Song Tonight",
    }),
    null,
    "canonical-title replacement requires at least 0.88 token overlap"
  );
  assert.equal(m.classifyUserInput("این یک جمله معمولی با چند کلمه است").kind, "search_phrase");
  assert.equal(m.classifyUserInput("دلت تنگ شده\nبارون میباره").kind, "lyrics");
  // ساخت‌یافته: Happier محبوب‌تر است ولی عنوانش Lovely نیست → حذف می‌شود
  const picked = m.pickBestSpotifyTrack(refs, { artist: "Billie Eilish", title: "Lovely" });
  assert.ok(picked);
  assert.equal(picked.spotifyId, "sp_lovely");
  assert.equal(picked.title, "lovely");
  assert.equal(picked.durationSec, 200);
  assert.equal(picked.coverUrl, "https://i.scdn.co/image/lovely");
  assert.equal(
    m.pickBestSpotifyTrack(refs, {
      artist: "Billie Eilish",
      title: "Lovely",
      expectedDurationSec: 260,
    }),
    null,
    "مدت اسپاتیفای با اختلاف بیش از ۴۵ ثانیه نباید پذیرفته شود"
  );
  assert.ok(
    m.pickBestSpotifyTrack([{ ...refs[1], durationSec: 100 }], {
      artist: "Billie Eilish",
      title: "Lovely",
      expectedDurationSec: 80,
    }),
    "exactly 25% relative duration difference remains within the limit"
  );
  assert.equal(
    m.pickBestSpotifyTrack([{ ...refs[1], durationSec: 101 }], {
      artist: "Billie Eilish",
      title: "Lovely",
      expectedDurationSec: 80,
    }),
    null,
    "Spotify candidates beyond 25% duration difference must be rejected"
  );

  // هم‌عنوان ولی خوانندهٔ دیگر → رد
  assert.equal(
    m.pickBestSpotifyTrack([{ ...refs[1], artist: "Someone Else" }], {
      artist: "Billie Eilish",
      title: "Lovely",
    }),
    null
  );

  // حالت ترکیبی (بدون پارس خواننده/عنوان): تطابق کامل توکن‌ها برنده است
  const combined = m.pickBestSpotifyTrack(refs, { rawQuery: "Lovely Billie Eilish" });
  assert.equal(combined?.spotifyId, "sp_lovely");
  assert.equal(m.pickBestSpotifyTrack([refs[0]], { rawQuery: "Lovely Billie Eilish" }), null);

  m.setProviderFetchForTests(null);
});

await test("spotify artist tracks: دیسکوگرافی با حذف تکراری و سقف تعداد", async () => {
  const AID = "a123456789012345678901";
  const trackItem = (id, name) => ({
    id,
    name,
    artists: [{ name: "Billie Eilish" }],
    duration_ms: 200000,
    external_urls: { spotify: `https://open.spotify.com/track/${id}` },
  });
  m.setProviderFetchForTests(async (url) => {
    const u = String(url);
    if (u.includes("open.spotify.com/get_access_token")) {
      return new Response(
        JSON.stringify({
          accessToken: "tok123",
          accessTokenExpirationTimestampMs: Date.now() + 3600_000,
        }),
        { status: 200 }
      );
    }
    if (u.includes("/top-tracks")) {
      return new Response(
        JSON.stringify({ tracks: [trackItem("t1", "Lovely"), trackItem("t2", "Happier Than Ever")] }),
        { status: 200 }
      );
    }
    if (u.includes(`/artists/${AID}/albums`)) {
      return new Response(
        JSON.stringify({ items: [{ id: "alb1", images: [{ url: "https://i.scdn.co/image/alb1" }] }] }),
        { status: 200 }
      );
    }
    if (u.includes("/albums/alb1/tracks")) {
      return new Response(
        JSON.stringify({ items: [trackItem("t1", "Lovely"), trackItem("t3", "bad guy")] }),
        { status: 200 }
      );
    }
    if (u.includes(`/artists/${AID}`)) {
      return new Response(JSON.stringify({ name: "Billie Eilish" }), { status: 200 });
    }
    return new Response("nope", { status: 404 });
  });

  const res = await m.fetchSpotifyArtistTracks(`https://open.spotify.com/artist/${AID}?si=x`, 10);
  assert.ok(res);
  assert.equal(res.artist, "Billie Eilish");
  assert.deepEqual(res.tracks.map((t) => t.spotifyId), ["t1", "t2", "t3"]);
  assert.equal(res.tracks[2].coverUrl, "https://i.scdn.co/image/alb1");

  assert.equal(m.extractSpotifyArtistId(`https://open.spotify.com/artist/${AID}`), AID);
  assert.equal(m.extractSpotifyArtistId(AID), AID);
  assert.equal(m.extractSpotifyArtistId("https://example.com/nope"), null);

  // لینک آرتیست در parseMusicLink و گارد پایپ‌لاین
  const parsed = m.parseMusicLink(`https://open.spotify.com/artist/${AID}?si=xyz`);
  assert.equal(parsed?.kind, "spotify_artist");
  assert.equal(parsed?.artistId, AID);
  const guardRes = await m.resolveMusicFromText(`https://open.spotify.com/artist/${AID}`);
  assert.equal(guardRes.kind, "unsupported_playlist");

  m.setProviderFetchForTests(null);
});

await test("youtube expected title: ویدیوی هم‌خواننده با عنوان اشتباه کنار گذاشته می‌شود", async () => {
  const wrong = {
    id: "wrong1",
    title: "Billie Eilish - Happier Than Ever (Official Audio)",
    url: "https://www.youtube.com/watch?v=wrong1",
    duration: 300_000,
    live: false,
    shorts: false,
    views: 999999,
    channel: { name: "Billie Eilish", verified: true },
    music: [{ title: "Happier Than Ever", artist: "Billie Eilish" }],
  };
  const right = {
    id: "right1",
    title: "Billie Eilish, Khalid - lovely",
    url: "https://www.youtube.com/watch?v=right1",
    duration: 200_000,
    live: false,
    shorts: false,
    views: 1000,
    channel: { name: "Billie Eilish", verified: false },
  };

  // هر دو کاندیدا هست؛ ویدیوی اشتباه رسمی‌تر و پربیننده‌تر است ولی عنوانش Lovely نیست
  m.setYoutubeSearchForTests(async () => [wrong, right]);
  const found = await m.searchYoutubeTrack("Billie Eilish Lovely", {
    expectedTitle: "Lovely",
    expectedArtist: "Billie Eilish",
  });
  assert.ok(found);
  assert.equal(found.youtubeId, "right1");

  // فقط ویدیوی اشتباه هست → null (به‌جای تحویل آهنگ دیگرِ هم‌خواننده)
  m.setYoutubeSearchForTests(async () => [wrong]);
  assert.equal(
    await m.searchYoutubeTrack("Billie Eilish Lovely", {
      expectedTitle: "Lovely",
      expectedArtist: "Billie Eilish",
    }),
    null
  );

  const wrongDuration = { ...right, id: "wrong_duration", duration: 320_000 };
  m.setYoutubeSearchForTests(async () => [wrongDuration]);
  assert.equal(
    await m.searchYoutubeTrack("Billie Eilish Lovely", {
      expectedTitle: "Lovely",
      expectedArtist: "Billie Eilish",
      expectedDurationSec: 200,
    }),
    null,
    "ویدیوی هم‌عنوان با اختلاف بیش از ۴۵ ثانیه باید رد شود"
  );

  m.setYoutubeSearchForTests(async () => [wrongDuration, right]);
  const durationMatched = await m.searchYoutubeTrack("Billie Eilish Lovely", {
    expectedTitle: "Lovely",
    expectedArtist: "Billie Eilish",
    expectedDurationSec: 200,
  });
  assert.equal(durationMatched?.youtubeId, "right1");

  const neutralDuration = { ...right, id: "neutral_duration", duration: 220_000 };
  const closeDuration = { ...right, id: "close_duration", duration: 205_000 };
  m.setYoutubeSearchForTests(async () => [neutralDuration, closeDuration]);
  const closePreferred = await m.searchYoutubeTrack("Billie Eilish Lovely", {
    expectedTitle: "Lovely",
    expectedArtist: "Billie Eilish",
    expectedDurationSec: 200,
  });
  assert.equal(closePreferred?.youtubeId, "close_duration", "within 5s gets the strongest +45 duration bonus");

  const relativeBoundary = { ...right, id: "relative_boundary", duration: 100_000 };
  const relativeOutside = { ...right, id: "relative_outside", duration: 101_000 };
  m.setYoutubeSearchForTests(async () => [relativeBoundary]);
  assert.ok(await m.searchYoutubeTrack("Billie Eilish Lovely", {
    expectedTitle: "Lovely",
    expectedArtist: "Billie Eilish",
    expectedDurationSec: 80,
  }), "exactly 25% duration difference should be allowed");
  m.setYoutubeSearchForTests(async () => [relativeOutside]);
  assert.equal(await m.searchYoutubeTrack("Billie Eilish Lovely", {
    expectedTitle: "Lovely",
    expectedArtist: "Billie Eilish",
    expectedDurationSec: 80,
  }), null, "duration differences beyond 25% must be rejected");
  m.setYoutubeSearchForTests(null);
});

await test("spotify-first pipeline: متن «آهنگ + خواننده» از اسپاتیفای شناسایی می‌شود", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);

  // کشِ آهنگ درست (Lovely) از قبل موجود است؛ یوتیوب آهنگ اشتباهِ هم‌خواننده را برمی‌گرداند
  await m.saveMusicCache(
    {
      cacheKey: m.buildTrackCacheKey("Billie Eilish", "lovely", undefined, "sp_lovely"),
      title: "lovely",
      artist: "Billie Eilish",
      spotifyId: "sp_lovely",
      source: "soundcloud",
      telegramFileId: "tg_lovely_spotify_first",
      durationSec: 200,
    },
    undefined
  );

  m.setProviderFetchForTests(async (url) => {
    const u = String(url);
    if (u.includes("open.spotify.com/get_access_token")) {
      return new Response(
        JSON.stringify({
          accessToken: "tok123",
          accessTokenExpirationTimestampMs: Date.now() + 3600_000,
        }),
        { status: 200 }
      );
    }
    if (u.includes("api.spotify.com/v1/search")) {
      return new Response(
        JSON.stringify({
          tracks: {
            items: [
              {
                id: "sp_happier",
                name: "Happier Than Ever",
                artists: [{ name: "Billie Eilish" }],
                duration_ms: 300000,
                popularity: 95,
                album: { images: [{ url: "https://i.scdn.co/image/happier" }] },
                external_urls: { spotify: "https://open.spotify.com/track/sp_happier" },
              },
              {
                id: "sp_lovely",
                name: "lovely (with Khalid)",
                artists: [{ name: "Billie Eilish" }, { name: "Khalid" }],
                duration_ms: 200000,
                popularity: 85,
                album: { images: [{ url: "https://i.scdn.co/image/lovely" }] },
                external_urls: { spotify: "https://open.spotify.com/track/sp_lovely" },
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("nope", { status: 404 });
  });
  m.setYoutubeSearchForTests(async () => [
    {
      id: "wrong1",
      title: "Billie Eilish - Happier Than Ever (Official Audio)",
      url: "https://www.youtube.com/watch?v=wrong1",
      duration: 300_000,
      live: false,
      shorts: false,
      views: 999999,
      channel: { name: "Billie Eilish", verified: true },
      music: [{ title: "Happier Than Ever", artist: "Billie Eilish" }],
    },
  ]);

  const res = await m.resolveMusicFromText("Lovely Billie Eilish");
  assert.equal(res.kind, "cache-hit");
  assert.equal(res.entry.title, "lovely");
  assert.equal(res.entry.telegramFileId, "tg_lovely_spotify_first");

  // A specific title cannot fall back to another hit by the same artist.
  m.setProviderFetchForTests(async () => new Response("nope", { status: 404 }));
  const miss = await m.resolveMusicFromText("Billie Eilish - Lovely", { bypassCache: true });
  assert.equal(miss.kind, "not-found");

  m.setProviderFetchForTests(null);
  m.setYoutubeSearchForTests(null);
  m.setRedisForTests(undefined);
  m.setDbForTests(null);
});

await test("Canvas: validated protobuf, errors, size limit and singleflight", async () => {
  const id = "4cOdK2wGLETKBW3PvgPWqT";
  const enc = n => { const out = []; do { let b = n % 128; n = Math.floor(n / 128); out.push(b | (n ? 128 : 0)); } while (n); return Buffer.from(out); };
  const field = (n, value) => { const b = Buffer.from(value); return Buffer.concat([enc(n * 8 + 2), enc(b.length), b]); };
  const canvas = (url, trackId = id) => field(1, Buffer.concat([field(2, url), field(5, `spotify:track:${trackId}`)]));
  const proto = bytes => new Response(bytes, { headers: { "content-type": "application/protobuf" } });
  let calls = 0, response = () => proto(canvas("https://canvaz.scdn.co/upload/test.mp4"));
  m.resetSpotifyCanvasForTests();
  m.setProviderFetchForTests(async (url, init) => {
    if (String(url).includes("get_access_token")) return Response.json({ accessToken: "test", accessTokenExpirationTimestampMs: Date.now() + 600000 });
    calls++; assert.equal(init.method, "POST");
    assert.ok(Buffer.from(init.body).includes(Buffer.from(`spotify:track:${id}`)));
    return response();
  });
  try {
    const pair = await Promise.all([m.fetchSpotifyTrackCanvas(id), m.fetchSpotifyTrackCanvas(id)]);
    assert.equal(calls, 1); assert.deepEqual(pair[0], { kind: "found", mediaType: "video", url: "https://canvaz.scdn.co/upload/test.mp4" });
    response = () => new Response("<html>error</html>", { headers: { "content-type": "text/html" } });
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).reason, "bad-content-type");
    response = () => new Response("{}", { headers: { "content-type": "application/json" } });
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).reason, "bad-content-type");
    response = () => proto(canvas("https://evil.example/test.mp4"));
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).reason, "url-rejected");
    response = () => proto(canvas("https://canvaz.scdn.co/test.jpg"));
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).reason, "unsupported-media-type");
    response = () => proto(canvas("https://canvaz.scdn.co/test.mp4", "1234567890123456789012"));
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).reason, "uri-mismatch");
    response = () => proto(Buffer.alloc(0));
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).kind, "not-found");
    response = () => new Response(null, { status: 204 });
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).kind, "not-found");
    let cancelled = false;
    response = () => new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(140000)); }, cancel() { cancelled = true; } }), { headers: { "content-type": "application/protobuf" } });
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).reason, "payload-too-large"); assert.equal(cancelled, true);
    response = () => new Response("", { status: 403 });
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).reason, "http-403");
    assert.equal((await m.fetchSpotifyTrackCanvas(id)).reason, "cooldown");
    assert.equal((await m.fetchSpotifyTrackCanvas("bad")).reason, "invalid-track-id");
  } finally { m.setProviderFetchForTests(null); m.resetSpotifyCanvasForTests(); }
});

await test("Canvas 401 refresh retries once and shares token requests", async () => {
  const id = "4cOdK2wGLETKBW3PvgPWqT";
  let tokenCalls = 0, canvasCalls = 0;
  m.resetSpotifyCanvasForTests();
  m.setProviderFetchForTests(async (url) => {
    if (String(url).includes("get_access_token")) { tokenCalls++; return Response.json({ accessToken: `token-${tokenCalls}`, accessTokenExpirationTimestampMs: Date.now() + 600000 }); }
    canvasCalls++; return canvasCalls === 1 ? new Response(null, { status: 401 }) : new Response(null, { status: 204 });
  });
  try {
    const result = await Promise.all([m.fetchSpotifyTrackCanvas(id), m.fetchSpotifyTrackCanvas("1234567890123456789012")]);
    assert.ok(result.every(item => item.kind === "not-found"));
    assert.equal(tokenCalls, 2);
    assert.equal(canvasCalls, 3);
  } finally { m.setProviderFetchForTests(null); m.resetSpotifyCanvasForTests(); }
});

await test("Canvas falls back to web-player token after legacy 403", async () => {
  const ids = ["4cOdK2wGLETKBW3PvgPWqT", "1234567890123456789012"];
  let legacy = 0, web = 0, canvases = 0;
  m.resetSpotifyCanvasForTests();
  m.setProviderFetchForTests(async (url, init) => {
    if (url.includes("get_access_token")) { legacy++; return new Response(null, { status: 403 }); }
    if (url.includes("server-time")) return Response.json({ serverTime: Math.floor(Date.now() / 1000) });
    if (url.includes("/api/token?")) {
      web++;
      const params = new URL(url).searchParams;
      assert.equal(params.get("totpVer"), "61");
      assert.match(params.get("totp"), /^\d{6}$/);
      assert.match(params.get("totpServer"), /^\d{6}$/);
      assert.equal(init.redirect, "error");
      return Response.json({ accessToken: "web-test", accessTokenExpirationTimestampMs: Date.now() + 600000 });
    }
    canvases++; assert.equal(init.headers.Authorization, "Bearer web-test");
    return new Response(null, { status: 204 });
  });
  try {
    const results = await Promise.all(ids.map(id => m.fetchSpotifyTrackCanvas(id)));
    assert.ok(results.every(result => result.kind === "not-found"));
    assert.equal(legacy, 1); assert.equal(web, 1); assert.equal(canvases, 2);
    assert.equal((await m.fetchSpotifyTrackCanvas(ids[0])).kind, "not-found");
    assert.equal(legacy, 1); assert.equal(web, 1);
  } finally { m.setProviderFetchForTests(null); m.resetSpotifyCanvasForTests(); }
});

await test("Canvas web-token denial reports its own status without posting Canvas", async () => {
  let posts = 0;
  m.resetSpotifyCanvasForTests();
  m.setProviderFetchForTests(async url => {
    if (url.includes("get_access_token")) return new Response(null, { status: 403 });
    if (url.includes("server-time")) throw new Error("unavailable");
    if (url.includes("/api/token?")) return new Response(null, { status: 403 });
    posts++; return new Response(null, { status: 204 });
  });
  try {
    const result = await m.fetchSpotifyTrackCanvas("4cOdK2wGLETKBW3PvgPWqT");
    assert.equal(result.stage, "token"); assert.equal(result.reason, "web-token-http-error");
    assert.equal(result.httpStatus, 403); assert.equal(posts, 0);
    assert.equal((await m.fetchSpotifyTrackCanvas("1234567890123456789012")).reason, "cooldown");
  } finally { m.setProviderFetchForTests(null); m.resetSpotifyCanvasForTests(); }
});

await test("Canvas cache: remaining TTL, negative entries and old records", async () => {
  const id = "4cOdK2wGLETKBW3PvgPWqT", key = `music:canvas:spotify:${id}`;
  const db = createMockDb(), redis = createMockRedis();
  m.setDbForTests(db); m.setRedisForTests(redis);
  try {
    await m.saveSpotifyCanvasFile(id, { kind: "video", fileId: "tg_video" }, 864000);
    redis.store.delete(key);
    const result = await m.lookupSpotifyCanvasFile(id);
    assert.equal(result?.kind, "video"); assert.equal(result?.fileId, "tg_video");
    assert.ok(redis.expirations.get(key) <= 864000 && redis.expirations.get(key) >= 863998);
    const record = db.cacheRows.get(key);
    record.data.expiresAt = Date.now() - 1000;
    redis.store.delete(key);
    assert.equal(await m.lookupSpotifyCanvasFile(id), null);
    assert.equal(redis.store.has(key), false);
    record.data = { fileId: "old_animation" };
    record.updated_at = new Date(Date.now() - 80 * 24 * 60 * 60 * 1000);
    assert.equal((await m.lookupSpotifyCanvasFile(id))?.fileId, "old_animation");
    assert.ok(redis.expirations.get(key) <= 10 * 86400 && redis.expirations.get(key) >= 10 * 86400 - 3);
    await m.saveSpotifyCanvasFile(id, { kind: "not-found" });
    assert.equal((await m.lookupSpotifyCanvasFile(id))?.kind, "not-found");
    assert.equal(redis.expirations.get(key), 21600);
    await m.invalidateSpotifyCanvasFile(id);
    assert.equal(await m.lookupSpotifyCanvasFile(id), null);
  } finally { m.setDbForTests(null); m.setRedisForTests(undefined); }
});

await test("Artist info: blocked Spotify token falls back to Deezer and caches briefly", async () => {
  const id = "4cOdK2wGLETKBW3PvgPWqT";
  const otherId = "1234567890123456789012";
  m.resetSpotifyCanvasForTests();
  m.resetSpotifyArtistInfoCacheForTests();
  let legacy = 0, web = 0, embed = 0, deezer = 0;
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://open.spotify.com/get_access_token") {
      legacy++;
      // Shape of the production failure: WAF/CDN HTML page, never a JSON error.
      return new Response("<html><head><title>Access Denied</title></head><body>Access Denied</body></html>", {
        status: 403,
        headers: { "content-type": "text/html; charset=utf-8", server: "envoy", "cf-ray": "9d1f2e3a4b5c-FRA" },
      });
    }
    if (url.includes("api/server-time")) return new Response(null, { status: 403 });
    if (url.includes("/api/token?")) { web++; return new Response(null, { status: 403 }); }
    if (url === `https://open.spotify.com/embed/track/${id}`) {
      embed++;
      return new Response(
        `<html><head><meta property="og:title" content="Never Gonna Give You Up - song and lyrics by Rick Astley | Spotify" /></head>`
        + `<body><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"state":{"data":{"entity":{"name":"Never Gonna Give You Up","artists":[{"name":"Rick Astley"}]}}}}}}</script></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (url.startsWith("https://api.deezer.com/search/artist")) {
      deezer++;
      assert.match(url, /q=Rick%20Astley/);
      return Response.json({
        data: [
          {
            name: "Rick Astley",
            nb_fan: 1234567,
            picture_xl: "https://e-cdns-images.dzcdn.net/images/artist/test/1000x1000-000000-80-0-0.jpg",
          },
          { name: "Totally Different", nb_fan: 5 },
        ],
      });
    }
    if (url.startsWith("https://api.spotify.com/")) throw new Error("Spotify API must not be called without a token");
    throw new Error("unexpected url: " + url);
  });
  try {
    const artist = await m.fetchSpotifyArtistInfoForTrack(id);
    assert.equal(artist?.name, "Rick Astley");
    assert.equal(artist?.followers, 1234567);
    assert.equal(artist?.source, "deezer");
    assert.equal(artist?.spotifyUrl, "https://open.spotify.com/search/Rick%20Astley");
    assert.equal(artist?.imageUrl, "https://e-cdns-images.dzcdn.net/images/artist/test/1000x1000-000000-80-0-0.jpg");
    assert.deepEqual(artist?.genres, []);
    assert.equal(legacy, 1); assert.equal(web, 1); assert.equal(embed, 1); assert.equal(deezer, 1);

    // Success is cached: a second click must not touch any provider again.
    const again = await m.fetchSpotifyArtistInfoForTrack(id);
    assert.equal(again?.name, "Rick Astley");
    assert.equal(legacy, 1); assert.equal(embed, 1); assert.equal(deezer, 1);

    // A denied token endpoint is negative-cached and "no data" stays short-lived.
    const none = await m.fetchSpotifyArtistInfoForTrack(otherId);
    assert.equal(none, null);
    assert.equal(legacy, 1, "denied token endpoint must be negative-cached, not hammered");
    const noneAgain = await m.fetchSpotifyArtistInfoForTrack(otherId);
    assert.equal(noneAgain, null);
    assert.equal(legacy, 1);
    assert.equal(embed, 1, "cached failure must short-circuit the public fallback too");
  } finally { m.setProviderFetchForTests(null); m.resetSpotifyArtistInfoCacheForTests(); m.resetSpotifyCanvasForTests(); }
});

await test("Artist info: Spotify success path is cached for repeat clicks", async () => {
  const id = "4cOdK2wGLETKBW3PvgPWqT";
  m.resetSpotifyCanvasForTests();
  m.resetSpotifyArtistInfoCacheForTests();
  let tokens = 0, profile = 0;
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://open.spotify.com/get_access_token") {
      tokens++;
      return Response.json({ accessToken: "spotify-test-token", accessTokenExpirationTimestampMs: Date.now() + 600000 });
    }
    if (url === `https://api.spotify.com/v1/tracks/${id}`) {
      return Response.json({ artists: [{ id: "artistRickAstley123456", name: "Rick Astley" }] });
    }
    if (url === "https://api.spotify.com/v1/artists/artistRickAstley123456") {
      profile++;
      return Response.json({
        name: "Rick Astley",
        followers: { total: 42 },
        genres: ["pop"],
        popularity: 84,
        images: [{ url: "https://i.scdn.co/image/artist-test" }],
        external_urls: { spotify: "https://open.spotify.com/artist/artistRickAstley123456" },
      });
    }
    throw new Error("unexpected url: " + url);
  });
  try {
    const first = await m.fetchSpotifyArtistInfoForTrack(id);
    assert.equal(first?.source, "spotify");
    assert.equal(first?.followers, 42);
    assert.deepEqual(first?.genres, ["pop"]);
    assert.equal(first?.spotifyUrl, "https://open.spotify.com/artist/artistRickAstley123456");
    assert.equal(first?.imageUrl, "https://i.scdn.co/image/artist-test");
    const second = await m.fetchSpotifyArtistInfoForTrack(id);
    assert.equal(second?.name, "Rick Astley");
    assert.equal(tokens, 1);
    assert.equal(profile, 1);
  } finally { m.setProviderFetchForTests(null); m.resetSpotifyArtistInfoCacheForTests(); m.resetSpotifyCanvasForTests(); }
});

await test("M4A fails closed when ffprobe is missing or cannot actually execute", async () => {
  const ffmpeg = createRequire(import.meta.url)("@ffmpeg-installer/ffmpeg").path;
  const input = join(dir, "no-probe-input.m4a");
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", input]);
  const bytes = await readFile(input);
  try {
    m.setFfmpegBinariesForTests({ ffprobe: null });
    await assert.rejects(m.tagNonMp3Audio(bytes, "m4a", { title: "Title", artist: "Artist" }), /ffprobe unavailable/);
    m.setFfmpegBinariesForTests({ ffprobe: join(dir, "does-not-exist") });
    await assert.rejects(m.tagNonMp3Audio(bytes, "m4a", { title: "Title", artist: "Artist" }), /spawn_not_found/);
    m.setFfmpegBinariesForTests({ ffprobe: "/bin/false" });
    await assert.rejects(m.tagNonMp3Audio(bytes, "m4a", { title: "Title", artist: "Artist" }));
  } finally { m.setFfmpegBinariesForTests(null); }
});

await test("M4A delivery keeps the pristine original when tagging tools are unavailable", async () => {
  const ffmpeg = createRequire(import.meta.url)("@ffmpeg-installer/ffmpeg").path;
  const input = join(dir, "untagged-fallback.m4a");
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", "-metadata", "album=Fallback test", input]);
  const bytes = await readFile(input);
  // Failures that say something about the file itself keep failing closed through the wrapper.
  await assert.rejects(m.tagNonMp3AudioOrKeepOriginal(Buffer.from("not an m4a"), "m4a", { title: "Title", artist: "Artist" }));
  try {
    m.setFfmpegBinariesForTests({ ffprobe: null });
    await assert.rejects(
      m.tagNonMp3Audio(bytes, "m4a", { title: "Title", artist: "Artist" }),
      (err) => err instanceof m.AudioTagToolUnavailableError && /ffprobe unavailable/.test(err.message)
    );
    const kept = await m.tagNonMp3AudioOrKeepOriginal(bytes, "m4a", { title: "Title", artist: "Artist" }, undefined, "jiosaavn");
    assert.equal(kept, bytes, "tool unavailability must deliver the untouched provider buffer");
    m.setFfmpegBinariesForTests({ ffprobe: join(dir, "does-not-exist") });
    const keptSpawn = await m.tagNonMp3AudioOrKeepOriginal(bytes, "m4a", { title: "Title", artist: "Artist" }, undefined, "soundcloud");
    assert.equal(keptSpawn, bytes, "spawn failures are tool unavailability too");
  } finally { m.setFfmpegBinariesForTests(null); }
  const tagged = await m.tagNonMp3AudioOrKeepOriginal(bytes, "m4a", { title: "Title", artist: "Artist" });
  assert.notEqual(tagged, bytes, "with working tools the wrapper still tags");
});

await test("SaveTube retries a transient network error once and resolves successfully", async () => {
  let attempts = 0;
  const secret = Buffer.from("C5D58EF67A7584E4A29F6C35BBC4EB12", "hex");
  const iv = Buffer.alloc(16, 1);
  const cipher = createCipheriv("aes-128-cbc", secret, iv);
  const data = Buffer.concat([iv, cipher.update(JSON.stringify({ key: "test-key" })), cipher.final()]).toString("base64");
  m.setProviderFetchForTests(async (url) => {
    if (url.includes("random-cdn")) {
      if (++attempts === 1) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
      return Response.json({ cdn: "cdn51.savetube.su" });
    }
    if (url.endsWith("/v2/info")) return Response.json({ data });
    return Response.json({ data: { downloadUrl: "https://example.com/clip.mp4" } });
  });
  try {
    const result = await m.fetchSaveTubeVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    assert.equal(attempts, 2);
    assert.equal(result, "https://example.com/clip.mp4");
  } finally { m.setProviderFetchForTests(null); }
});

await test("M4A drops unsupported source atoms and verifies complete output metadata", async () => {
  const ffmpeg = createRequire(import.meta.url)("@ffmpeg-installer/ffmpeg").path;
  const ffprobe = createRequire(import.meta.url)("ffprobe-static").path;
  const path = join(dir, "custom-metadata.m4a");
  await assert.rejects(m.tagNonMp3Audio(Buffer.from("not an m4a"), "m4a", { title: "Title", artist: "Artist" }));
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", "-movflags", "use_metadata_tags", "-metadata", "customfield=valuable", path]);
  const original = await readFile(path);
  const delivered = await m.tagNonMp3AudioOrKeepOriginal(original, "m4a", { title: "Artist - Title", artist: "Artist", releaseDate: "2015-06-01" }, undefined, "soundcloud");
  assert.notEqual(delivered, original, "successful retagging must upload a new output buffer");
  const outputPath = join(dir, "custom-metadata-output.m4a");
  await writeFile(outputPath, delivered);
  const output = JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", "format_tags", "-of", "json", outputPath], { encoding: "utf8" }));
  assert.equal(output.format.tags.title, "Title", "artist must not be embedded into title");
  assert.equal(output.format.tags.artist, "Artist");
  assert.equal(output.format.tags.album, "Title");
  assert.equal(output.format.tags.album_artist, "Artist");
  assert.equal(output.format.tags.date, "2015");
  assert.equal(output.format.tags.track, "1");
});

await test("SaveTube DNS and TLS failures are classified and bounded", async () => {
  const logs = [];
  const warn = console.warn;
  console.warn = (...args) => logs.push(args);
  try {
    for (const [code, expected] of [["ENOTFOUND", "dns"], ["CERT_HAS_EXPIRED", "tls"]]) {
      let attempts = 0;
      m.setProviderFetchForTests(async () => {
        attempts++;
        throw Object.assign(new TypeError("fetch failed"), { cause: { code } });
      });
      assert.equal(await m.fetchSaveTubeVideoUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), null);
      assert.equal(attempts, 2, "one random lookup and one fallback CDN; no retries for permanent failures");
      assert.ok(logs.some(args => args[1]?.type === expected && args[1]?.code === code));
    }
  } finally { console.warn = warn; m.setProviderFetchForTests(null); }
});

await test("M4A uses a genuinely executable independent FFprobe after primary spawn failure", async () => {
  const ffmpeg = createRequire(import.meta.url)("@ffmpeg-installer/ffmpeg").path;
  const backup = join(root, "node_modules/ffprobe-static/bin/linux/x64/ffprobe");
  assert.match(execFileSync(backup, ["-version"], { encoding: "utf8" }), /ffprobe version/);
  const input = join(dir, "backup-input.m4a");
  const broken = join(dir, "unrunnable-primary");
  await writeFile(broken, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]), { mode: 0o755 });
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", "-metadata", "album=Backup test", input]);
  const previous = process.env.FFPROBE_PATH;
  process.env.FFPROBE_PATH = broken;
  try {
    const result = await m.tagNonMp3Audio(await readFile(input), "m4a", { title: "Track", artist: "Artist" });
    const output = join(dir, "backup-output.m4a");
    await writeFile(output, result);
    const actual = JSON.parse(execFileSync(backup, ["-v", "error", "-show_format", "-of", "json", output], { encoding: "utf8" }));
    assert.equal(actual.format.tags.album, "Track");
    assert.equal(actual.format.tags.album_artist, "Artist");
    assert.equal(actual.format.tags.track, "1");
    assert.equal(actual.format.tags.title, "Track");
  } finally {
    if (previous === undefined) delete process.env.FFPROBE_PATH; else process.env.FFPROBE_PATH = previous;
  }
});

await test("SoundCloud can source audio without extracting it from an ordinary YouTube video", async () => {
  m.setProviderFetchForTests(async (url) => {
    if (/savetube/.test(url)) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    if (url === "https://m.soundcloud.com") return new Response('{"clientId":"scClient1234567890abcdef"}');
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) return Response.json({ collection: [{
      id: 2, title: "Daft Punk - Instant Crush", duration: 337000, full_duration: 337000,
      policy: "ALLOW", streamable: true, user: { username: "Daft Punk" },
      media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/prog1", format: { protocol: "progressive", mime_type: "audio/mpeg" } }] },
    }] });
    if (url.startsWith("https://api-v2.soundcloud.com/media/prog1")) return Response.json({ url: "https://cf-media.sndcdn.com/song.mp3" });
    return new Response("not found", { status: 404 });
  });
  try {
    const result = await m.sourceMp3ForTrack({
      artist: "Daft Punk", title: "Instant Crush", durationSec: 337, cacheKey: "track:yt:dQw4w9WgXcQ",
      identifiedBy: "youtube", confidence: "high", youtubeUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    }, {});
    assert.equal(result?.mp3.source, "soundcloud");
  } finally { m.setProviderFetchForTests(null); }
});


await test("Shazam media never invokes ordinary YouTube video-to-audio providers", async () => {
  const requestedUrls = [];
  m.setProviderFetchForTests(async (url) => {
    requestedUrls.push(String(url));
    return new Response("not found", { status: 404 });
  });
  try {
    const result = await m.sourceMp3ForTrack({
      artist: "DANZO & Ell3ven", title: "Babydoll", identifiedBy: "shazam", confidence: "high", cacheKey: "track:shazam:babydoll",
      youtubeUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    }, {});
    assert.equal(result, null);
    assert.equal(requestedUrls.some((url) => /savetube|cnvmp3|pipedapi|youtube\.com\/youtubei/i.test(url)), false);
    assert.equal(requestedUrls.some((url) => /saavn/i.test(url)), false);
  } finally { m.setProviderFetchForTests(null); }
});

// ---------- تطبیق سخت‌گیرانهٔ هویت (MUSIC_MATCH_STRICT) ----------
{
  const withEnv = async (env, fn) => {
    const saved = {};
    for (const [key, value] of Object.entries(env)) {
      saved[key] = process.env[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    try {
      return await fn();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  };

  await test("Phase 2 strict: گیت مدت ۱۵s/۱۰٪ — 0/12/14 قبول، 16/25/35 رد (فقط on+strict)", async () => {
    const expected = { artist: "Daft Punk", title: "Instant Crush", durationSec: 337 };
    const candAt = (diff) => ({ artist: "Daft Punk", title: "Instant Crush", durationSec: 337 + diff });
    const cases = [[0, true], [12, true], [14, true], [16, false], [25, false], [35, false]];

    await withEnv({ MUSIC_MATCH_STRICT: "1" }, async () => {
      for (const [diff, shouldPass] of cases) {
        assert.equal(m.matchesRequestedTrack(candAt(diff), expected), shouldPass, `strict diff=+${diff}s`);
      }
      // برای آهنگ کوتاه سقف ۱۰٪ زیر ۱۵ثانیه می‌نشیند (۱۲s > ۱۰٪×۱۰۰s)
      assert.equal(
        m.matchesRequestedTrack(
          { artist: "Daft Punk", title: "Instant Crush", durationSec: 112 },
          { artist: "Daft Punk", title: "Instant Crush", durationSec: 100 }
        ),
        false,
        "10% ratio must bind for short songs"
      );
    });

    // on بدون strict → رفتار قدیمی ۳۰ثانیه/۲۰٪ (16 و 25 قبول، 35 رد)
    await withEnv({ MUSIC_MATCH_STRICT: undefined }, async () => {
      for (const [diff] of cases) {
        assert.equal(m.matchesRequestedTrack(candAt(diff), expected), diff <= 30, `legacy(on) diff=+${diff}s`);
      }
    });

  });

  await test("Phase 2 strict: گیت variant در scoreCandidate و جریمه‌های −۶۰/−۳۰", async () => {
    const mkVideo = (title, durationMs) => ({
      id: "vid1", title, url: "https://www.youtube.com/watch?v=vid1",
      duration: durationMs, live: false, shorts: false, views: 1000,
    });
    const expected = { titleTokens: ["instant", "crush"], artistTokens: ["daft", "punk"], expectedDurationSec: 337 };
    const query = "daft punk instant crush";

    await withEnv({ MUSIC_MATCH_STRICT: "1" }, async () => {
      const rejected = m.scoreCandidate(mkVideo("Daft Punk - Instant Crush (Remix)", 337_000), query, expected);
      assert.equal(rejected.rejectionReason, "variant_not_requested", "unrequested remix must be gated in strict");
      assert.ok(rejected.score <= -5000);
      const requested = m.scoreCandidate(mkVideo("Daft Punk - Instant Crush (Remix)", 337_000), `${query} remix`, expected);
      assert.notEqual(requested.rejectionReason, "variant_not_requested", "a requested remix must not be gated");
    });

    await withEnv({ MUSIC_MATCH_STRICT: undefined }, async () => {
      const penalized = m.scoreCandidate(mkVideo("Daft Punk - Instant Crush (Remix)", 337_000), query, expected);
      assert.equal(penalized.rejectionReason, null, "without strict a remix is only penalized, not rejected");
      assert.ok(penalized.score > -5000);

      // جریمه‌های مدت: قدیمی −25/۰ در برابر strict −60/−30 (تفاضل دقیق −35 و −30)
      const base40 = m.scoreCandidate(mkVideo("Daft Punk - Instant Crush", 377_000), query, expected).score;
      const base20 = m.scoreCandidate(mkVideo("Daft Punk - Instant Crush", 357_000), query, expected).score;
      await withEnv({ MUSIC_MATCH_STRICT: "1" }, async () => {
        const strict40 = m.scoreCandidate(mkVideo("Daft Punk - Instant Crush", 377_000), query, expected).score;
        const strict20 = m.scoreCandidate(mkVideo("Daft Punk - Instant Crush", 357_000), query, expected).score;
        assert.equal(strict40, base40 - 35, "diff>30: -60 instead of -25");
        assert.equal(strict20, base20 - 30, "15<diff<=30: -30 instead of 0");
      });
    });
  });
}

// ---------- خط Quality فقط از سنجش فایل نهایی ----------
await test("کپشن: خط Quality فقط با نتیجهٔ سنجش فایل نهایی، و ذکر منبع CC", async () => {
  const meta = { artist: "Daft Punk", title: "Instant Crush", releaseDate: "2011-06-14" };
  assert.equal(
    m.buildMusicCaptionHtml(meta),
    "<b>Artist : Daft Punk\nTrack : Instant Crush\n\nRelease date: 2011-06-14</b>",
    "بدون سنجش، هیچ ادعایی دربارهٔ کیفیت نیست"
  );
  const quality = { codec: "MP3", kbps: 320, constantBitrate: true, origin: "lossless", masterCodec: "FLAC" };
  assert.equal(
    m.buildMusicCaptionHtml({ ...meta, quality, attribution: "Jamendo · CC BY-SA <3.0>" }),
    "<b>Artist : Daft Punk\nTrack : Instant Crush\nQuality : MP3 320kbps (از FLAC)\nSource : Jamendo · CC BY-SA &lt;3.0&gt;\n\nRelease date: 2011-06-14</b>"
  );
});

await test("ویرایش کپشن کاور: دکمه‌ها می‌مانند، کاور متنی با editMessageText، خطا بی‌اثر", async () => {
  const calls = [];
  const record = (method) => async (chatId, messageId, ...rest) => { calls.push({ method, chatId, messageId, rest }); };
  const ctx = { chat: { id: 42 }, api: { editMessageCaption: record("caption"), editMessageText: record("text") } };
  const meta = { artist: "X", title: "Y", quality: { codec: "AAC", kbps: 160, constantBitrate: false, origin: "unverified" } };
  const replyMarkup = { inline_keyboard: [[{ text: "دانلود", callback_data: "x" }]] };

  await m.updateCoverCaption(ctx, { messageId: 777, replyMarkup }, meta);
  assert.equal(calls[0].method, "caption");
  assert.deepEqual([calls[0].chatId, calls[0].messageId], [42, 777]);
  assert.match(calls[0].rest[0].caption, /Quality : AAC/);
  assert.equal(calls[0].rest[0].parse_mode, "HTML");
  assert.deepEqual(calls[0].rest[0].reply_markup, replyMarkup, "editing without reply_markup would strip the card's buttons");

  await m.updateCoverCaption(ctx, { messageId: 778, isText: true }, meta);
  assert.equal(calls[1].method, "text");
  assert.match(calls[1].rest[0], /Quality : AAC/);

  await m.updateCoverCaption({ chat: { id: 42 }, api: { editMessageCaption: async () => { throw new Error("network down"); } } }, { messageId: 779 }, meta);
  await m.updateCoverCaption({ api: ctx.api }, { messageId: 780 }, meta);
  assert.equal(calls.length, 2, "no chat = no edit");
});

// ---------- Music diagnostics structured logging ----------
await test("Music diagnostics: request scope emits correlated JSON lines for resolution", async () => {
  const lines = [];
  const capture = (level) => (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]);
        if (parsed && typeof parsed.event === "string") {
          lines.push({ level, parsed });
          return;
        }
      } catch { /* fall through */ }
    }
    // Keep unrelated console output quiet during this test.
  };
  const orig = { info: console.info, warn: console.warn, error: console.error };
  console.info = capture("info");
  console.warn = capture("warn");
  console.error = capture("error");
  try {
    m.setDbForTests(createMockDb());
    m.setRedisForTests(createMockRedis());
    m.setProviderFetchForTests(async (url) => {
      if (url.includes("itunes.apple.com") || url.includes("api.deezer.com")) {
        return Response.json({});
      }
      if (url.includes("api.spotify.com")) {
        return Response.json({ tracks: { items: [] } });
      }
      if (url.includes("soundcloud")) return new Response("denied", { status: 403 });
      return new Response("not found", { status: 404 });
    });
    m.setPersianFetchForTests?.(async () => new Response("nope", { status: 404 }));
    m.setYoutubeSearchForTests?.(async () => []);

    const resolution = await m.resolveMusicFromText("diagnostic correlation query");
    assert.equal(resolution.kind, "not-found");
    const musicLines = lines.map((line) => line.parsed);
    assert.ok(musicLines.length > 0, "expected structured music log lines");
    assert.ok(
      musicLines.some((line) => line.event === "music_resolve" && line.stage === "resolve_result"),
      "resolution must end with a music_resolve result event"
    );
    const requestIds = new Set(musicLines.map((line) => line.correlationId).filter(Boolean));
    assert.ok(requestIds.size >= 1, "every line carries a correlationId");
    assert.equal(requestIds.size, 1, "all events from one resolution share one correlationId");
    for (const line of musicLines) {
      assert.equal(typeof line.event, "string");
      assert.equal(typeof line.stage, "string");
      assert.equal(typeof line.status, "string");
      assert.ok(!Number.isNaN(Date.parse(line.timestamp)));
      assert.equal(typeof line.elapsedMs, "number");
    }
  } finally {
    Object.assign(console, orig);
    m.setProviderFetchForTests(null);
    m.setPersianFetchForTests?.(null);
    m.setYoutubeSearchForTests?.(null);
    m.setRedisForTests(null);
    m.setDbForTests(null);
  }
});

await test("Music diagnostics: provider outcomes aggregate attempts and never leak secrets", async () => {
  const lines = [];
  const orig = { info: console.info, warn: console.warn, error: console.error };
  const capture = () => (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]);
        if (parsed && typeof parsed.event === "string") lines.push(parsed);
      } catch { /* ignore */ }
    }
  };
  console.info = capture();
  console.warn = capture();
  console.error = capture();
  try {
    m.setProviderFetchForTests(async (url) => {
      if (String(url) === "https://m.soundcloud.com") return new Response('{"clientId":"scClient1234567890abcdef"}');
      throw Object.assign(new TypeError("fetch failed"), {
        cause: { code: "ECONNRESET", message: "raw upstream body with secret-token=abc123 https://internal.example/audio.mp3" },
      });
    });
    const result = await m.fetchSoundCloudMp3("Daft Punk", "Instant Crush", 337);
    assert.equal(result, null);
    const providerLine = lines.find((line) => line.event === "music_provider" && line.provider === "soundcloud" && line.resolver === "searchSoundCloudMp3");
    assert.ok(providerLine, "provider outcome event must be emitted");
    assert.equal(providerLine.status, "failure");
    assert.ok(Array.isArray(providerLine.attempts) && providerLine.attempts.length > 0);
    for (const attempt of providerLine.attempts) {
      assert.ok(!JSON.stringify(attempt).includes("secret-token"), "raw error text must not leak");
      assert.ok(!JSON.stringify(attempt).includes("internal.example"), "internal URL must not leak");
    }
    assert.ok(!JSON.stringify(providerLine).includes("secret-token"));
  } finally {
    Object.assign(console, orig);
    m.setProviderFetchForTests(null);
  }
});

await test("Music diagnostics: logging failures stay fail-open", async () => {
  const original = console.info;
  console.info = () => { throw new Error("sink exploded"); };
  try {
    const result = await m.resolveMusicFromText("   ");
    assert.equal(result.kind, "not-found");
  } finally {
    console.info = original;
  }
});

// ============================================================================
// آهنگ درست، بعد کیفیت — داده‌ها از مقایسهٔ واقعی ۳۰ آهنگ آمده‌اند
// ============================================================================

/** نتیجهٔ ساندکلاد؛ kbps بیت‌ریت‌های AAC موجود است */
const scItem = (title, uploader, durationSec, kbps = [160]) => {
  const id = m.hashMusicIdentifier(`${title}|${uploader}|${durationSec}`);
  return {
    id, title, duration: durationSec * 1000, full_duration: durationSec * 1000, policy: "ALLOW", streamable: true,
    track_authorization: "tok", user: { username: uploader },
    media: { transcodings: kbps.map((rate) => ({
      url: `https://api-v2.soundcloud.com/media/${id}/${rate}`, preset: `aac_${rate}k`, quality: "sq",
      format: { protocol: "hls", mime_type: 'audio/mp4; codecs="mp4a.40.2"' },
    })) },
  };
};

/** یک MP3 معتبر (فقط فریم‌های خالی) با بیت‌ریت و مدت دلخواه برای خواندن هدر از راه دور */
const mp3File = (kbps, durationSec) => {
  const index = { 128: 9, 320: 14 }[kbps];
  const frame = Buffer.alloc(Math.floor((144 * kbps * 1000) / 44100));
  frame.set([0xff, 0xfb, index << 4, 0x64]);
  return { head: Buffer.concat(Array.from({ length: 64 }, () => frame)), totalBytes: Math.round((durationSec * kbps * 1000) / 8) };
};
const rangeResponse = ({ head, totalBytes }) => new Response(head, {
  status: 206, headers: { "content-range": `bytes 0-${head.length - 1}/${totalBytes}`, "content-type": "audio/mpeg" },
});

/**
 * شبکهٔ ساختگی برای یک جستجو. search(q) نتیجهٔ ساندکلاد و post(q) پست سایت فارسی را می‌دهد؛
 * هر دو کوئری را ثبت می‌کنند تا معلوم شود چه متنی واقعاً جستجو شده است.
 */
async function withSongs({ youtube = [], search = () => [], post = () => null, page = () => {} }, work) {
  const soundCloudQueries = [], persianQueries = [];
  m.setRedisForTests(createMockRedis());
  m.setDbForTests(createMockDb());
  m.setYoutubeSearchForTests(async () => youtube);
  m.setProviderFetchForTests(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === "m.soundcloud.com") return new Response('{"clientId":"scClient1234567890abcdef"}');
    if (url.pathname === "/search/tracks") {
      soundCloudQueries.push(url.searchParams.get("q"));
      return Response.json({ collection: await search(url.searchParams.get("q")) });
    }
    if (url.pathname.startsWith("/media/")) return Response.json({ url: `https://cf-media.sndcdn.com${url.pathname}.m4a` });
    return new Response("not found", { status: 404 });
  });
  m.setPersianFetchForTests(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "dl.example.ir") {
      const [, kbps, seconds] = url.pathname.match(/-(\d+)-(\d+)s\.mp3$/);
      return rangeResponse(mp3File(Number(kbps), Number(seconds)));
    }
    const query = url.searchParams.get("s");
    if (query !== null) {
      persianQueries.push(query);
      const found = await post(query, url.hostname, init);
      return new Response(found ? `<article><h2><a href="/p/?t=${encodeURIComponent(JSON.stringify(found))}">${found.title}</a></h2></article>` : "");
    }
    const found = url.searchParams.get("t") && JSON.parse(url.searchParams.get("t"));
    if (found) await page(url.hostname, init);
    return found ? new Response(`<h1>${found.title}</h1><a href="https://dl.example.ir/${found.file}">دانلود با کیفیت 320</a>`) : new Response("", { status: 404 });
  });
  try {
    return await work({ soundCloudQueries, persianQueries });
  } finally {
    m.setYoutubeSearchForTests(null);
    m.setProviderFetchForTests(null);
    m.setPersianFetchForTests(null);
    m.setRedisForTests(undefined);
    m.setDbForTests(null);
  }
}
const ytVideo = (title, channel, durationSec, music) => ({
  id: `yt${m.hashMusicIdentifier(title)}`.slice(0, 11), title, url: `https://www.youtube.com/watch?v=${`yt${m.hashMusicIdentifier(title)}`.slice(0, 11)}`,
  duration: durationSec * 1000, live: false, shorts: false, views: 900_000, channel: { name: channel, verified: true }, ...(music && { music: [music] }),
});

await test("آهنگ ۷ (Coldplay): کاور ویولن رد می‌شود، حتی با بیت‌ریت بالاتر یا وقتی تنها نتیجه است", async () => {
  const violin = scItem("Mohit Jha - Viva la Vida Coldplay Original Violin impact ft. MJ", "Mohit Jha", 229, [256]);
  const original = scItem("Coldplay - Viva la Vida", "Coldplay", 247, [96, 160]);
  const youtube = [ytVideo("Coldplay - Viva La Vida (Official Video)", "Coldplay", 242, { title: "Viva La Vida", artist: "Coldplay" })];
  await withSongs({ youtube, search: () => [violin, original] }, async () => {
    const result = await m.resolveMusicFromText("Coldplay Viva La Vida", { bypassCache: true });
    assert.equal(result.kind, "sourced", JSON.stringify(result));
    assert.equal(result.mp3.durationSec, 247);
    assert.equal(result.mp3.kbps, 160, "بین دو استریمِ همان آهنگ، بیت‌ریت بالاتر");
    assert.equal(result.track.artist, "Coldplay");
  });
  await withSongs({ youtube, search: () => [violin] }, async () => {
    assert.equal((await m.resolveMusicFromText("Coldplay Viva La Vida", { bypassCache: true })).kind, "not-found");
  });
  await withSongs({ youtube, search: () => [violin] }, async () => {
    const asked = await m.resolveMusicFromText("Coldplay Viva La Vida violin", { bypassCache: true });
    assert.equal(asked.kind, "sourced", "اگر کاربر خودش ویولن خواسته باشد همان را می‌گیرد");
  });
});

await test("آهنگ ۱۷ (تقدیر): یوتیوب «سرنوشت» را بدهد هم آهنگِ متن کاربر می‌آید، نه «سرنوشت»", async () => {
  const wrong = scItem("شادمهر عقیلی - سرنوشت", "Shadmehr Fans", 241);
  const right = scItem("شادمهر عقیلی - تقدیر", "Vivid Nova Tv", 278);
  const youtube = [ytVideo("شادمهر عقیلی - سرنوشت", "Shadmehr Aghili", 241, { title: "سرنوشت", artist: "شادمهر عقیلی" })];
  await withSongs({ youtube, search: (q) => (q.includes("سرنوشت") ? [wrong] : [wrong, right]) }, async ({ soundCloudQueries }) => {
    const result = await m.resolveMusicFromText("شادمهر عقیلی تقدیر", { bypassCache: true });
    assert.equal(result.kind, "sourced", JSON.stringify(result));
    assert.equal(result.mp3.durationSec, 278);
    assert.match(result.track.title, /تقدیر/);
    assert.equal(result.track.youtubeId, undefined, "شناسهٔ ویدیوی «سرنوشت» روی «تقدیر» نمی‌نشیند");
    assert.equal(soundCloudQueries[0], "شادمهر عقیلی تقدیر", "اولین جستجو متن خود کاربر است");
  });
  await withSongs({ youtube, search: () => [wrong] }, async () => {
    assert.equal((await m.resolveMusicFromText("شادمهر عقیلی تقدیر", { bypassCache: true })).kind, "not-found", "«پیدا نشد» از آهنگ اشتباه بهتر است");
  });
});

await test("«کعبه» و «پوست شیر»: متن کاربر جستجو می‌شود، نه هویت دوزبانهٔ به‌هم‌ریخته", async () => {
  const cases = [
    {
      query: "معین کعبه", youtube: ytVideo("Moein - Kabeh معین ـ کعبه", "Moein", 330, { title: "Kabeh معین ـ کعبه", artist: "Moein" }),
      right: scItem("Moein - Kabeh | معین - کعبه", "Persian Classics", 332), wrong: [scItem("معین - همدم", "Moein", 330), scItem("معین زد - کعبه عشق (کاور)", "معین زد", 300, [256])],
    },
    {
      query: "ابی پوست شیر", youtube: ytVideo("Ebi - Pooste Shir ابی پوست شیر", "Ebi", 300, { title: "Pooste Shir ابی پوست شیر", artist: "Ebi" }),
      right: scItem("Ebi - Pooste Shir", "ebi_official", 301), wrong: [scItem("ابی - پوست شیر (اجرای زنده کنسرت)", "Ebi", 298, [256])],
    },
  ];
  for (const { query, youtube, right, wrong } of cases) {
    await withSongs({ youtube: [youtube], search: (q) => (q === query ? [...wrong, right] : []) }, async ({ soundCloudQueries, persianQueries }) => {
      const result = await m.resolveMusicFromText(query, { bypassCache: true });
      assert.equal(result.kind, "sourced", `${query}: ${JSON.stringify(result)}`);
      assert.equal(result.mp3.durationSec, right.duration / 1000, query);
      assert.equal(soundCloudQueries[0], query);
      assert.equal(persianQueries[0], query);
    });
    await withSongs({ youtube: [youtube], search: () => wrong }, async () => {
      assert.equal((await m.resolveMusicFromText(query, { bypassCache: true })).kind, "not-found", query);
    });
  }
});

await test("بین نسخه‌های درست بیت‌ریت بالاتر برنده است؛ آهنگ اشتباه با ۳۲۰ هم نه", async () => {
  const youtube = [ytVideo("معین - کعبه", "Moein", 330)];
  const search = () => [scItem("معین - کعبه", "Moein", 332)];
  await withSongs({ youtube, search, post: () => ({ title: "دانلود آهنگ معین کعبه", file: "kabeh-320-331s.mp3" }) }, async () => {
    const result = await m.resolveMusicFromText("معین کعبه", { bypassCache: true });
    assert.deepEqual([result.mp3.source, result.mp3.kbps, result.mp3.durationSec], ["persian", 320, 331]);
    assert.deepEqual(result.alternatives.map((hit) => hit.source).at(-1), "soundcloud", "نسخهٔ بعدی برای وقتی دانلود اول شکست بخورد");
  });
  await withSongs({ youtube, search, post: () => ({ title: "دانلود آهنگ معین کعبه", file: "kabeh-128-331s.mp3" }) }, async () => {
    const result = await m.resolveMusicFromText("معین کعبه", { bypassCache: true });
    assert.deepEqual([result.mp3.source, result.mp3.kbps], ["soundcloud", 160], "برچسب «۳۲۰» سایت مهم نیست؛ هدر فایل ۱۲۸ است");
  });
  await withSongs({ youtube, search, post: () => ({ title: "دانلود آهنگ معین زد عاشقی", file: "asheghi-320-331s.mp3" }) }, async () => {
    const result = await m.resolveMusicFromText("معین کعبه", { bypassCache: true });
    assert.equal(result.mp3.source, "soundcloud");
  });
});

await test("نام و خواننده: ي/ك عربی، نیم‌فاصله، فینگلیش و خوانندهٔ دیگر", async () => {
  const judge = (query, title, uploader = "Some Channel") => m.judgeSong(textTarget(query), { title, artists: [uploader] });
  assert.ok(judge("شکیلا كوچه", "شكيلا - کوچه"));
  assert.ok(judge("محسن یگانه می‌خوام", "محسن يگانه - میخوام"));
  assert.ok(judge("شادمهر عقیلی تقدیر", "Shadmehr Aghili - Taghdir"));
  assert.ok(judge("shadmehr taqdir", "شادمهر عقیلی - تقدیر"));
  assert.equal(judge("معین کعبه", "محسن چاوشی - کعبه"), null, "خوانندهٔ دیگر");
  assert.equal(judge("معین کعبه", "معین - همدم"), null, "نام آهنگ در عنوان نیست");
});

await test("متن کاربر جواب ندهد، یا لینک باشد: جستجو با عنوان و متادیتای آهنگ", async () => {
  const track = { artist: "Coldplay", title: "Viva La Vida", durationSec: 242, identifiedBy: "spotify" };
  const right = scItem("Coldplay - Viva la Vida", "Coldplay", 242);
  await withSongs({ search: (q) => (q === "Coldplay Viva La Vida" ? [right] : []) }, async ({ soundCloudQueries }) => {
    const hit = await m.searchSoundCloudMp3(track, "vivalavida کلدپلی");
    assert.equal(hit?.match.basis, "identity");
    assert.equal(soundCloudQueries.length >= 2 && soundCloudQueries[1], "Coldplay Viva La Vida");
  });
  await withSongs({ search: () => [right] }, async ({ soundCloudQueries }) => {
    const hit = await m.searchSoundCloudMp3(track, "https://open.spotify.com/track/1mea3bSkSGXuIRvnydlB5b");
    assert.equal(hit?.match.basis, "identity");
    assert.equal(soundCloudQueries.some((q) => /http|spotify/.test(q)), false);
  });
});

await test("سایت‌های فارسی هم‌زمان‌اند و سایت گیرکرده بقیه را نگه نمی‌دارد", async () => {
  let running = 0, peak = 0;
  const post = async (_query, host, init) => {
    peak = Math.max(peak, ++running);
    if (host === "music-fa.com") await new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    running--;
    return host === "ganja2music.com" ? { title: "دانلود آهنگ معین کعبه", file: "kabeh-320-331s.mp3" } : null;
  };
  await withSongs({ post }, async () => {
    const startedAt = Date.now();
    const hits = await m.findPersianSongs(textTarget("معین کعبه"), ["معین کعبه"]);
    assert.equal(hits[0]?.kbps, 320);
    assert.equal(peak, 7);
    assert.ok(Date.now() - startedAt < 2_000, `${Date.now() - startedAt}ms`);
  });
});

await test("زمان جستجو تمام شود: همهٔ درخواست‌های باز قطع می‌شوند و پاسخ به‌موقع برمی‌گردد", async () => {
  const signals = [];
  const hang = (init) => new Promise((_, reject) => {
    signals.push(init.signal);
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
  });
  await withSongs({ youtube: [ytVideo("معین - کعبه", "Moein", 330)] }, async () => {
    m.setProviderFetchForTests(async (url, init) => String(url) === "https://m.soundcloud.com"
      ? new Response('{"clientId":"scClient1234567890abcdef"}')
      : String(url).includes("/search/tracks") ? hang(init) : new Response("", { status: 404 }));
    m.setPersianFetchForTests((_url, init) => hang(init));
    const startedAt = Date.now();
    const result = await m.resolveMusicFromText("معین کعبه", { bypassCache: true, deadlineMs: 400 });
    assert.equal(result.kind, "not-found");
    assert.ok(Date.now() - startedAt < 1_500, `${Date.now() - startedAt}ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(signals.length >= 8);
    assert.equal(signals.every((signal) => signal.aborted), true);
  });
});

await test("opus → m4a: بیت‌ریت خروجی از ورودی بالاتر نمی‌رود (ffmpeg واقعی)", async () => {
  const require = createRequire(import.meta.url);
  const ffmpeg = require("@ffmpeg-installer/ffmpeg").path;
  const ffprobe = require("ffprobe-static").path;
  const input = join(dir, "low.webm"), output = join(dir, "low.m4a");
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "anoisesrc=color=pink:duration=8:sample_rate=48000", "-ac", "2", "-c:a", "libopus", "-b:a", "64k", input]);
  await writeFile(output, await m.transcodeWebmToM4a(await readFile(input)));
  const kbps = (path) => Number(JSON.parse(execFileSync(ffprobe, ["-v", "error", "-show_entries", "format=bit_rate", "-of", "json", path], { encoding: "utf8" })).format.bit_rate) / 1000;
  assert.ok(kbps(output) <= kbps(input) * 1.08, `${kbps(input)} → ${kbps(output)}`);
});

// ── نسخه‌های اشتباهی که اجرای واقعیِ 39f21f4 تحویل داد؛ عنوان‌ها و مدت‌ها واقعی‌اند ──

/** نسخهٔ رسمیِ قفل: فقط استریم رمزگذاری‌شده دارد، پس دانلود نمی‌شود ولی مدت درست را می‌گوید */
const lockedItem = (title, uploader, durationSec) => {
  const item = scItem(title, uploader, durationSec);
  for (const stream of item.media.transcodings) stream.format.protocol = "ctr-encrypted-hls";
  return item;
};
const withClaim = (item, artist) => ({ ...item, publisher_metadata: { artist } });
const pickFrom = (query, artist, title, listing, extra = {}) =>
  withSongs({ search: () => listing }, () =>
    m.searchSoundCloudMp3({ artist, title, identifiedBy: "youtube", ...extra }, query));

await test("میکس چند آهنگ، ریمیک، «فقط وکال»، جَز و Treat نسخهٔ خواسته‌شده نیستند", async () => {
  const wrong = [
    ["The Weeknd Blinding Lights", "The Weeknd", "Blinding Lights", scItem("BLINDING LIGHTS x FLASHING LIGHTS", "Alexander Likens", 175)],
    ["The Weeknd Blinding Lights", "The Weeknd", "Blinding Lights", scItem("The Weeknd - Blinding Lights (Coopex & EBEN & Tim Moyo)", "Amy Porterfield", 197)],
    ["Ed Sheeran Shape of You", "Ed Sheeran", "Shape of You", scItem("Ed Sheeran & Sia - Shape of You / The Greatest / Cheap Thrills", "Antwan Atef", 236)],
    ["Billie Eilish bad guy", "Billie Eilish", "bad guy", withClaim(scItem("bad guy (KTTK Treat)", "KTTK", 244), "Billie Eilish")],
    ["هایده سوغاتی", "هایده", "سوغاتی", scItem("هایده - سوغاتی jazz version", "Noton Studio", 214)],
    ["Coldplay Viva La Vida", "Coldplay", "Viva La Vida", scItem("𝖢𝗈𝗅𝖽𝗉𝗅𝖺𝗒 ➪ 𝗩𝗶𝘃𝗮 𝗟𝗮 𝗩𝗶𝗱𝗮 [RᴀᴜᴍGᴇʀᴀ̈ᴜsᴄʜ Eᴅɪᴛ]", "RaumGeräusch", 468)],
    ["ابی پوست شیر", "ابی", "پوست شیر", withClaim(scItem("Pooste Shir- Vocals only", "Mikey", 184), "Ebi")],
    ["هیچکس اختلاف", "هیچکس", "اختلاف", scItem("Hichkas - Ekhtelaf [Remake Iman Raeisi]", "Iman Raeisi", 228)],
  ];
  for (const [query, artist, title, item] of wrong) {
    assert.equal(await pickFrom(query, artist, title, [item]), null, item.title);
  }
  // همان جستجوها وقتی نسخهٔ درست هم در فهرست هست
  assert.equal((await pickFrom("Billie Eilish bad guy", "Billie Eilish", "bad guy", [wrong[3][3], scItem("Bad Guy - Billie Eilish", "Persia Holder", 193)]))?.durationSec, 193);
  assert.equal((await pickFrom("هیچکس اختلاف", "هیچکس", "اختلاف", [wrong[6][3], scItem("Hichkas - Ekhtelaf HQ No one knows about persian cats-اختلاف سروش هیچکس", "marvelo", 178)]))?.durationSec, 178);
  assert.equal((await pickFrom("ابی پوست شیر", "ابی", "پوست شیر", [wrong[5][3], scItem("ابی پوست شیر", "mitra a", 200)]))?.durationSec, 200);
});

await test("نام‌هایی که نسخهٔ دیگر نیستند رد نمی‌شوند: دو خواننده، Original/Radio و feat", async () => {
  const judge = (query, title, uploader = "Some Channel") => m.judgeSong(textTarget(query), { title, artists: [uploader] });
  assert.ok(judge("Post Malone - Sunflower", "Post Malone x Swae Lee - Sunflower"));
  assert.ok(judge("Post Malone - Sunflower", "Sunflower (Post Malone & Swae Lee) - Post Malone"));
  assert.ok(judge("Daft Punk - Get Lucky", "Get Lucky [Original Version] - Daft Punk"));
  assert.ok(judge("Daft Punk - Get Lucky", "Daft Punk - Get Lucky (Radio Edit)"));
  assert.ok(judge("Dua Lipa - Levitating", "Dua Lipa - Levitating (feat. DaBaby)"));
  assert.ok(judge("The Weeknd - Blinding Lights remix", "The Weeknd - Blinding Lights (Major Lazer Remix)"), "کاربر خودش ریمیکس خواسته");
});

await test("خوانندهٔ نوشته‌شده توسط آپلودکننده، رسمی بودن را ثابت نمی‌کند", async () => {
  // آهنگ ۶: عنوان خواننده را نمی‌گوید و نسخهٔ رسمی ۳۲۰ ثانیه است
  assert.equal(await pickFrom("Eminem Lose Yourself", "Eminem", "Lose Yourself", [
    lockedItem("Lose Yourself", "Eminem", 320), withClaim(scItem("Lose Yourself clean 50s Soul", "Sean Duffy", 293), "Eminem"),
  ]), null);
  // آهنگ ۱۴: بیت‌ریت بالاتر جای آپلودی را نمی‌گیرد که خواننده را می‌گوید و مدتش می‌خواند
  const church = await pickFrom("Hozier Take Me to Church", "Hozier", "Take Me To Church", [
    lockedItem("Take Me to Church", "Hozier", 241),
    withClaim(scItem("Take Me To Church", "craig crossan", 225, [160]), "Hozier"),
    scItem("Hozier - Take Me To Church", "xmusicx", 241, [96]),
  ]);
  assert.equal(church?.durationSec, 241);
  // بدون نسخهٔ رسمی در فهرست هم همین‌طور: ادعای آپلودکننده با بیت‌ریت بالاتر برنده نمی‌شود
  assert.equal((await pickFrom("Hozier Take Me to Church", "Hozier", "Take Me To Church", [
    withClaim(scItem("Take Me To Church", "craig crossan", 225, [160]), "Hozier"), scItem("Hozier - Take Me To Church", "xmusicx", 241, [96]),
  ]))?.durationSec, 241);
  // کاربر «ابی» را نوشته؛ هویتِ بدون خواننده راهِ دور زدنِ شرط خواننده نیست
  assert.equal(await pickFrom("ابی پوست شیر", "Unknown Artist", "پوست شیر", [scItem("پوست شیر", "Neda Danesh", 201)]), null);
  // آهنگ ۸ و ۹: گروه یادبود و «آهنگ (خوانندهٔ اصلی)» در کانال دیگران؛ شزم در هیچ‌کدام نسخهٔ اصلی را نشناخت
  const jean = (...items) => pickFrom("Michael Jackson Billie Jean", "Michael Jackson", "Billie Jean", [lockedItem("Billie Jean", "Michael Jackson", 294), ...items]);
  const rockers = scItem("Billie Jean (Michael Jackson)", "Old School Rockers", 291, [160]);
  assert.equal(await jean(rockers), null);
  // یوتیوب گاهی برعکس می‌گوید: خواننده «Billie Jean»، آهنگ «Michael Jackson»
  assert.equal(await pickFrom("Michael Jackson Billie Jean", "Billie Jean", "Michael Jackson", [rockers]), null);
  assert.equal((await jean(rockers, scItem("Michael Jackson - Billie Jean", "Mena Swift", 299, [96])))?.durationSec, 299);
  assert.equal(await pickFrom("Nirvana Smells Like Teen Spirit", "Nirvana", "Smells Like Teen Spirit", [
    lockedItem("Smells Like Teen Spirit", "Nirvana", 302), scItem("Smells Like Teen Spirit", "Lithium/Nirvana", 292),
  ]), null);
  // آهنگ ۲۰ و ۲۱: آپلودکننده خودش را اجراکننده معرفی کرده؛ آپلود خودِ خواننده با همین شکل قبول است
  assert.equal(await pickFrom("ابی پوست شیر", "Unknown Artist", "اجرایی زیبا از آهنگ پوست شیر با صدای ابی", [withClaim(scItem("ابی (پوست شیر ) یزدان", "yazdan3", 414), "yazdan3")]), null);
  assert.equal(await pickFrom("گوگوش پل", "گوگوش", "پل", [withClaim(scItem("پل (گوگوش)", "yazdan3", 429), "yazdan3")]), null);
  assert.ok(await pickFrom("گوگوش پل", "گوگوش", "پل", [scItem("پل (گوگوش)", "Some Fan", 349)]));
  assert.ok(await pickFrom("حامد همایون چتر خیس", "حامد همایون", "چتر خیس", [withClaim(scItem("Hamed Homayoun - Chatre Khis", "HamedHomayoun", 232), "Hamed Homayoun")]));
  assert.equal(await pickFrom("محسن چاوشی سنگ صبور", "محسن چاوشی", "سنگ صبور", [withClaim(scItem("محسن چاوشی/سنگ صبور", "Mehdi Jamaati", 284), "Remix Elham 364")]), null);
});

await test("fallback بدون هویت یوتیوب: مرز خواننده از آیتم قفل‌شده بازسازی می‌شود و کاور رد می‌ماند", async () => {
  const query = "Nirvana Smells Like Teen Spirit";
  const official = lockedItem("Smells Like Teen Spirit", "Nirvana", 302);
  await withSongs({ youtube: [], search: () => [official, scItem("Smells Like Teen Spirit", "Lithium/Nirvana", 292)] }, async () => {
    const result = await m.resolveMusicFromText(query, { bypassCache: true });
    assert.equal(result.kind, "not-found", JSON.stringify(result));
  });
  await withSongs({ youtube: [], search: () => [official, scItem("Nirvana - Smells Like Teen Spirit", "Nirvana", 302)] }, async () => {
    const result = await m.resolveMusicFromText(query, { bypassCache: true });
    assert.equal(result.kind, "sourced", JSON.stringify(result));
    assert.equal(result.track.artist, "Nirvana");
    assert.equal(result.track.title, "Smells Like Teen Spirit");
    assert.equal(result.track.durationSec, 302);
    assert.equal(result.mp3.queryIdentity?.artist, "Nirvana");
  });

  const michaelQuery = "Michael Jackson Billie Jean";
  assert.equal(m.inferQueryIdentity(michaelQuery, [
    { title: "Billie Jean - Michael Jackson", uploader: "Michael Jackson", durationSec: 294 },
  ]), null, "عنوانِ برعکس با حسابِ همان خواننده، هویتِ برعکس نمی‌سازد");
  assert.equal(m.inferQueryIdentity(michaelQuery, [
    { title: "Billie Jean", uploader: "Michael Jackson", durationSec: 294 },
  ])?.artist, "Michael Jackson");
  await withSongs({ youtube: [], search: () => [
    lockedItem("Billie Jean", "Michael Jackson", 294),
    scItem("Billie Jean (Michael Jackson)", "Old School Rockers", 291),
  ] }, async () => {
    const result = await m.resolveMusicFromText(michaelQuery, { bypassCache: true });
    assert.equal(result.kind, "not-found", JSON.stringify(result));
  });
});

await test("fallback بعد از بازسازی هویت، کوئری canonical را هم جستجو می‌کند", async () => {
  const nirvanaQuery = "Nirvana Smells Like Teen Spirit";
  const nirvanaOfficial = lockedItem("Smells Like Teen Spirit", "Nirvana", 302);
  await withSongs({
    youtube: [],
    search: (q) => q === "Smells Like Teen Spirit"
      ? [nirvanaOfficial, scItem("Nirvana - Smells Like Teen Spirit", "Nirvana", 302)]
      : [nirvanaOfficial, scItem("Smells Like Teen Spirit", "Lithium/Nirvana", 292)],
  }, async ({ soundCloudQueries }) => {
    const result = await m.resolveMusicFromText(nirvanaQuery, { bypassCache: true });
    assert.equal(result.kind, "sourced", JSON.stringify(result));
    assert.equal(result.mp3.durationSec, 302);
    assert.ok(soundCloudQueries.includes("Smells Like Teen Spirit"), "canonical title query must follow inferred identity");
  });

  const michaelQuery = "Michael Jackson Billie Jean";
  const michaelOfficial = lockedItem("Billie Jean", "Michael Jackson", 294);
  await withSongs({
    youtube: [],
    search: (q) => q === "Michael Jackson"
      ? [michaelOfficial, scItem("Michael Jackson - Billie Jean", "Mena Swift", 299)]
      : [michaelOfficial, scItem("Billie Jean (Michael Jackson)", "Old School Rockers", 291)],
  }, async ({ soundCloudQueries }) => {
    const result = await m.resolveMusicFromText(michaelQuery, { bypassCache: true });
    assert.equal(result.kind, "sourced", JSON.stringify(result));
    assert.equal(result.mp3.durationSec, 299);
    assert.ok(soundCloudQueries.includes("Billie Jean"), "canonical title query must follow inferred identity");
    assert.ok(soundCloudQueries.includes("Michael Jackson"), "artist query must be the final fallback");
  });

  await withSongs({
    youtube: [],
    search: () => [scItem("Billie Jean | Michael Jackson", "Michael Jackson", 882)],
  }, async () => {
    const result = await m.resolveMusicFromText(michaelQuery, { bypassCache: true });
    assert.equal(result.kind, "not-found", "an upload must not validate its own unknown duration");
  });
});

await test("نام روی فایل: ویدیوی بی‌کلام یا نامِ برعکسِ یوتیوب روی آهنگ نمی‌نشیند (آهنگ ۲۷ و ۹)", async () => {
  const named = async (query, video, item) => withSongs({ youtube: [video], search: () => [item] }, async () => {
    const result = await m.resolveMusicFromText(query, { bypassCache: true });
    assert.equal(result.kind, "sourced", JSON.stringify(result));
    return result.track;
  });
  const rap = await named("هیچکس اختلاف", ytVideo("Hichkas - Ekhtelaf Instrumental / هیچکس - اختلاف بیت", "Some Beats", 172), scItem("Hichkas - Ekhtelaf", "A$hkan", 172));
  assert.deepEqual([rap.artist, rap.title], ["Hichkas", "Ekhtelaf"]);
  assert.equal(rap.youtubeId, undefined, "شناسهٔ ویدیوی بی‌کلام هم روی آهنگ نمی‌ماند");
  const jean = await named("Michael Jackson Billie Jean", ytVideo("Billie Jean - Michael Jackson", "Some Channel", 295), scItem("Michael Jackson - Billie Jean", "Mena Swift", 299));
  assert.deepEqual([jean.artist, jean.title], ["Michael Jackson", "Billie Jean"]);
  // «Bad Guy - Billie Eilish»: فقط عنوان فایل برعکس است؛ یوتیوب و متن کاربر هم‌نظرند
  const guy = await named("Billie Eilish bad guy", ytVideo("Billie Eilish - bad guy (Official Music Video)", "Billie Eilish", 206), scItem("Bad Guy - Billie Eilish", "Persia Holder", 193));
  assert.deepEqual([guy.artist, guy.title], ["Billie Eilish", "bad guy"]);
  const right = await named("Coldplay Viva La Vida", ytVideo("Coldplay - Viva La Vida (Official Video)", "Coldplay", 242), scItem("Coldplay - Viva La Vida", "someone", 241));
  assert.equal(right.artist, "Coldplay");
  assert.ok(right.youtubeId, "وقتی یوتیوب درست گفته، هویتش می‌ماند");
});

await test("آهنگ ۳۰: عنوان یوتیوب نام لاتین آهنگ را نداشته باشد، فهرست خودِ خواننده جستجو می‌شود", async () => {
  const right = withClaim(scItem("Hamed Homayoun - Chatre Khis", "HamedHomayoun", 232), "Hamed Homayoun");
  const other = withClaim(scItem("Hamed Homayoun - Divane", "HamedHomayoun", 210), "Hamed Homayoun");
  await withSongs({
    youtube: [ytVideo("Hamed Homayoun - OFFICIAL TRACK حامد همایون -چتر خیس", "Hamed Homayoun", 232)],
    search: (q) => (q === "Hamed Homayoun" ? [other, right] : []),
  }, async () => {
    const result = await m.resolveMusicFromText("حامد همایون چتر خیس", { bypassCache: true });
    assert.equal(result.kind, "sourced", JSON.stringify(result));
    assert.equal(result.mp3.durationSec, 232);
  });
});

await test("آهنگ ۲۴: ساندکلاد چیزی ندارد و سایت فارسی کند است؛ تا ۱۴ ثانیه منتظر می‌مانیم، ولی با اولین نسخهٔ درست تمام می‌شود", async () => {
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
  const query = "سیروان خسروی قاب عکس خالی";
  // هر درخواست زیر سقف ۶٫۵ ثانیه است، ولی جستجو و صفحهٔ پست با هم از ۹ ثانیه می‌گذرند
  await withSongs({
    post: async (_q, host, init) => {
      const slowest = !host.includes("rozmusic");
      await wait(slowest ? 6_300 : 5_000, init?.signal);
      return { title: `دانلود آهنگ ${query}`, file: slowest ? "ghab-320-279s.mp3" : "ghab-128-279s.mp3" };
    },
    page: (host, init) => wait(host.includes("rozmusic") ? 5_000 : 6_300, init?.signal),
  }, async () => {
    const startedAt = Date.now();
    const result = await m.resolveMusicFromText(query, { bypassCache: true });
    const tookSec = (Date.now() - startedAt) / 1000;
    assert.equal(result.kind, "sourced", JSON.stringify(result));
    assert.equal(result.mp3.source, "persian");
    assert.ok(tookSec > 9 && tookSec < 12, `${tookSec}s`);
  });
});

await test("مدت نسخهٔ رسمیِ قفل مرجع است: نزدیک جلوتر می‌آید، کمی دورتر آخرین چاره است، خیلی دور رد می‌شود", async () => {
  const official = lockedItem("Viva La Vida", "coldplayofficial", 242);
  const pick = (...items) => pickFrom("Coldplay Viva La Vida", "Coldplay", "Viva La Vida", [official, ...items]);
  const near = scItem("Coldplay - Viva La Vida", "someone", 241, [96]);
  const far = scItem("Coldplay - Viva La Vida", "coldplay songs", 220, [160]);
  assert.equal((await pick(far, near))?.durationSec, 241, "درستی قبل از بیت‌ریت");
  const last = await pick(far);
  assert.equal(last?.durationSec, 220, "تنها گزینه‌ای که خواننده و آهنگ را دقیق می‌گوید می‌ماند");
  assert.equal(last?.match.confidence, 0);
  assert.equal(await pick(scItem("Coldplay - Viva La Vida", "someone", 170)), null);
  // آهنگ ۱۱: «Fixed Version» همان ضبط است (شزم تأیید کرد) و با ۶٪ اختلاف آخرین چاره می‌ماند
  assert.equal((await pickFrom("Dua Lipa Levitating", "Dua Lipa", "Levitating", [
    lockedItem("Levitating", "Dua Lipa", 204), scItem("Dua Lipa - Levitating (Fixed Version)", "Loveblonde", 191),
  ]))?.durationSec, 191);
  // نسخهٔ feat رسمی مرجع نسخهٔ اصلی نیست
  assert.ok(await pickFrom("Imagine Dragons Believer", "Imagine Dragons", "Believer", [
    lockedItem("Believer (feat. Lil Wayne)", "Imagine Dragons", 260), scItem("Imagine Dragons - Believer", "Evolution", 199),
  ]));
});

await test("آهنگ ۱۶: کنسرتِ بدون برچسب از روی مدتِ کنسرت‌های برچسب‌دار شناخته می‌شود", async () => {
  const concerts = [
    scItem("Mohsen Yeganeh - Behet Ghol Midam (Live) محسن یگانه - بهت قول میدم", "Shakar Faylasoof", 286),
    scItem("بهت قول میدم-کنسرت محسن یگانه-LIVE", "miinaa_hatef", 286),
    scItem("Mohsen Yeganeh - Behet Ghol Midam (محسن یگانه - بهت قول میدم)", "Bastoni A1", 285, [160]),
  ];
  const studio = scItem("بهت قول میدم، محسن یگانه", "Songs of Loving", 217, [96]);
  const identity = ["محسن یگانه", "Behet Ghol Midam concert کنسرت محسن یگانه بهت قول میدم"];
  const pick = (query) => pickFrom(query, ...identity, [...concerts, studio], { durationSec: 286 });
  assert.equal((await pick("محسن یگانه بهت قول میدم"))?.durationSec, 217);
  // یوتیوب همان کنسرت را بدون برچسب و با چند ثانیه مقدمه داده؛ کنسرت رد می‌شود، نه این‌که فقط عقب برود
  const plainIdentity = (...items) => pickFrom("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", items, { durationSec: 291 });
  const chosen = await plainIdentity(...concerts, studio);
  assert.equal(chosen?.durationSec, 217);
  assert.equal(chosen?.match.confidence, 1, "مدت کنسرت اطمینان به نسخهٔ استودیویی را کم نمی‌کند");
  assert.equal(await plainIdentity(...concerts), null);
  const alone = await pickFrom("محسن یگانه بهت قول میدم", ...identity, [studio], { durationSec: 286 });
  assert.equal(alone?.match.confidence, 1, "مدت ویدیوی کنسرت مرجع نسخهٔ استودیویی نیست");
  assert.ok((await pick("محسن یگانه بهت قول میدم کنسرت"))?.durationSec >= 285, "کاربر خودش کنسرت خواسته");
});

await test("آهنگ ۱۷: کپشن نام آهنگ را نشان می‌دهد، نه دو بار نام خواننده را", async () => {
  await withSongs({
    youtube: [ytVideo("شادمهر عقیلی - سرنوشت", "Shadmehr Aghili", 241)],
    search: () => [withClaim(scItem("شادمهر عقیلی | تقدیر", "NavaMusic", 281), "Shadmehr Aghili")],
  }, async () => {
    const result = await m.resolveMusicFromText("شادمهر عقیلی تقدیر", { bypassCache: true });
    assert.equal(result.kind, "sourced");
    assert.match(result.track.title, /تقدیر/);
    assert.match(result.track.artist, /شادمهر/);
  });
});


/** سه تکه در ۲۵، ۴۵ و ۷۰٪ آهنگ؛ جای هر تکه در ضبط مرجع به‌طور پیش‌فرض همان جای فایل است */
const hearing = (names, { shift = 0, offsets } = {}) => names.flatMap((name, i) => {
  if (!name) return [];
  const [artist, ...title] = name.split(" - ");
  const atSec = [70, 126, 196][i];
  return [{ atSec, artist, title: title.join(" - "), offsetSec: offsets ? offsets[i] : atSec + shift }];
});
const listen = (query, artist, title, names, options) =>
  m.judgeHeard(m.buildSongTarget({ artist, title, identifiedBy: "youtube" }, query), hearing(names, options)).verdict;

const judge = (query, artist, title, names, options) =>
  m.judgeHeard(m.buildSongTarget({ artist, title, identifiedBy: "youtube" }, query), hearing(names, options));

await test("شزم: تکه‌ای بریده از یک کاور هم رد می‌شود، ولی فقط وقتی هر سه تکه با یک جابه‌جایی بخوانند (آهنگ ۶)", () => {
  const cover = Array(3).fill("GranDimez - Lose Yourself");
  const verdict = (names, options) => listen("Eminem Lose Yourself", "Eminem", "Lose Yourself", names, options);
  const at = hearing(cover).map(({ atSec }) => atSec);
  assert.equal(verdict(cover, { shift: 40 }), "other");
  assert.equal(verdict(cover, { offsets: at.map((sec, i) => sec + 40 + i * 15) }), "unknown", "ریمیکس ترتیب بخش‌ها را عوض می‌کند");
  assert.equal(verdict([null, ...cover.slice(1)], { shift: 40 }), "unknown", "دو تکهٔ جابه‌جا کافی نیست");
  assert.equal(verdict([...cover.slice(1), "Someone Else - Lose Yourself"], { shift: 40 }), "unknown", "دو نام مختلف");
  assert.equal(verdict([null, ...cover.slice(1)], { offsets: [null, null, null] }), "unknown", "دو تکه بدون جای معلوم");
  assert.equal(verdict(Array(3).fill("Someone Else - Another Song"), { shift: 40 }), "unknown", "نام بی‌ربط با جابه‌جایی مدرک نیست");
  assert.equal(verdict(cover, { offsets: [null, null, null] }), "unknown", "بدون جای تکه‌ها");
  assert.equal(judge("Eminem Lose Yourself", "Eminem", "Lose Yourself", cover, { shift: 40 }).coversOnly, undefined, "کاورِ بریدهٔ یک ضبطِ معلوم");
  assert.equal(judge("Eminem Lose Yourself", "Eminem", "Lose Yourself", [null, ...cover.slice(1)], { shift: 40 }).coversOnly, undefined);
});

await test("شزم: هر سه تکه کاورِ همین آهنگ‌اند، حتی با نام‌های مختلف یا جای بی‌ربط: فایل رد می‌شود (آهنگ ۹)", () => {
  // فایل ۲۹۹ ثانیه‌ایِ Billie Jean: شزم هر تکه را کاورِ دیگری نامید و جای تکه‌ها در آن‌ها با هم نمی‌خواند
  const billie = (names, offsets) => judge("Michael Jackson Billie Jean", "Michael Jackson", "Billie Jean", names, { offsets });
  const covers = ["Dj Ale - Billie Jean", "Ameritz - Karaoke - Billie Jean (In The Style Of Michael Jackson)", "Dj Ale - Billie Jean"];
  assert.deepEqual(billie(covers, [74, 89.5, 209]), {
    verdict: "other", heard: { atSec: 70, artist: "Dj Ale", title: "Billie Jean", offsetSec: 74 }, coversOnly: true,
  });
  assert.equal(billie(covers, [null, null, null]).verdict, "other", "بی‌جای تکه‌ها هم");
  // کاربر فقط نام آهنگ را نوشته: خواننده معلوم نیست و «Dj Ale - Billie Jean» هم اجرای کس دیگری است؛ خودِ فایل تصمیم می‌گیرد
  const noSinger = m.buildSongTarget({ artist: "Unknown Artist", title: "Billie Jean", identifiedBy: "query" }, "Billie Jean");
  assert.ok(noSinger.requests.every((request) => !request.singers.length), "فقط نام آهنگ؛ خواننده‌ای شناخته نشده");
  const clipOf = (name, i, offsetSec) => {
    const dash = name.indexOf(" - ");
    return { atSec: [70, 126, 196][i], artist: name.slice(0, dash), title: name.slice(dash + 3), offsetSec };
  };
  const different = ["Dj Ale - Billie Jean", "Ameritz - Karaoke - Billie Jean", "Karaoke Hits - Billie Jean (Karaoke Version)"].map((name, i) => clipOf(name, i, [74, 89.5, 209][i]));
  const creditedFile = (file) => m.heardAllCoversOfSong(noSinger, different, file);
  const heardAsCovers = m.judgeHeard(noSinger, different);
  assert.equal(heardAsCovers.verdict, "unknown", "بدون خوانندهٔ معلوم");
  assert.equal(m.heardAllCoversWithoutSinger(heardAsCovers), true);
  assert.equal(creditedFile({ title: "Billie Jean", claimedArtist: "Michael Jackson", publisher: true }), false, "فایل خودش Michael Jackson را گفته: کاور نیست");
  assert.equal(creditedFile({ title: "Michael Jackson - Billie Jean", artist: "someuser", publisher: true }), false);
  assert.equal(creditedFile({ title: "Billie Jean", artist: "Michael Jackson" }), false, "تگ خودِ فایل");
  assert.equal(creditedFile({ title: "Billie Jean", claimedArtist: "Dj Ale", publisher: true }), true, "هنرمندی دیگر");
  assert.equal(creditedFile({ title: "Dj Ale - Billie Jean", artist: "someuser", publisher: true }), true);
  assert.equal(creditedFile({ title: "Billie Jean", artist: "Unknown Artist" }), false, "فایل چیزی نگفته: رد نمی‌شود");
  assert.equal(creditedFile({ title: "Billie Jean", artist: "someuser", publisher: true }), false, "نام حسابِ ساندکلاد خواننده را نمی‌گوید");
  assert.equal(creditedFile({ title: "Billie Jean Cover", artist: "someuser", publisher: true }), false, "خودش گفته کاور است: همان");
  assert.equal(creditedFile({ title: "Billie Jean" }), false);
  assert.equal(m.judgeHeard(noSinger, different.slice(0, 2)).coversOnly, undefined, "دو تکه کافی نیست");
  assert.equal(m.judgeHeard(noSinger, [...different.slice(0, 2), clipOf("LoLo - FERNET HIELO", 2, 209)]).coversOnly, undefined, "تکهٔ سوم چیز دیگری است");
  const twoDj = covers.map((name, i) => clipOf(name, i, [74, 89.5, 209][i]));
  assert.equal(m.heardAllCoversWithoutSinger(m.judgeHeard(noSinger, twoDj)), true, "همان دو نام کاورِ شناخته‌شده‌اند");
  assert.equal(m.heardAllCoversOfSong(noSinger, twoDj, { title: "Billie Jean", claimedArtist: "Michael Jackson", publisher: true }), false);
  assert.equal(billie(["Dj Ale - Billie Jean", "Michael Jackson - Billie Jean", "Ameritz - Karaoke - Billie Jean"], [74, 89.5, 209]).verdict, "same", "یک تکه خودِ آهنگ بر همه مقدم است");
  assert.equal(billie([null, covers[0], covers[1]], [null, 89.5, 209]).verdict, "unknown", "دو تکه کاور؛ سومی بی‌جواب، شاید خودِ آهنگ");
  assert.equal(billie([...covers.slice(0, 2), "LoLo - FERNET HIELO"], [74, 89.5, 209]).verdict, "unknown", "تکهٔ سوم چیز دیگری است");
  assert.equal(billie([...covers.slice(0, 2), null], [74, 89.5, null]).verdict, "unknown");
  assert.equal(listen("Michael Jackson Billie Jean karaoke", "Michael Jackson", "Billie Jean", covers), "unknown", "کاربر خودش کاراوکه خواسته");
  // شزم آهنگ فارسی را با نام انگلیسی یا لاتینش می‌گوید؛ نام خواننده معلوم است
  const yeganeh = ["Mohsen Yeganeh - Behet Ghol Midam (Live Version)", "Mohsen Yeganeh - Behet Ghol Midam (Karaoke Version)", "Karaoke Hits - Behet Ghol Midam (Karaoke Version)"];
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", yeganeh, { offsets: [90, 140, 260] }), "unknown", "خودِ خواننده با نسخهٔ دیگر: ریمیکس ضبط اصلی را کنار نمی‌زند");
  const otherSinger = ["Mohsen Yeganeh - Behet Ghol Midam (Live Version)", "Mohsen Yeganeh - Behet Ghol Midam (Karaoke)", "Karaoke Hits - Behet Ghol Midam (Karaoke Version)"];
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", otherSinger, { offsets: [90, 140, 260] }), "unknown", "دو نسخهٔ خودِ خواننده و یک نام دیگر: ضبط اصلی را کنار نمی‌زند");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", [...yeganeh.slice(0, 1), "Mohsen Yeganeh - Behet Ghol Midam", ...yeganeh.slice(1)], { offsets: [90, 140, 260] }), "same");
  // ریمیکسِ خودِ خواننده: ضبط اصلی صدای مشترک دارد و شزم با جای تکه‌ها جدایش می‌کند؛ بی‌خوانندهٔ معلوم این مدرک نمی‌شود
  const remix = Array(3).fill("Rihanna - Diamonds (Remix) [feat. Kanye West]");
  assert.equal(listen("Rihanna Diamonds", "Rihanna", "Diamonds", remix, { offsets: [70, 126, 196] }), "other");
  assert.equal(listen("Diamonds", "Rihanna", "Diamonds", remix, { offsets: [122, 178, 300] }), "unknown", "بدون خوانندهٔ معلوم؛ heardAllCoversOfSong با هنرمندِ فایل تصمیم می‌گیرد");
});

await test("شزم: فایلی که صریحاً کاور، کنسرت یا آهنگ دیگری نامیده شده رد می‌شود", () => {
  const cover = "Justrumental - Hello Instrumental Version Adele Cover";
  assert.equal(listen("Adele Hello", "Adele", "Hello", [null, cover, cover]), "other", "آهنگ ۱");
  assert.equal(listen("Adele Hello", "Adele", "Hello", [cover, cover, cover], { shift: -3 }), "other", "سکوت اول فایل فرق می‌کند");
  assert.equal(listen("Ed Sheeran Shape of You", "Ed Sheeran", "Shape of You", Array(3).fill("精彩強Sir - Shape of You Remix")), "other", "آهنگ ۳");
  assert.equal(listen("Queen Bohemian Rhapsody", "Queen", "Bohemian Rhapsody", Array(3).fill("Valensia - Bohemian Rhapsody")), "other", "آهنگ ۵");
  assert.equal(listen("Michael Jackson Billie Jean", "Michael Jackson", "Billie Jean", Array(3).fill("Dj Ale - Billie Jean")), "other", "آهنگ ۹");
  assert.equal(listen("Adele Hello", "Adele", "Hello", Array(3).fill("Adele - Someone Like You")), "other", "آهنگ دیگرِ همان خواننده");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", Array(3).fill("Mohsen Yeganeh - Behet Ghol Midam Live Version - Single")), "other", "آهنگ ۱۶");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", Array(3).fill("Mohsen Yeganeh - Behet Ghol Midam (Live)")), "other");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", Array(3).fill("Mohsen Yeganeh - Behet Ghol Midam (Remix)")), "other");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", Array(3).fill("Mohsen Yeganeh - Behet Ghol Midam")), "same");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", Array(3).fill("Mohsen Yeganeh - Behet Ghol Midam (Live)")), "other", "نام لاتینِ همان خواننده، کنسرت");
  assert.equal(listen("محسن یگانه بهت قول میدم کنسرت", "محسن یگانه", "بهت قول میدم", Array(3).fill("Mohsen Yeganeh - Behet Ghol Midam Live Version - Single")), "unknown", "کاربر خودش کنسرت خواسته");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", Array(3).fill("محسن یگانه - بهت قول میدم (نسخه زنده)")), "other", "آهنگ ۱۶: کنسرت با نام فارسی");
  assert.equal(listen("معین کعبه", "معین", "کعبه", Array(3).fill("Moein - Kabeh (Live)")), "other", "نام لاتینِ همان خوانندهٔ فارسی");
  assert.equal(listen("گوگوش پل", "گوگوش", "پل", Array(3).fill("Googoosh - Pol (Live)")), "other");
  assert.equal(listen("داریوش چشم من", "داریوش", "چشم من", Array(3).fill("Dariush - Cheshm Man (Karaoke)")), "other");
  assert.equal(listen("ابی پوست شیر", "ابی", "پوست شیر", Array(3).fill("Ebi - Santa Monica 1 Part 1 Live")), "other", "آهنگ ۲۰");
  assert.equal(listen("معین کعبه", "معین", "کعبه", Array(3).fill("Ahmet Kilic - Living On My Own")), "other");
  assert.equal(listen("معین کعبه", "معین", "کعبه", ["Moein - Kabeh", "Ahmet Kilic - Living On My Own", "Moein - Kabeh"]), "same", "همان یک تکهٔ بی‌ربط، کنار دو تکهٔ درست");
});

await test("شزم: خوانندهٔ فارسی را با نام لاتینش می‌شناسد (Moein - Kabeh، Googoosh - Pol)", () => {
  assert.equal(listen("معین کعبه", "معین", "کعبه", Array(3).fill("Moein - Kabeh")), "same");
  assert.equal(listen("معین کعبه", "معین", "کعبه", Array(3).fill("Moein - Kabe")), "same", "املای دیگر");
  assert.equal(listen("گوگوش پل", "گوگوش", "پل", Array(3).fill("Googoosh - Pol")), "same");
  assert.equal(listen("شادمهر عقیلی تقدیر", "شادمهر عقیلی", "تقدیر", Array(3).fill("Shadmehr Aghili - Taghdir")), "same");
  assert.equal(listen("سیروان خسروی قاب عکس خالی", "سیروان خسروی", "قاب عکس خالی", ["Sirvan Khosravi - Ghabe Akse Khali", "DJ Fere - Weekend 2", "Sirvan Khosravi - Ghab Akse Khali"]), "same");
  assert.equal(listen("محمدرضا شجریان مرغ سحر", "محمدرضا شجریان", "مرغ سحر", ["Mohammad Reza Shajarian - Morgh e Sahar", "Mohammadreza Shajarian - Morgh Sahar", "Mohammad Reza Shajarian - Morgh-e-Sahar"]), "same");
  assert.equal(listen("حامد همایون چتر خیس", "حامد همایون", "چتر خیس", ["Hamed Homayoun - Chatre Khis", "Ahmet Kilic - Living On My Own", "Hamed Homayoun - Chatre Khis"]), "same");
  assert.equal(listen("ابی پوست شیر", "ابی", "پوست شیر", Array(3).fill("Ebi - Pooste Shir")), "same", "نام ثبت‌شدهٔ «ابی» ← Ebi");
  // کاورِ لاتین با نام لاتینِ آهنگِ فارسی: «Kabeh» همان «کعبه» است ولی نام‌هایش باهم قابل مقایسه نیستند؛ رد نمی‌شود
  assert.equal(listen("معین کعبه", "معین", "کعبه", Array(3).fill("Ahmet Kilic - Kabeh"), { offsets: [100, 400, 800] }), "unknown");
  // خودِ خوانندهٔ ایرانی با نام لاتینش و نسخهٔ دیگرِ همین آهنگ: ضبط اصلی را کنار نمی‌زند
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم",
    ["Mohsen Yeganeh - Behet Ghol Midam (Live Version)", "Mohsen Yeganeh - Behet Ghol Midam (Karaoke Version)", "Mohsen Yeganeh - Behet Ghol Midam (Remix)"], { offsets: [90, 140, 260] }), "unknown");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم",
    ["Mohsen Yeganeh - Behet Ghol Midam (Live Version)", "Mohsen Yeganeh - Behet Ghol Midam (Karaoke Version)", "Karaoke Hits - Behet Ghol Midam (Karaoke Version)"], { offsets: [90, 140, 260] }), "unknown",
  "خودِ خواننده با نام لاتینش و نسخهٔ دیگر: ریمیکس ضبط اصلی را کنار نمی‌زند");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم",
    ["Mohsen Yeganeh - Behet Ghol Midam Live Version - Single", "Mohsen Yeganeh - Behet Ghol Midam (Karaoke)", "Karaoke Hits - Behet Ghol Midam (Karaoke Version)"], { offsets: [90, 140, 260] }), "unknown",
  "دو تکه نسخهٔ دیگرِ خودِ خواننده‌اند و سومی نامی لاتین است؛ ضبط اصلی را کنار نمی‌زند");
  // نامی بین خواننده و نام آهنگ («BhgsT»): نسخهٔ دیگرِ خودِ خواننده است و جای تکه‌ها همان را نشان می‌دهد
  const liveSingle = Array(3).fill("Mohsen Yeganeh - BhgsT - Behet Ghol Midam (Live Version - Single)");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", liveSingle, { shift: 0 }), "other");
  assert.equal(listen("محسن یگانه بهت قول میدم", "محسن یگانه", "بهت قول میدم", liveSingle, { offsets: [null, null, null] }), "unknown", "بدون جای تکه‌ها چیزی ثابت نیست");
  assert.equal(listen("معین کعبه", "معین", "کعبه", Array(3).fill("Someone - Kabeh")), "unknown", "یک نام لاتین؛ ترجمه هم می‌تواند باشد");
  // شزم خوانندهٔ فارسی را با نام لاتینش گفته، با آهنگِ دیگری: شاید ترجمهٔ نام آهنگ است
  assert.equal(listen("شادمهر عقیلی تقدیر", "شادمهر عقیلی", "تقدیر", Array(3).fill("Shadmehr Aghili - Sarveshtam")), "unknown");
});

await test("شزم: عکس هنری به‌تنهایی فایل را تأیید یا رد نمی‌کند", () => {
  const t = m.buildSongTarget({ artist: "Michael Jackson", title: "Billie Jean", identifiedBy: "youtube" }, "Michael Jackson Billie Jean");
  const parts = (names) => names.flatMap((name, i) => name ? [{ atSec: [70, 126, 196][i], artist: name.slice(0, name.indexOf(" - ")), title: name.slice(name.indexOf(" - ") + 3), offsetSec: [74, 89.5, 209][i], fromArtwork: true }] : []);
  const covers = ["Dj Ale - Billie Jean", "Ameritz - Karaoke - Billie Jean (In The Style Of Michael Jackson)", "Dj Ale - Billie Jean"];
  assert.equal(m.judgeHeard(t, parts(covers)).verdict, "unknown", "عکس هنریِ آهنگِ اصلی روی کاورها");
  assert.equal(m.judgeHeard(t, parts(["Michael Jackson - Billie Jean", "Michael Jackson - Billie Jean", "Michael Jackson - Billie Jean"])).verdict, "unknown");
  assert.equal(m.judgeHeard(t, parts(["Michael Jackson - Billie Jean", "Michael Jackson - Billie Jean", null])).verdict, "unknown");
  // همان نام‌ها و جای تکه‌ها، بدون عکس هنری: سه کاورِ همین آهنگ با خوانندهٔ معلوم رد می‌شوند
  const plain = parts(covers).map(({ fromArtwork, ...clip }) => clip);
  assert.equal(m.judgeHeard(t, plain).verdict, "other", "همان نام و جای تکه‌ها؛ بدون عکس هنری");
  assert.equal(m.judgeHeard(t, plain).coversOnly, true);
});

await test("شزم: آهنگ درست با هیچ جوابِ ناقص، پرت یا ترجمه‌شده‌ای رد نمی‌شود", () => {
  const dua = "Dua Lipa - Levitating";
  assert.equal(listen("Dua Lipa Levitating", "Dua Lipa", "Levitating", [dua, dua, "Alejo Arda - Test Invalid FLAC Remix"]), "same", "آهنگ ۱۱");
  assert.equal(listen("حامد همایون چتر خیس", "حامد همایون", "چتر خیس",
    ["Hamed Homayoun - Chatre Khis", "Ahmet Kilic - Living On My Own", "Hamed Homayoun - Chatre Khis"]), "same", "آهنگ ۳۰");
  assert.equal(listen("سیروان خسروی قاب عکس خالی", "سیروان خسروی", "قاب عکس خالی",
    ["DJ Fere - Weekend 2", "Sirvan Khosravi - Ghabe Akse Khali", "Kahzad Tehrani - Nab Cast EP 78"]), "same", "آهنگ ۲۴");
  assert.equal(listen("Coldplay Viva La Vida", "Coldplay", "Viva la Vida",
    ["Vitamin String Quartet - Viva La Vida Violin Version", "Van Ripper - The Life", "Coldplay - Viva La Vida"]), "same", "آهنگ ۷");
  assert.equal(listen("Billie Eilish bad guy", "Billie Eilish", "bad guy", ["Billie Eilish & Justin Bieber - bad guy"]), "same", "آهنگ ۴");
  assert.equal(listen("هایده سوغاتی", "هایده", "سوغاتی", ["هایده - Soghati"]), "same", "آهنگ ۱۹");
  assert.equal(listen("Daft Punk Get Lucky", "Daft Punk", "Get Lucky", ["Daft Punk Feat. Pharrell Williams & Nile Rodgers - Get Lucky (Radio Edit)"]), "same", "آهنگ ۱۲");

  const translated = "Homayoun Shajarian & Tahmoures Pournazeri - Why Did You Leave Me?";
  assert.equal(listen("همایون شجریان چرا رفتی", "همایون شجریان", "چرا رفتی", Array(3).fill(translated)), "unknown", "آهنگ ۲۵");
  assert.equal(listen("Кино Группа крови", "Кино", "Группа крови", Array(3).fill("Viktor Tsoi - Gruppa krovi")), "unknown", "دو خط متفاوت");
  assert.equal(listen("Imagine Dragons Believer", "Imagine Dragons", "Believer", ["Imagine Dragons - Believer (Live)", "Imagine Dragons - Thunder", "Imagine Dragons - Thunder"], { offsets: [100, 500, 900] }), "unknown", "آهنگ دیگرِ همان خواننده با جای نامعلوم تکه‌ها");
  assert.equal(listen("Imagine Dragons Believer", "Imagine Dragons", "Believer", [null, "Kidomet - Believer", null]), "unknown", "یک تکه کافی نیست");
  assert.equal(listen("Adele Hello", "Adele", "Hello", ["A - B", "C - D", "E - F"]), "unknown", "سه نام مختلف");
  assert.equal(listen("Adele Hello", "Adele", "Hello", [null, null, null]), "unknown", "شزم چیزی نشناخت");
});

await test("شزم: ریمیکسِ خودِ خواننده که همان صدا را دارد، نسخهٔ اصلی را رد نمی‌کند", () => {
  const remix = "Rihanna - Diamonds (Remix) [feat. Kanye West]";
  const verdict = (names, offsets) => listen("Rihanna Diamonds", "Rihanna", "Diamonds", names, { offsets });
  assert.equal(verdict([remix, remix, null], [122, 178, null]), "unknown", "۵۲ ثانیه جابه‌جا: فقط تکهٔ مشترک است");
  assert.equal(verdict([remix, remix, null], [70, 126, null]), "unknown", "تکهٔ سوم بی‌جواب مانده؛ شاید نسخهٔ اصلی باشد");
  assert.equal(verdict([remix, remix, remix], [70, 126, 196]), "other", "هر سه تکه ریمیکس است");
  assert.equal(listen("سیروان خسروی قاب عکس خالی", "سیروان خسروی", "قاب عکس خالی",
    Array(3).fill("Kahzad Tehrani - Nab Cast EP 78"), { shift: 1_400 }), "unknown", "پادکستی که این آهنگ وسطش پخش شده");
});

await test("شزم: انتشار دیگری از همان خواننده یا نام قلابی روی ضبط اصلی، دلیل رد نیست", () => {
  for (const release of ["Take On Me (2015 Remastered Version)", 'Take On Me (1984 7" Version)', "Take On Me (Edit)"]) {
    assert.equal(listen("a-ha Take On Me", "a-ha", "Take On Me", Array(3).fill(`a-ha - ${release}`)), "same", release);
  }
  assert.equal(listen("a-ha Take On Me", "a-ha", "Take On Me", Array(3).fill("a-ha - Take On Me (Live Version)")), "other");
  assert.equal(listen("a-ha Take On Me", "a-ha", "Take On Me", Array(3).fill("a-ha - Take On Me (Karaoke Version)")), "other");
  // هر دو فایل با پیش‌نمایش رسمی مقایسه شدند و ضبط اصلی بودند
  const raj = "Raj Yadav - Rangdari Pe Raj";
  assert.equal(listen("Hozier Take Me to Church", "Hozier", "Take Me to Church", [raj, null, raj]), "unknown");
  assert.equal(listen("Coldplay Yellow", "Coldplay", "Yellow", ["DJ Aristocat - Yellow / I Need a Beat", "LoLo - FERNET HIELO", "LoLo - FERNET HIELO"]), "unknown");
  // خواننده‌ای که اسمش در نام آهنگِ کاور آمده باز هم کاور است؛ دو تکه بس است
  assert.equal(listen("Harry Styles As It Was", "Harry Styles", "As It Was", [null, "Ilse Houben - As it was", "Ilse Houben - As it was"]), "other");
  assert.equal(listen("Sam Smith Stay With Me", "Sam Smith", "Stay With Me", ["Music Vault - Stay With Me (Oringially Performed by Sam Smith)", null, "Music Vault - Stay With Me (Oringially Performed by Sam Smith)"]), "other");
});

await test("شزم: کاربر خودش کاور یا کنسرت خواسته، نامِ نسخهٔ دیگر دلیل رد نیست", () => {
  assert.equal(listen("Adele Hello instrumental", "Adele", "Hello", Array(3).fill("Justrumental - Hello Instrumental Version")), "unknown");
  assert.equal(listen("محسن یگانه بهت قول میدم کنسرت", "محسن یگانه", "بهت قول میدم", Array(3).fill("Mohsen Yeganeh - Behet Ghol Midam Live Version")), "unknown");
});

await test("آهنگ ۱: بعد از رد شدن فایل اول، همان جستجو نتیجهٔ درستِ بعدی را هم می‌دهد", async () => {
  const listing = [
    lockedItem("Hello", "Adele", 296), scItem("ADELE - HELLO❤", "Mayra Oliveira", 282), scItem("Hello", "Hello Adele", 291),
  ];
  await withSongs({ search: () => listing }, async () => {
    const first = await m.searchSoundCloudMp3({ artist: "Adele", title: "Hello", identifiedBy: "youtube" }, "Adele Hello");
    assert.equal(first?.durationSec, 291);
    const second = await first.next();
    assert.equal(second?.durationSec, 282);
    assert.equal(second.match.basis, "text");
    assert.equal((await second.next()) ?? null, null);
  });
});

await test("آهنگ ۱۲: مدتِ نسخهٔ بلندِ آلبوم در یوتیوب، تک‌آهنگِ رسمیِ همان خواننده را رد نمی‌کند", async () => {
  const guests = "(feat. Pharrell Williams and Nile Rodgers)";
  const album = lockedItem(`Get Lucky ${guests}`, "Daft Punk", 370);
  const single = lockedItem("Get Lucky (Radio Edit - feat. Pharrell Williams and Nile Rodgers)", "Daft Punk", 248);
  const upload = scItem("Get Lucky [Original Version] - Daft Punk", "DJ KB", 246);
  const remix = scItem("Daft Punk - Get Lucky (Pretty Pink Edit) [Free Download]", "Pretty Pink", 249);
  const pick = (durationSec, listing, extra) =>
    pickFrom("Daft Punk Get Lucky", "Daft Punk", "Get Lucky ft. Pharrell Williams, Nile Rodgers", listing, { durationSec, ...extra });
  for (const youtube of [248, 369]) {
    const hit = await pick(youtube, [album, single, remix, upload]);
    assert.equal(hit?.durationSec, 246, `یوتیوب ${youtube} ثانیه`);
    assert.ok(hit.match.confidence >= 1);
  }
  assert.equal((await pick(369, [album, single, upload, scItem("Daft Punk - Get Lucky", "someone", 368, [96])]))?.durationSec, 368, "هم‌مدتِ یوتیوب جلوتر است");
  assert.equal(await pick(369, [album, upload]), null, "بدون نسخهٔ رسمیِ کوتاه، فایل کوتاه بریده حساب می‌شود");
  assert.equal(await pick(369, [album, single, upload], { identifiedBy: "spotify" }), null, "مدت اسپاتیفای دقیقاً همان ضبط است");
});

await test("ویدیوی خیلی بلندِ یوتیوب آهنگ را گم نمی‌کند وقتی مدت رسمی معلوم است (آهنگ ۳)", async () => {
  const official = lockedItem("Shape of You", "Ed Sheeran", 234);
  const upload = scItem("Ed Sheeran - Shape Of You (Original)", "M.A.P. videos", 218, [96]);
  const long = scItem("Ed Sheeran - Shape Of You", "someone", 330, [160]);
  const pick = (durationSec, listing) => pickFrom("Ed Sheeran Shape of You", "Ed Sheeran", "Shape of You", listing, { durationSec });
  for (const durationSec of [234, 263, 320, 420, 700]) {
    assert.equal((await pick(durationSec, [official, long, upload]))?.durationSec, 218, `یوتیوب ${durationSec} ثانیه`);
  }
  // بدون مدت رسمی فقط مدت یوتیوب را داریم؛ لینکِ دقیق هم مدت خودش را نگه می‌دارد
  assert.equal(await pick(420, [upload]), null);
  assert.equal(await pickFrom("Ed Sheeran Shape of You", "Ed Sheeran", "Shape of You", [official, upload], { durationSec: 320, identifiedBy: "spotify" }), null);
  // آهنگ ایرانی با مدت رسمی رد نمی‌شود، پس سقفِ مدت یوتیوب باید برایش بماند
  assert.equal(await pickFrom("گوگوش پل", "گوگوش", "پل", [lockedItem("پل", "گوگوش", 349), scItem("پل - گوگوش", "someone", 900)], { durationSec: 349 }), null);
  // آهنگ ۲۰: ویدیوی یوتیوب اجرای تلویزیونیِ بلندی است؛ مدت و نام آن مرجع نیست
  const lion = await pickFrom("ابی پوست شیر", "MBC PERSIA", "اجرایی زیبا از آهنگ پوست شیر با صدای ابی", [scItem("ابی پوست شیر", "mitra a", 200, [96])], { durationSec: 420 });
  assert.equal(lion?.durationSec, 200);
  // تیزر یک‌دقیقه‌ایِ خودِ خواننده مرجع مدت نیست
  assert.equal((await pick(234, [lockedItem("Shape of You", "Ed Sheeran", 62), upload]))?.durationSec, 218);
});

await test("نام‌هایی مثل Daft Punk و Taylor Swift در جستجو نصفه نمی‌شوند", async () => {
  const searches = [];
  await withSongs({ youtube: [], search: (query) => { searches.push(query); return []; } }, async () => {
    await m.searchSoundCloudMp3({ artist: "Daft Punk", title: "Get Lucky (feat. Pharrell Williams)", identifiedBy: "youtube" }, "Daft Punk Get Lucky");
    await m.searchSoundCloudMp3({ artist: "Taylor Swift", title: "Shake It Off ft. Someone", identifiedBy: "youtube" });
  });
  assert.ok(searches.length >= 2);
  for (const query of searches) assert.doesNotMatch(query, /^(?:Da|Taylor Swi) /, query);
});

} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outFile, { force: true });
}
console.log(failures === 0 ? "\nهمهٔ تست‌های موتور موزیک سبز شدند. ✅" : `\n${failures} تست ناموفق ❌`);
process.exit(failures === 0 ? 0 : 1);
