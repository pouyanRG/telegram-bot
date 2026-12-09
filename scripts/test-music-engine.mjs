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
import { createCipheriv, randomBytes } from "node:crypto";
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
    `export * from ${JSON.stringify(join(root, "lib/music/cobalt"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/providers"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/shazam"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/cache"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/pipeline"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/race"))};`,
    `export { deliverMusicResolution, detectAudioContainerExt, hasValidAudioSignature, isBogusUpstreamPayload, fetchCoverBuffer, transcodeWebmToM4a, setHandlerFfmpegForTests, buildMusicCaptionHtml, detectId3v2TagSize, stripId3v2Tag, buildId3v2Tag, prepareAudioThumbnail, scaleCoverToJpeg, createId3RewrittenMp3Stream } from ${JSON.stringify(join(root, "lib/music/handler"))};`,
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
            return { path: join(root, imp.slice(2)).replace(/\.ts$/, "") };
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

// ---------- In-memory Redis & Drizzle mocks ----------
function createMockRedis() {
  const store = new Map();
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value) {
      store.set(key, value);
      return "OK";
    },
    async del(...keys) {
      let count = 0;
      for (const k of keys) {
        if (store.delete(k)) count++;
      }
      return count;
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
            return filtered.slice(0, 1).map((obj) => cols.map((c) => obj[c] ?? null));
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
            return list.slice(0, 1).map((obj) => cols.map((c) => obj[c] ?? null));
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
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].url, "https://music-fa.com/music/mohsen-chavoshi-kooh/");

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

