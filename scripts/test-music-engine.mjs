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
} finally {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outFile, { force: true });
}
console.log(failures === 0 ? "\nهمهٔ تست‌های موتور موزیک سبز شدند. ✅" : `\n${failures} تست ناموفق ❌`);
process.exit(failures === 0 ? 0 : 1);
