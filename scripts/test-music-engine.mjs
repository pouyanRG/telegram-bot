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
    `export { detectAudioContainerExt, hasValidAudioSignature, isBogusUpstreamPayload, fetchCoverBuffer, transcodeWebmToM4a, setHandlerFfmpegForTests } from ${JSON.stringify(join(root, "lib/music/handler"))};`,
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
  assert.equal(m.isLikelyLyrics("وقتی که دلت تنگ شده و بارون میباره تو شب"), true);
  assert.equal(m.isLikelyLyrics("شادمهر عقیلی - تقدیر"), false);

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
  assert.equal(foreignRes.mp3.source, "savetube");
  assert.equal(foreignRes.mp3.mp3Url, "https://cdn51.savetube.su/dl/instant-crush-320.mp3");
  assert.equal(foreignRes.mp3.qualityLabel, "320kbps");
  assert.ok(Array.isArray(foreignRes.fallbacks) && foreignRes.fallbacks.length >= 1);
  assert.equal(foreignRes.fallbacks[0].source, "soundcloud");
  assert.equal(foreignRes.fallbacks[0].mp3Url, "https://cf-media.sndcdn.com/instant-crush-full.128.mp3");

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

  // SoundCloud (track URL & shortlink; sets/system routes ignored)
  const scTrack = m.parseMusicLink("https://m.soundcloud.com/daft-punk-official/instant-crush?utm_source=x");
  assert.equal(scTrack?.kind, "soundcloud");
  assert.equal(scTrack?.url, "https://soundcloud.com/daft-punk-official/instant-crush");
  const scShort = m.parseMusicLink("https://on.soundcloud.com/xyz999");
  assert.equal(scShort?.kind, "soundcloud");
  assert.equal(m.parseMusicLink("https://soundcloud.com/user/sets/my-playlist"), null);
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

  // 2) Cover buffer validation: valid JPEG accepted, >200KB & HTML rejected safely
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes("good.jpg")) {
      return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    if (s.includes("huge.jpg")) {
      return new Response(Buffer.alloc(210 * 1024, 0xff), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      });
    }
    return new Response("<html>err</html>", { status: 200, headers: { "content-type": "text/html" } });
  };
  try {
    const okCover = await m.fetchCoverBuffer("https://cdn.example/good.jpg");
    assert.ok(okCover && okCover.length === 6);
    assert.equal(await m.fetchCoverBuffer("https://cdn.example/huge.jpg"), undefined);
    assert.equal(await m.fetchCoverBuffer("https://cdn.example/bad.html"), undefined);
    assert.equal(await m.fetchCoverBuffer("http://127.0.0.1/ssrf.jpg"), undefined);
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
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outFile, { force: true });
}
console.log(failures === 0 ? "\nهمهٔ تست‌های موتور موزیک سبز شدند. ✅" : `\n${failures} تست ناموفق ❌`);
process.exit(failures === 0 ? 0 : 1);