await test("cobalt client: پشتیبانی از tunnel، picker، error و آدرس نسبی", async () => {
  m.setCobaltFetchForTests(async () =>
    new Response(
      JSON.stringify({ status: "picker", audio: "/tunnel?id=abc123" }),
      { status: 200, headers: { "content-type": "application/json" } }
    )
  );
  const res1 = await m.fetchCobaltMp3("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.ok(res1);
  assert.equal(res1.mp3Url, "https://api.cobalt.tools/tunnel?id=abc123");

  m.setCobaltFetchForTests(async () =>
    new Response(JSON.stringify({ status: "error", error: { code: "error.api.link.invalid" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );
  const res2 = await m.fetchCobaltMp3("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(res2, null);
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
  assert.equal(faRes.kind, "sourced");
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
    "شادمهر عقیلی تقدیر"
  );
  redis.store.clear();

  // Next lookup hits Supabase DB and warms Redis!
  const hitFromDb = await m.resolveMusicFromText("شادمهر عقیلی تقدیر");
  assert.equal(hitFromDb.kind, "cache-hit");
  assert.equal(hitFromDb.entry.telegramFileId, "tg_cached_fa_320");
  assert.ok(redis.store.size > 0, "باید بعد از DB hit ردیس هم گرم شود");

  // 2) Persian fallback to Cobalt when Persian site has no match
  m.setPersianFetchForTests(async () => new Response("<html><body>نتیجه‌ای یافت نشد</body></html>", { status: 200 }));
  m.setCobaltFetchForTests(async () =>
    new Response(JSON.stringify({ status: "redirect", url: "https://cdn.cobalt.tools/persian-fallback.mp3" }), {
      status: 200,
    })
  );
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
  assert.equal(fallbackRes.kind, "sourced");
  assert.equal(fallbackRes.mp3.source, "cobalt");
  assert.equal(fallbackRes.mp3.mp3Url, "https://cdn.cobalt.tools/persian-fallback.mp3");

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

await test("zero-config multi-provider: استخراج مستقیم MP3 از SaveTube، SoundCloud و JioSaavn بدون Cobalt", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);
  m.setCobaltFetchForTests(null); // Simulate zero-config Vercel where COBALT_API_URL is unset!

  // Helper to encrypt SaveTube AES-128-CBC payload
  const encryptSaveTube = (obj) => {
    const iv = randomBytes(16);
    const key = Buffer.from("C5D58EF67A7584E4A29F6C35BBC4EB12", "hex");
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(obj), "utf8"), cipher.final()]);
    return Buffer.concat([iv, enc]).toString("base64");
  };

  // 1) Foreign song via SaveTube 320kbps MP3 + SoundCloud fallback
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

  m.setProviderFetchForTests(async (url, init) => {
    if (url === "https://media.savetube.vip/api/random-cdn") {
      return new Response(JSON.stringify({ cdn: "cdn51.savetube.su" }), { status: 200 });
    }
    if (url === "https://cdn51.savetube.su/v2/info") {
      return new Response(
        JSON.stringify({
          data: encryptSaveTube({ key: "st_key_daft", title: "Instant Crush", duration: 337 }),
        }),
        { status: 200 }
      );
    }
    if (url === "https://cdn51.savetube.su/download") {
      const body = JSON.parse(String(init?.body || "{}"));
      if (body.quality === "320") {
        return new Response(
          JSON.stringify({ data: { downloadUrl: "https://cdn51.savetube.su/dl/instant-crush-320.mp3" } }),
          { status: 200 }
        );
      }
    }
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
  // Faster validated source can win; the slower catalog hit remains a fallback.
  const foreignAlternatives = await foreignRes.pendingFallbacks;
  const foreignSources = [foreignRes.mp3, ...foreignRes.fallbacks, ...foreignAlternatives];
  assert.ok(foreignSources.some((item) => item.source === "soundcloud" && item.mp3Url === "https://cf-media.sndcdn.com/instant-crush-full.128.mp3"));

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
  await shayeaRes.pendingFallbacks;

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

await test("jiosaavn auth & mirrors + soundcloud widget: بدون des-ecb و با ریلکس مدت زمان", async () => {
  // 1) Official JioSaavn search.getResults -> song.generateAuthToken (bitrate=320) + 45s duration diff tolerance
  m.setProviderFetchForTests(async (url) => {
    if (url.includes("search.getResults")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "js123",
              title: "Calm Down",
              subtitle: "Rema",
              more_info: {
                encrypted_media_url: "enc_token_value",
                duration: "239",
                "320kbps": "true",
                singers: "Rema",
                artistMap: { primary_artists: [{ name: "Rema" }] },
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.includes("song.generateAuthToken")) {
      return new Response(
        JSON.stringify({
          auth_url: "https://aac.saavncdn.com/123/calm_down_320.mp4?Expires=9999",
          type: "mp4",
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  // 280s target vs 239s JioSaavn track => 41s diff (< 60s relaxed window!)
  const jsAuth = await m.fetchJioSaavnMp3("Rema", "Calm Down (Official Video)", 280);
  assert.ok(jsAuth);
  assert.equal(jsAuth.source, "jiosaavn");
  assert.equal(jsAuth.fileExtension, "m4a");
  assert.equal(jsAuth.qualityLabel, "320kbps");
  assert.ok(jsAuth.mp3Url.includes("calm_down_320.mp4"));

  // 2) Fallback to saavn.dev mirror when official JioSaavn fails
  m.setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://saavn.dev/api/search/songs")) {
      return new Response(
        JSON.stringify({
          data: {
            results: [
              {
                name: "Levitating",
                duration: 203,
                artists: { primary: [{ name: "Dua Lipa" }] },
                downloadUrl: [
                  { quality: "160kbps", url: "https://aac.saavncdn.com/lev_160.mp4" },
                  { quality: "320kbps", url: "https://aac.saavncdn.com/lev_320.mp4" },
                ],
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("down", { status: 503 });
  });

  const jsMirror = await m.fetchJioSaavnMp3("Dua Lipa", "Levitating [Lyrics]", undefined);
  assert.ok(jsMirror);
  assert.equal(jsMirror.mp3Url, "https://aac.saavncdn.com/lev_320.mp4");
  assert.equal(jsMirror.qualityLabel, "320kbps");

  // 3) SoundCloud lightweight widget client_id scraping when m.soundcloud.com is blocked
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
  m.setProviderFetchForTests(null);
});

await test("youtube extractors: OceanSaver (poll 10x), CnvMP3 و Piped audioStreams", async () => {
  m.setOceanSaverPollDelayForTests(0);
  let pollCount = 0;

  // 1) OceanSaver polling up to success === 1 after 4 pending polls
  m.setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://p.oceansaver.in/ajax/download.php")) {
      return new Response(JSON.stringify({ success: true, id: "os_job_99" }), { status: 200 });
    }
    if (url.startsWith("https://p.oceansaver.in/ajax/progress.php?id=os_job_99")) {
      pollCount++;
      if (pollCount < 4) {
        return new Response(JSON.stringify({ success: 0, progress: pollCount * 250 }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ success: 1, download_url: "https://cdn.oceansaver.example/audio-os.mp3" }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const osHit = await m.fetchOceanSaverMp3("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "Test Track");
  assert.ok(osHit);
  assert.equal(osHit.source, "youtube-converter");
  assert.equal(pollCount, 4);
  assert.equal(osHit.mp3Url, "https://cdn.oceansaver.example/audio-os.mp3");

  // 2) CnvMP3 check_database -> download_video_ucep.php
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://cnvmp3.com/check_database.php") {
      return new Response(JSON.stringify({ success: false }), { status: 200 });
    }
    if (url === "https://cnvmp3.com/download_video_ucep.php") {
      return new Response(
        JSON.stringify({ success: true, download_link: "https://dl.cnvmp3.com/files/dQw4w9WgXcQ.mp3" }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const cnvHit = await m.fetchCnvMp3("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "Test Track");
  assert.ok(cnvHit);
  assert.equal(cnvHit.source, "cnvmp3");
  assert.equal(cnvHit.mp3Url, "https://dl.cnvmp3.com/files/dQw4w9WgXcQ.mp3");

  // 3) Piped prefers audio/mp4 (m4a) over opus/webm at best bitrate
  m.setProviderFetchForTests(async (url) => {
    if (url === "https://pipedapi.kavin.rocks/streams/dQw4w9WgXcQ") {
      return new Response(
        JSON.stringify({
          title: "Never Gonna Give You Up",
          duration: 213,
          audioStreams: [
            { url: "https://piped-proxy.example/opus.webm", mimeType: "audio/webm", bitrate: 160000 },
            { url: "https://piped-proxy.example/aac-low.m4a", mimeType: "audio/mp4", bitrate: 48000 },
            { url: "https://piped-proxy.example/aac-hq.m4a", mimeType: "audio/mp4", bitrate: 130000 },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const pipedHit = await m.fetchPipedAudio("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.ok(pipedHit);
  assert.equal(pipedHit.source, "piped");
  assert.equal(pipedHit.fileExtension, "m4a");
  assert.equal(pipedHit.mp3Url, "https://piped-proxy.example/aac-hq.m4a");
  assert.equal(pipedHit.preferStreamUpload, true);

  m.setOceanSaverPollDelayForTests(null);
  m.setProviderFetchForTests(null);
});

await test("link inputs pipeline: لینک‌های YouTube Music، Spotify و SoundCloud", async () => {
  const redis = createMockRedis();
  const db = createMockDb();
  m.setRedisForTests(redis);
  m.setDbForTests(db);
  m.setCobaltFetchForTests(null);

  // 1) YouTube Music URL -> oembed + Piped audio stream
  m.setProviderFetchForTests(async (url) => {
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
    if (url === "https://pipedapi.kavin.rocks/streams/1G4isv_Fylg") {
      return new Response(
        JSON.stringify({
          duration: 278,
          audioStreams: [
            { url: "https://piped.example/paradise.m4a", mimeType: "audio/mp4", bitrate: 128000 },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const ytLinkRes = await m.resolveMusicFromText("https://music.youtube.com/watch?v=1G4isv_Fylg&feature=share");
  assert.equal(ytLinkRes.kind, "sourced");
  assert.equal(ytLinkRes.track.artist, "Coldplay");
  assert.equal(ytLinkRes.track.title, "Paradise");
  assert.equal(ytLinkRes.mp3.source, "piped");
  assert.equal(ytLinkRes.mp3.mp3Url, "https://piped.example/paradise.m4a");

  // 2) Spotify Track URL -> oembed + embed/track -> YouTube -> CnvMP3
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
      return new Response(
        JSON.stringify({ success: true, data: { download_link: "https://cnvmp3.com/dl/blinding.mp3" } }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const spotifyRes = await m.resolveMusicFromText("https://open.spotify.com/intl-de/track/0VjIjW4GlUZAMYd2vXMi3b?si=1234");
  assert.equal(spotifyRes.kind, "sourced");
  assert.equal(spotifyRes.track.artist, "The Weeknd");
  assert.equal(spotifyRes.track.title, "Blinding Lights");
  assert.equal(spotifyRes.mp3.source, "cnvmp3");
  assert.equal(spotifyRes.mp3.mp3Url, "https://cnvmp3.com/dl/blinding.mp3");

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

  // And searchPersianMp3 automatically falls back to WP REST when ?s= HTML has no match
  const endToEndWp = await m.searchPersianMp3("علی یاسینی ماه");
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
    "https://open.spotify.com/track/1eyzqe2QqGZUmfcPZtrIyt"
  );
  assert.ok(db.cacheRows.size >= 1, "کلید alias باید در جدول cache دیتابیس ذخیره شود");

  m.setRedisForTests(null); // Disable Redis completely!
  const dbAliasHit = await m.lookupMusicByQueryAlias("https://open.spotify.com/track/1eyzqe2QqGZUmfcPZtrIyt");
  assert.ok(dbAliasHit);
  assert.equal(dbAliasHit.telegramFileId, "tg_m83_alias_test");

  await m.invalidateMusicCache(
    "track:m83 - midnight city",
    null,
    "https://open.spotify.com/track/1eyzqe2QqGZUmfcPZtrIyt"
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

  // 3) transcodeWebmToM4a uses -vn -c:a aac -b:a 192k and falls back safely when ffmpeg missing
  let capturedArgs = null;
  m.setHandlerFfmpegForTests(async (args) => {
    capturedArgs = args;
    const outPath = args[args.length - 1];
    await writeFile(outPath, Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]));
  });
  const m4aOut = await m.transcodeWebmToM4a(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]));
  assert.ok(m4aOut);
  assert.ok(capturedArgs.includes("-vn") && capturedArgs.includes("aac") && capturedArgs.includes("192k"));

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
  assert.ok(tag.includes(Buffer.from("Shape of You", "latin1")));
  assert.ok(tag.includes(Buffer.from("Ed Sheeran", "latin1")));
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
  assert.equal(m.buildId3v2Tag({ title: "Unknown Track", artist: "Unknown Artist" }), null);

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

await test("استریم MP3 با بازنویسی تگ: حذف هدر قبلی و درج تگ تازه (stream upload)", async () => {
  const cover = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x11, 0x22, 0xff, 0xd9]);
  const tag = m.buildId3v2Tag({ title: "Viva La Vida", artist: "Coldplay", coverJpeg: cover });
  const adTag = m.buildId3v2Tag({ title: "MUSIC-FA.TLD", artist: "MUSIC-FA" });
  const frame1 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0xaa, 0xbb, 0xcc, 0xdd]);
  const frame2 = Buffer.from([0xff, 0xfb, 0x90, 0x01, 0x11, 0x22, 0x33, 0x44]);
  const dirty = Buffer.concat([adTag, frame1, frame2]);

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
  assert.equal(m.detectId3v2TagSize(result), tag.length - 10);
  assert.equal(result.subarray(0, tag.length).equals(tag), true, "تگ تازه باید دقیقاً در ابتدای استریم باشد");
  assert.equal(result.subarray(tag.length).equals(Buffer.concat([frame1, frame2])), true);
  assert.ok(!result.includes(Buffer.from("MUSIC-FA", "latin1")));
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

await test("pipeline: اعمال غنی‌سازی روی آهنگ (تاریخ، کاور، نام استاندارد و کش‌کی کلید)", async () => {
  const base = {
    title: "Shape of You (Official Video)",
    artist: "edsheeranVEVO",
    cacheKey: "track:edsheeranvevo - shape of you",
    isPersian: false,
    identifiedBy: "youtube",
    coverUrl: "https://i.ytimg.com/vi/x/hqdefault.jpg",
  };

  // تطابق مطمئن: نام استاندارد + تاریخ + کاور iTunes و بازمحاسبهٔ cacheKey
  const strong = m.applyMetadataEnrichment(base, {
    artist: "Ed Sheeran",
    title: "Shape of You",
    releaseDate: "2017-01-06",
    coverUrl: "https://mzstatic.example/600x600bb.jpg",
    coverThumbUrl: "https://mzstatic.example/300x300bb.jpg",
    matched: true,
  });
  assert.equal(strong.artist, "Ed Sheeran");
  assert.equal(strong.title, "Shape of You");
  assert.equal(strong.releaseDate, "2017-01-06");
  assert.equal(strong.coverUrl, "https://mzstatic.example/600x600bb.jpg");
  assert.equal(strong.coverThumbUrl, "https://mzstatic.example/300x300bb.jpg");
  assert.equal(strong.cacheKey, m.buildTrackCacheKey("Ed Sheeran", "Shape of You", undefined));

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

await test("تاریخ انتشار از منابع موجود: Spotify، SoundCloud، JioSaavn، Shazam و سایت فارسی", async () => {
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

  // 2) JioSaavn: more_info.release_date
  m.setProviderFetchForTests(async (url) => {
    if (url.includes("search.getResults")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: "js9",
              title: "Calm Down",
              subtitle: "Rema",
              image: "https://aac.saavncdn.com/artists/500x500.jpg",
              more_info: {
                encrypted_media_url: "enc_token_value",
                duration: "239",
                release_date: "2022-05-04",
                "320kbps": "true",
                singers: "Rema",
                artistMap: { primary_artists: [{ name: "Rema" }] },
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (url.includes("song.generateAuthToken")) {
      return new Response(
        JSON.stringify({ auth_url: "https://aac.saavncdn.com/123/calm_320.mp4", type: "mp4" }),
        { status: 200 }
      );
    }
    return new Response("nope", { status: 404 });
  });
  const js = await m.fetchJioSaavnMp3("Rema", "Calm Down", 239);
  assert.ok(js);
  assert.equal(js.releaseDate, "2022-05-04");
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

// ---------- رگرسیون P0/P1/P2: ماتریس شکست بخش E گزارش MUSIC-AI-REPORT ----------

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
  // با youtubeId، هویت دقیق ویدیو وارد کلید می‌شود
  assert.ok(m.buildTrackCacheKey("", "Kooh", "vid12345678").endsWith(":vid12345678"));
  // ارقام فارسی و لاتین یک کلید می‌سازند
  assert.equal(
    m.buildTrackCacheKey("گروه", "آهنگ ۳۲۰"),
    m.buildTrackCacheKey("گروه", "آهنگ 320")
  );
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

  // امتیاز مدت‌زمان معتبر (+۴۰) به‌تنهایی از آستانهٔ ۲۰ رد می‌شود؛ با صفر تطابق توکن نباید پذیرفته شود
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

  const hit = await m.searchPersianMp3("محسن چاوشی کوه");
  assert.ok(hit);
  assert.equal(hit.mp3Url, "https://dl.musics-fa.com/kooh-320.mp3");
  assert.ok((hit.matchScore ?? 0) > 110, `matchScore=${hit.matchScore}`);
  m.setPersianFetchForTests(null);
});

await test("shazam fallback: نام فایل «Artist - Title» وقتی شناسایی صوتی شکست می‌خورد", async () => {
  m.setShazamFactoryForTests(() => ({
    recognise: async () => ({}),
  }));
  const hit = await m.identifyWithShazam(Buffer.from("fake audio bytes"), {
    durationSec: 5,
    filenameHint: "Mohsen Chavoshi - Kooh.mp3",
  });
  assert.ok(hit);
  assert.equal(hit.artist, "Mohsen Chavoshi");
  assert.equal(hit.title, "Kooh");

  const noHint = await m.identifyWithShazam(Buffer.from("fake audio bytes"), {
    durationSec: 5,
    filenameHint: "kooh.mp3",
  });
  assert.equal(noHint, null);
  m.setShazamFactoryForTests(null);
});

await test("cache alias guard: برای ورودی شعری alias ثبت نمی‌شود مگر با allowLyricAlias", async () => {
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

  await m.saveMusicCache(entry, lyric);
  assert.equal(await m.lookupMusicByQueryAlias(lyric), null);

  await m.saveMusicCache(entry, lyric, { allowLyricAlias: true });
  const hit = await m.lookupMusicByQueryAlias(lyric);
  assert.ok(hit);
  assert.equal(hit.telegramFileId, "tg_kooh_alias_test");

  // کوئری معمولی خواننده+آهنگ همیشه alias می‌گیرد
  await m.saveMusicCache(entry, "Mohsen Chavoshi Kooh");
  assert.ok(await m.lookupMusicByQueryAlias("Mohsen Chavoshi Kooh"));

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

  // alias شعری (حتی با allowLyricAlias در ذخیره) در پایپ‌لاین خوانده نمی‌شود:
  // LRCLIB ترک دیگری را برمی‌گرداند و هیچ منبعی صوت ندارد، پس نتیجه not-found است نه cache-hit
  await m.saveMusicCache(entry, lyric, { allowLyricAlias: true });
  assert.ok(await m.lookupMusicByQueryAlias(lyric), "alias در لایهٔ کش ذخیره شده است");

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
  await m.saveMusicCache(entry, "Mohsen Chavoshi Kooh");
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
  assert.equal(m.classifyUserInput("این یک جمله معمولی با چند کلمه است").kind, "search_phrase");
  assert.equal(m.classifyUserInput("دلت تنگ شده\nبارون میباره").kind, "lyrics");
  // ساخت‌یافته: Happier محبوب‌تر است ولی عنوانش Lovely نیست → حذف می‌شود
  const picked = m.pickBestSpotifyTrack(refs, { artist: "Billie Eilish", title: "Lovely" });
  assert.ok(picked);
  assert.equal(picked.spotifyId, "sp_lovely");
  assert.equal(picked.title, "lovely");
  assert.equal(picked.durationSec, 200);
  assert.equal(picked.coverUrl, "https://i.scdn.co/image/lovely");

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
      cacheKey: m.buildTrackCacheKey("Billie Eilish", "lovely"),
      title: "lovely",
      artist: "Billie Eilish",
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

await test("regression: independent title/artist, typo, partial title and instrumental", async () => {
  const ref = (artist, title) => ({ spotifyId: title, spotifyUrl: "", artist, title });
  const pick = (artist, title, candidates) => m.pickBestSpotifyTrack(candidates, {artist, title});
  assert.equal(pick("Koorosh", "Ba Man Beraghs", [ref("Koorosh", "Befuckam")]), null);
  assert.ok(pick("Koorosh", "Ba Man Beraghs", [ref("Koorosh, Saaren", "Ba Man Beraghs")]));
  assert.equal(pick("Mohsen Chavoshi", "Saat Divari", [ref("Unknown Artist", "Unrelated")]), null);
  assert.equal(pick("Leonard Cohen", "Hallelujah", [ref("Leonard Cohen", "Hallelujah Instrumental")]), null);
  assert.ok(pick("Billie Eilish", "Lovley", [ref("Billie Eilish", "Lovely")]));
  assert.ok(pick("Queen", "Rhapsody", [ref("Queen", "Bohemian Rhapsody")]));
  assert.equal(pick("Billie Eilish", "Lovely", [ref("Billie Eilish", "Lovely Day")]), null);
  assert.equal(m.normalizeMusicText("كـي\u200c  ي"), "کـی ی");
});

await test("regression: youtube rejects wrong title and instrumental even if official", async () => {
  const video = (id, title, artist, song) => ({ id, title, duration: 240000, live: false, shorts: false, channel: { name: artist, verified: true }, music: [{artist, title: song}] });
  try {
    m.setYoutubeSearchForTests(async () => [video("bad", "Koorosh - Befuckam Official Audio", "Koorosh", "Befuckam")]);
    assert.equal(await m.searchYoutubeTrack("Koorosh - Ba Man Beraghs"), null);
    m.setYoutubeSearchForTests(async () => [video("bad", "Leonard Cohen - Hallelujah instrumental", "Leonard Cohen", "Hallelujah")]);
    assert.equal(await m.searchYoutubeTrack("Leonard Cohen - Hallelujah"), null);
  } finally { m.setYoutubeSearchForTests(null); }
});

await test("provider race: fast hit does not wait for a slower hit; late hit remains available", async () => {
  const start = Date.now();
  const fast = new Promise((resolve) => setTimeout(() => resolve("fast"), 10));
  const slow = new Promise((resolve) => setTimeout(() => resolve("slow"), 500));
  const result = await m.raceProviderResults([fast, slow], 1200);
  assert.equal(result.first, "fast");
  assert.ok(Date.now() - start < 400, "fast result waited for slow provider");
  assert.deepEqual(await result.pending, ["slow"]);
});

await test("provider race: failures, deadline, and abort are bounded", async () => {
  const never = new Promise(() => {});
  const start = Date.now();
  assert.equal(await m.raceProviderResults([Promise.reject(new Error("down")), never], 35), null);
  assert.ok(Date.now() - start < 500);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 10);
  assert.equal(await m.raceProviderResults([never], 5000, controller.signal), null);
  const first = await m.raceProviderResults([Promise.resolve("ok"), never], 35);
  assert.equal(first.first, "ok");
  assert.deepEqual(await first.pending, []);
});

await test("provider race: short ranking grace does not discard delayed fallback", async () => {
  const result = await m.raceProviderResults([
    Promise.resolve({ score: 1 }),
    new Promise((resolve) => setTimeout(() => resolve({ score: 2 }), 5)),
    new Promise((resolve) => setTimeout(() => resolve({ score: 3 }), 65)),
  ], 200, undefined, { graceMs: 20, rank: (x) => x.score });
  assert.equal(result.first.score, 2);
  assert.deepEqual((await result.pending).map((x) => x.score), [1, 3]);
});

await test("persian providers: a stalled site does not block a fast match and late match is retained", async () => {
  const search = `<article><h2><a href="/kooh/">دانلود آهنگ محسن چاوشی کوه</a></h2></article>`;
  const post = `<h1>محسن چاوشی - کوه</h1><a href="https://cdn.example.com/kooh-320.mp3">کیفیت 320</a>`;
  try {
    m.setPersianFetchForTests(async (url) => {
      if (String(url).includes("musics-fa.com")) await new Promise((resolve) => setTimeout(resolve, 500));
      return new Response(String(url).includes("?s=") ? search : post, { status: 200 });
    });
    const start = Date.now();
    const result = await m.searchPersianMp3Results("محسن چاوشی کوه");
    assert.ok(result?.first);
    assert.ok(Date.now() - start < 400, "fast Persian site waited for slow site");
    assert.ok((await result.pending).length >= 1);
  } finally { m.setPersianFetchForTests(null); }
});

await test("provider race: wrong fast hit and thrown errors cannot beat a late valid hit", async () => {
  const race = await m.raceProviderResults([
    Promise.resolve({ title: "Befuckam" }),
    Promise.reject(new Error("provider error")),
    new Promise((resolve) => setTimeout(() => resolve({ title: "Ba Man Beraghs" }), 25)),
  ], 200, undefined, { accept: (x) => x.title === "Ba Man Beraghs" });
  assert.equal(race.first.title, "Ba Man Beraghs");
  assert.deepEqual(await race.pending, []);
});

await test("provider race: cancellation during grace does not select stale result", async () => {
  const controller = new AbortController();
  const result = m.raceProviderResults([Promise.resolve("stale"), new Promise(() => {})], 500, controller.signal, { graceMs: 100 });
  setTimeout(() => controller.abort(), 10);
  assert.equal(await result, null);
});

await test("provider network: abort propagates to in-flight fetches", async () => {
  const controller = new AbortController();
  const observed = [];
  try {
    m.setProviderFetchForTests(async (_url, init) => {
      observed.push(init.signal);
      return await new Promise((resolve, reject) => {
        if (init.signal.aborted) reject(new Error("aborted"));
        else init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const track = { title: "Hallelujah", artist: "Leonard Cohen", isPersian: false, identifiedBy: "query", cacheKey: "test", youtubeUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" };
    const pending = m.resolveMultiProviderAudio(track, { signal: controller.signal, skipCatalog: true });
    await new Promise((resolve) => setTimeout(resolve, 15));
    controller.abort();
    assert.equal(await pending, null);
    assert.ok(observed.length > 0);
    assert.ok(observed.every((signal) => signal.aborted));
  } finally { m.setProviderFetchForTests(null); }
});

await test("persian race: wrong fast provider is rejected before correct slower provider", async () => {
  try {
    m.setPersianFetchForTests(async (url) => {
      const u = String(url);
      const correct = u.includes("musics-fa.com");
      if (correct) await new Promise((resolve) => setTimeout(resolve, 30));
      if (u.includes("?s=")) return new Response(`<article><h2><a href="/song/">دانلود آهنگ محسن چاوشی کوه</a></h2></article>`, { status: 200 });
      return new Response(correct
        ? `<h1>محسن چاوشی - کوه</h1><a href="https://dl.example.com/right.mp3">320</a>`
        : `<h1>محسن چاوشی - نامرتبط</h1><a href="https://dl.example.com/wrong.mp3">320</a>`, { status: 200 });
    });
    const result = await m.searchPersianMp3Results("محسن چاوشی کوه", {
      accept: (hit) => hit.title === "کوه" && hit.artist === "محسن چاوشی",
    });
    assert.ok(result?.first);
    assert.equal(result.first.mp3Url, "https://dl.example.com/right.mp3");
    assert.ok(!(await result.pending).some((hit) => hit.mp3Url.includes("wrong")));
  } finally { m.setPersianFetchForTests(null); }
});

await test("source cancellation: completing delivery can abort remaining providers", async () => {
  const observed = [];
  try {
    m.setCobaltFetchForTests(async () => new Response(JSON.stringify({ status: "redirect", url: "https://cdn.example.com/audio.mp3" }), { status: 200 }));
    m.setProviderFetchForTests(async (_url, init) => {
      observed.push(init.signal);
      return await new Promise((resolve, reject) => {
        if (init.signal.aborted) reject(new Error("aborted"));
        else init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const track = { title: "Hallelujah", artist: "Leonard Cohen", isPersian: false, identifiedBy: "query", cacheKey: "test", youtubeUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" };
    const result = await m.sourceMp3ForTrack(track, { preferPersian: false });
    assert.equal(result?.mp3.source, "cobalt");
    assert.ok(observed.length);
    result.cancelPending();
    assert.ok(observed.every((signal) => signal.aborted));
    await result.pendingFallbacks;
  } finally { m.setCobaltFetchForTests(null); m.setProviderFetchForTests(null); }
});

await test("fallback delivery: reject wrong audio, deliver fast fallback without waiting for stalled provider, abort rest", async () => {
  const controller = new AbortController();
  const primary = { source: "cobalt", mp3Url: "https://audio.example.com/primary.mp3" };
  const wrong = { source: "persian", mp3Url: "https://audio.example.com/wrong.mp3", artist: "Koorosh", title: "Befuckam" };
  const valid = { source: "persian", mp3Url: "https://audio.example.com/right.mp3", artist: "Koorosh, Saaren", title: "Ba Man Beraghs" };
  const never = new Promise(() => {});
  const race = await m.raceProviderResults([Promise.resolve(primary),
    new Promise((resolve) => setTimeout(() => resolve(wrong), 10)),
    new Promise((resolve) => setTimeout(() => resolve(valid), 35)), never], 1200, controller.signal);
  const originalFetch = globalThis.fetch;
  let fetchedWrong = false;
  let fetchedValid = false;
  try {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("wrong.mp3")) fetchedWrong = true;
      if (url.includes("right.mp3")) { fetchedValid = true; return new Response(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0, 0, 0]), { status: 200, headers: { "content-type": "audio/mpeg" } }); }
      return new Response("unavailable", { status: 503 });
    };
    const ctx = { chat: { id: 1 }, api: { deleteMessage: async () => {} }, reply: async () => ({ message_id: 10 }), replyWithAudio: async () => ({}) };
    const started = Date.now();
    const outcome = await m.deliverMusicResolution(ctx, { kind: "sourced", track: { title: "Ba Man Beraghs", artist: "Koorosh", cacheKey: "test", isPersian: true, identifiedBy: "query" }, mp3: primary, fallbackStream: race.stream, pendingFallbacks: race.pending, cancelPending: () => controller.abort() }, 1);
    assert.equal(outcome.ok, true);
    assert.ok(fetchedValid);
    assert.equal(fetchedWrong, false);
    assert.ok(Date.now() - started < 500, "delivery waited for the stalled provider");
    assert.ok(controller.signal.aborted);
  } finally { controller.abort(); globalThis.fetch = originalFetch; }
});

await test("fallback stream: multiple simultaneous results survive provider errors", async () => {
  const controller = new AbortController();
  const result = await m.raceProviderResults([Promise.resolve("main"), Promise.resolve("one"), Promise.reject(new Error("failed")), Promise.resolve("two"), new Promise(() => {})], 500, controller.signal);
  const iterator = result.stream[Symbol.asyncIterator]();
  const items = [(await iterator.next()).value, (await iterator.next()).value];
  assert.deepEqual(new Set(items), new Set(["one", "two"]));
  controller.abort();
  assert.equal((await iterator.next()).done, true);
});

await test("fallback stream: slow result arrives before deadline; too-late result is discarded", async () => {
  const result = await m.raceProviderResults([Promise.resolve("main"), new Promise((resolve) => setTimeout(() => resolve("slow"), 35)), new Promise((resolve) => setTimeout(() => resolve("too late"), 180))], 90);
  const iterator = result.stream[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value, "slow");
  assert.equal((await iterator.next()).done, true);
  assert.deepEqual(await result.pending, ["slow"]);
});

await test("fallback stream: nested streams are delivered without waiting for outer provider", async () => {
  const controller = new AbortController();
  const inner = await m.raceProviderResults([Promise.resolve("inner-main"), new Promise((resolve) => setTimeout(() => resolve("inner-fast"), 25)), new Promise(() => {})], 500, controller.signal);
  const outer = await m.raceProviderResults([Promise.resolve({name: "first"}), new Promise(() => {})], 500, controller.signal);
  const merged = m.mergeFallbackStreams(outer.stream, inner.stream, (branch) => ({ values: [branch.name] }));
  const started = Date.now();
  const iterator = merged[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value, "inner-fast");
  assert.ok(Date.now() - started < 300);
  controller.abort();
  assert.equal((await iterator.next()).done, true);
});

await test("source pipeline: nested fallback arrives before another provider times out", async () => {
  try {
    m.setCobaltFetchForTests(async () => new Response(JSON.stringify({status: "redirect", url: "https://cdn.example.com/primary.mp3"}), {status: 200}));
    m.setProviderFetchForTests(async (url, init) => {
      if (String(url).startsWith("https://pipedapi.kavin.rocks/streams/")) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return new Response(JSON.stringify({audioStreams: [{url: "https://cdn.example.com/fallback.m4a", mimeType: "audio/mp4", bitrate: 128000}]}), {status: 200});
      }
      return await new Promise((resolve, reject) => {
        if (init.signal.aborted) reject(new Error("aborted"));
        else init.signal.addEventListener("abort", () => reject(new Error("aborted")), {once: true});
      });
    });
    const track = {title: "Hallelujah", artist: "Leonard Cohen", isPersian: false, identifiedBy: "query", cacheKey: "test", youtubeUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ"};
    const result = await m.sourceMp3ForTrack(track, {preferPersian: false});
    assert.equal(result?.mp3.source, "cobalt");
    const start = Date.now();
    const item = await result.fallbackStream[Symbol.asyncIterator]().next();
    assert.equal(item.value?.mp3Url, "https://cdn.example.com/fallback.m4a");
    assert.ok(Date.now() - start < 500, "nested fallback waited for stalled provider");
    result.cancelPending();
    await result.pendingFallbacks;
  } finally { m.setCobaltFetchForTests(null); m.setProviderFetchForTests(null); }
});

await test("fallback deadline: a stalled iterator cannot extend the fallback budget", async () => {
  const controller = new AbortController();
  const iterator = { next: () => new Promise(() => {}) };
  const started = Date.now();
  setTimeout(() => controller.abort(), 30);
  const result = await m.nextBeforeAbort(iterator, controller.signal);
  assert.equal(result.done, true);
  assert.ok(Date.now() - started < 400);
});

await test("fallback stream: a failed nested branch does not block another ready branch", async () => {
  async function* fail() { throw new Error("provider failed"); }
  async function* outer() { yield {value: "second", stream: fail()}; }
  async function* initial() { await new Promise((resolve) => setTimeout(resolve, 20)); yield "first-fallback"; }
  const items = [];
  for await (const item of m.mergeFallbackStreams(outer(), initial(), (branch) => ({values: [branch.value], stream: branch.stream}))) items.push(item);
  assert.deepEqual(new Set(items), new Set(["second", "first-fallback"]));
});

await test("fallback delivery: the global deadline prevents a late fallback", async () => {
  const oldFetch = globalThis.fetch;
  const seen = [];
  let aborted = false;
  try {
    globalThis.fetch = async (input) => { seen.push(String(input)); return new Response("unavailable", {status: 503}); };
    const ctx = {chat: {id: 1}, api: {deleteMessage: async () => {}}, reply: async () => ({message_id: 10}), replyWithAudio: async () => ({})};
    const outcome = await m.deliverMusicResolution(ctx, {
      kind: "sourced", track: {title: "Lovely", artist: "Billie Eilish", cacheKey: "test", isPersian: false, identifiedBy: "query"},
      mp3: {source: "cobalt", mp3Url: "https://audio.example.com/primary.mp3"},
      fallbacks: [{source: "cobalt", mp3Url: "https://audio.example.com/fallback.mp3"}],
      fallbackDeadlineAt: Date.now() - 1, cancelPending: () => { aborted = true; },
    }, 1);
    assert.equal(outcome.ok, false);
    assert.equal(seen.some((url) => url.includes("fallback.mp3")), false);
    assert.equal(aborted, true);
  } finally { globalThis.fetch = oldFetch; }
});


} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outFile, { force: true });
}
console.log(failures === 0 ? "\nهمهٔ تست‌های موتور موزیک سبز شدند. ✅" : `\n${failures} تست ناموفق ❌`);
process.exit(failures === 0 ? 0 : 1);
