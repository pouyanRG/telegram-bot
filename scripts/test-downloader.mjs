/**
 * تست‌های واحد بخش دانلودر (اینستاگرام / تیک‌تاک) — بدون شبکهٔ بیرونی.
 *
 * اجرا: npm run test:downloader
 *
 * پوشش:
 *  - پارس لینک: ریلز/پست/IGTV/share اینستاگرام، لینک کامل/کوتاه/موبایل/photo تیک‌تاک،
 *    استوری/لایو/پروفایل (رد)، لینک بی‌ربط (null) و گارد SSRF
 *  - resolveShortDownloaderUrl: دنبال‌کردن redirect با گام‌های امن
 *  - آبشار تیک‌تاک: TikWM (بدون واترمارک) + صفحهٔ وب + oEmbed
 *  - آبشار اینستاگرام: GraphQL + embed
 *  - کش دولایه: Redis hit، DB hit + warm-up، alias لینک، ابطال
 *  - تاریخچهٔ امنیتی: HTML به‌جای ویدیو → رد می‌شود
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "downloader-test-"));
const entry = join(dir, "entry.ts");

writeFileSync(
  entry,
  [
    `export * from ${JSON.stringify(join(root, "lib/downloader/types"))};`,
    `export * from ${JSON.stringify(join(root, "lib/downloader/providers"))};`,
    `export * from ${JSON.stringify(join(root, "lib/downloader/pipeline"))};`,
    `export * from ${JSON.stringify(join(root, "lib/downloader/cache"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/types"))};`,
    `export { setDbForTests } from ${JSON.stringify(join(root, "lib/db"))};`,
    `export { setRedisForTests } from ${JSON.stringify(join(root, "lib/rateLimit"))};`,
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
            return { path: join(root, imp.slice(2)) + ".ts" };
          }
          return undefined;
        });
      },
    },
  ],
});

import { getTableName } from "drizzle-orm";
const outFile = join(root, ".arena-downloader-test-bundle.mjs");
writeFileSync(outFile, bundled.outputFiles[0].text, "utf8");

const m = await import("file://" + outFile + `?t=${Date.now()}`);

// ---------- نصب مockهای DB و Redis پیش از تست‌های کش ----------
const MOCK_DB = createMockDb();
const MOCK_REDIS = createMockRedis();
m.setDbForTests(MOCK_DB.api);
m.setRedisForTests(MOCK_REDIS);

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("  ✅ " + name);
  } catch (err) {
    failures++;
    console.error("  ❌ " + name + "\n     " + (err?.stack || err?.message || err));
  }
}

// ---------- ابزار mock شبکه ----------
function mockFetch(routes) {
  const calls = [];
  const fn = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    for (const [pattern, handler] of routes) {
      const match = typeof pattern === "string" ? url === pattern : url.match(pattern);
      if (match) return await handler(url, init);
    }
    return new Response("not mocked: " + url, { status: 404 });
  };
  fn.calls = calls;
  return fn;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const html = (body, status = 200, headers = {}) =>
  new Response(body, {
    status,
    headers: { "content-type": "text/html", ...headers },
  });

// ---------- mock درایور Drizzle (in-memory) ----------
// عملیات‌های واقعی ماژول کش: select().from().where(eq).limit()
// insert().values().onConflictDoUpdate(), update().set().where(), delete().where()
function col(table, name) {
  return { __col: name, __table: table };
}

function createMockDb() {
  // جدول‌ها بر اساس نام؛ ردیف‌ها با کلید اصلی
  const store = {
    downloader_cache: new Map(),
    cache: new Map(),
  };

  const resolveTable = (arg) => {
    if (typeof arg === "string") return arg;
    try {
      return getTableName(arg);
    } catch {
      return "unknown";
    }
  };

  const eqColumn = (cond) => {
    // cond = { __eq: { table, column, value } }
    return cond?.__eq ?? null;
  };

  const builder = {
    select() {
      const state = { table: null };
      const chain = {
        from(table) {
          state.table = resolveTable(table);
          return chain;
        },
        where(cond) {
          state.eq = eqColumn(cond);
          return chain;
        },
        limit() {
          return chain;
        },
        orderBy() {
          return chain;
        },
        then(resolve, reject) {
          try {
            const rows = [...(store[state.table]?.values() ?? [])];
            resolve(rows.filter((row) => !state.eq || row[state.eq.column] === state.eq.value));
          } catch (e) {
            reject(e);
          }
        },
      };
      return chain;
    },

    insert(table) {
      const state = { table: resolveTable(table), values: null };
      const chain = {
        values(values) {
          state.values = values;
          return chain;
        },
        onConflictDoUpdate(cfg) {
          state.conflict = cfg;
          return chain;
        },
        returning() {
          return chain;
        },
        then(resolve) {
          const map = store[state.table];
          const row = { ...state.values };
          const key = state.conflict?.target?.__col;
          const existing = key ? map.get(row[key]) : undefined;
          if (key) {
            map.set(row[key], existing ? { ...existing, ...row } : row);
          } else {
            map.set(`${map.size}`, row);
          }
          resolve([row]);
        },
      };
      return chain;
    },

    update(table) {
      const state = { table: resolveTable(table), values: null };
      const chain = {
        set(values) {
          state.values = values;
          return chain;
        },
        where(cond) {
          state.eq = eqColumn(cond);
          return chain;
        },
        returning() {
          return chain;
        },
        then(resolve) {
          const map = store[state.table];
          if (!map) return resolve([]);
          for (const [k, row] of map) {
            if (!state.eq || row[state.eq.column] === state.eq.value) {
              map.set(k, { ...row, ...state.values });
            }
          }
          resolve([]);
        },
      };
      return chain;
    },

    delete(table) {
      const state = { table: resolveTable(table) };
      const chain = {
        where(cond) {
          state.eq = eqColumn(cond);
          return chain;
        },
        then(resolve) {
          const map = store[state.table];
          if (!map) return resolve([]);
          for (const [k, row] of map) {
            if (!state.eq || row[state.eq.column] === state.eq.value) map.delete(k);
          }
          resolve([]);
        },
      };
      return chain;
    },
  };

  return { api: builder, store };
}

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
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    },
  };
}

// ═══════════════════════════════════════════════
// ۱) پارس لینک
// ═══════════════════════════════════════════════
await test("پارس لینک: ریلز اینستاگرام با پارامتر igsh", () => {
  const link = m.parseDownloaderLink(
    "https://www.instagram.com/reel/C8xYz12AbCd/?igsh=MWF4bGJ4"
  );
  assert.equal(link?.kind, "instagram");
  assert.equal(link.shortcode, "C8xYz12AbCd");
  assert.equal(link.mediaTypeHint, "reel");
  assert.equal(link.url, "https://www.instagram.com/reel/C8xYz12AbCd/");
});

await test("پارس لینک: پست اینستاگرام با نام کاربری در مسیر", () => {
  const link = m.parseDownloaderLink(
    "https://instagram.com/cristiano/p/C8xYz12AbCd/"
  );
  assert.equal(link?.kind, "instagram");
  assert.equal(link.shortcode, "C8xYz12AbCd");
  assert.equal(link.mediaTypeHint, "post");
  assert.equal(link.url, "https://www.instagram.com/p/C8xYz12AbCd/");
});

await test("پارس لینک: IGTV و instagr.am", () => {
  assert.equal(
    m.parseDownloaderLink("https://www.instagram.com/tv/C8xYz12AbCd/")?.mediaTypeHint,
    "tv"
  );
  const short = m.parseDownloaderLink("https://instagr.am/p/AbCdEf12345/");
  assert.equal(short?.shortcode, "AbCdEf12345");
});

await test("پارس لینک: لینک share اینستاگرام (بدون shortcode)", () => {
  const link = m.parseDownloaderLink("https://www.instagram.com/share/reel/BAJ8x92abc/");
  assert.equal(link?.kind, "instagram");
  assert.equal(link.shortcode, undefined);
  assert.equal(link.mediaTypeHint, "share");
});

await test("پارس لینک: استوری و پروفایل اینستاگرام رد می‌شوند", () => {
  const story = m.parseDownloaderLink("https://www.instagram.com/stories/user/1234");
  assert.equal(story?.kind, "unsupported_downloader");
  assert.equal(story.reason, "story");
  const profile = m.parseDownloaderLink("https://www.instagram.com/cristiano/");
  assert.equal(profile?.kind, "unsupported_downloader");
  assert.equal(profile.reason, "profile");
});

await test("پارس لینک: ویدیوی کامل تیک‌تاک", () => {
  const link = m.parseDownloaderLink(
    "https://www.tiktok.com/@khaby.lame/video/738192837465102?is_from_webapp=1"
  );
  assert.equal(link?.kind, "tiktok");
  assert.equal(link.videoId, "738192837465102");
  assert.equal(link.url, "https://www.tiktok.com/@khaby.lame/video/738192837465102");
});

await test("پارس لینک: photo mode، لینک کوتاه و لینک موبایل تیک‌تاک", () => {
  const photo = m.parseDownloaderLink("https://www.tiktok.com/@user/photo/738192837465102");
  assert.equal(photo.isPhotoHint, true);
  assert.match(photo.url, /\/photo\//);

  const short = m.parseDownloaderLink("https://vt.tiktok.com/ZSYaBcDeF/");
  assert.equal(short?.kind, "tiktok");
  assert.equal(short.videoId, undefined);

  const vm = m.parseDownloaderLink("https://vm.tiktok.com/ZMabc123/");
  assert.equal(vm?.kind, "tiktok");

  const mobile = m.parseDownloaderLink("https://m.tiktok.com/v/738192837465102.html");
  assert.equal(mobile?.videoId, "738192837465102");
});

await test("پارس لینک: لایو و پروفایل تیک‌تاک رد می‌شوند", () => {
  assert.equal(
    m.parseDownloaderLink("https://www.tiktok.com/@user/live")?.reason,
    "live"
  );
  assert.equal(
    m.parseDownloaderLink("https://www.tiktok.com/@user")?.reason,
    "profile"
  );
});

await test("پارس لینک: لینک بی‌ربط، localhost و IP خصوصی رد می‌شوند", () => {
  assert.equal(m.parseDownloaderLink("https://example.com/abc"), null);
  assert.equal(m.parseDownloaderLink("http://localhost:3000/reel/AbCdEf12345/"), null);
  assert.equal(m.parseDownloaderLink("http://192.168.1.5/p/AbCdEf12345/"), null);
  assert.equal(m.parseDownloaderLink("سلام خوبی"), null);
});

// ═══════════════════════════════════════════════
// ۲) resolve لینک کوتاه
// ═══════════════════════════════════════════════
await test("resolve لینک کوتاه تیک‌تاک با دنبال‌کردن redirect", async () => {
  const fetchMock = mockFetch([
    [
      "https://vt.tiktok.com/ZSYaBcDeF/",
      () =>
        new Response(null, {
          status: 301,
          headers: {
            location: "https://www.tiktok.com/@user/video/738192837465102",
          },
        }),
    ],
  ]);
  m.setDownloaderFetchForTests(fetchMock);
  const parsed = await m.resolveShortDownloaderUrl("https://vt.tiktok.com/ZSYaBcDeF/");
  m.setDownloaderFetchForTests(null);
  assert.equal(parsed?.kind, "tiktok");
  assert.equal(parsed.videoId, "738192837465102");
});

await test("resolve لینک کوتاه: redirect به IP خصوصی مسدود می‌شود", async () => {
  const fetchMock = mockFetch([
    [
      "https://vt.tiktok.com/evil/",
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/secret" },
        }),
    ],
  ]);
  m.setDownloaderFetchForTests(fetchMock);
  const parsed = await m.resolveShortDownloaderUrl("https://vt.tiktok.com/evil/");
  m.setDownloaderFetchForTests(null);
  assert.equal(parsed, null);
});

// ═══════════════════════════════════════════════
// ۳) آبشار تیک‌تاک
// ═══════════════════════════════════════════════
const TIKTOK_UNIVERSAL_JSON = JSON.stringify({
  __DEFAULT_SCOPE__: {
    "webapp.video-detail": {
      itemInfo: {
        itemStruct: {
          id: "738192837465102",
          desc: "Test caption #fyp",
          author: { uniqueId: "khaby.lame", nickname: "Khabane lame" },
          video: {
            duration: 17,
            playAddr: "https://v16-webapp.tiktok.com/play.mp4",
            downloadAddr: "https://v16-webapp.tiktok.com/watermark.mp4",
            cover: "https://p16-sign.tiktokcdn.com/cover.jpg",
            width: 720,
            height: 1280,
            bitrateInfo: [
              {
                CodecType: "bytevc1",
                PlayAddr: { UrlList: ["https://v16.tiktok.com/hevc.mp4"] },
              },
              {
                CodecType: "h264",
                PlayAddr: { UrlList: ["https://v16.tiktok.com/h264.mp4"] },
              },
            ],
          },
        },
      },
    },
  },
});

await test("تیک‌تاک: TikWM نسخهٔ بدون واترمارک و کپشن را می‌دهد", async () => {
  const fetchMock = mockFetch([
    [
      "https://www.tikwm.com/api/",
      () =>
        json({
          code: 0,
          data: {
            id: "738192837465102",
            title: "TikWM caption",
            duration: 17,
            cover: "https://p16.tiktokcdn.com/c.jpg",
            play: "https://v16.tiktok.com/nowm.mp4",
            wmplay: "https://v16.tiktok.com/wm.mp4",
            author: { unique_id: "khaby.lame", nickname: "Khabane" },
          },
        }),
    ],
    [
      "https://www.tiktok.com/oembed?url=https%3A%2F%2Fwww.tiktok.com%2F%40khaby.lame%2Fvideo%2F738192837465102",
      () => json({ title: "oembed caption", thumbnail_url: "https://p16.tiktokcdn.com/o.jpg" }),
    ],
  ]);
  m.setDownloaderFetchForTests(fetchMock);
  const media = await m.fetchTikTokViaTikWm(
    "https://www.tiktok.com/@khaby.lame/video/738192837465102",
    "738192837465102"
  );
  m.setDownloaderFetchForTests(null);

  assert.ok(media, "TikWM باید نتیجه بدهد");
  assert.equal(media.provider, "tikwm");
  assert.equal(media.items[0].url, "https://v16.tiktok.com/nowm.mp4");
  assert.equal(media.authorHandle, "khaby.lame");
  assert.equal(media.durationSec, 17);
  // wmplay باید فقط در fallbackها باشد
  assert.ok(media.fallbacks.some((f) => f.url.includes("wm.mp4")));
});

await test("تیک‌تاک: اسکرپ وب، H.264 را به HEVC ترجیح می‌دهد و کوکی CDN را می‌دهد", async () => {
  const fetchMock = mockFetch([
    [
      "https://www.tiktok.com/@khaby.lame/video/738192837465102",
      () =>
        html(
          `<html><head></head><body><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${TIKTOK_UNIVERSAL_JSON}</script></body></html>`,
          200,
          { "set-cookie": "tt_chain_token=abc123; Path=/" }
        ),
    ],
  ]);
  m.setDownloaderFetchForTests(fetchMock);
  const media = await m.fetchTikTokDirectWeb(
    "https://www.tiktok.com/@khaby.lame/video/738192837465102",
    "738192837465102"
  );
  m.setDownloaderFetchForTests(null);

  assert.ok(media);
  assert.equal(media.provider, "tiktok-web");
  assert.ok(
    !media.items[0].url.includes("hevc"),
    "نباید استریم ByteVC1 انتخاب شود"
  );
  assert.equal(media.items[0].headers?.Cookie, "tt_chain_token=abc123");
  assert.equal(media.items[0].width, 720);
  assert.equal(media.items[0].height, 1280);
});

// ═══════════════════════════════════════════════
// ۴) آبشار اینستاگرام
// ═══════════════════════════════════════════════
const IG_VIDEO = {
  data: {
    xdt_shortcode_media: {
      is_video: true,
      video_url: "https://scontent.cdninstagram.com/v/video.mp4",
      display_url: "https://scontent.cdninstagram.com/v/cover.jpg",
      video_duration: 12.4,
      dimensions: { width: 1080, height: 1920 },
      owner: { username: "cristiano", full_name: "Cristiano Ronaldo" },
      edge_media_to_caption: { edges: [{ node: { text: "Great win 🔥" } }] },
    },
  },
};

await test("اینستاگرام: GraphQL ریلز را با متادیتای کامل برمی‌گرداند", async () => {
  const fetchMock = mockFetch([
    ["https://www.instagram.com/graphql/query", () => json(IG_VIDEO)],
  ]);
  m.setDownloaderFetchForTests(fetchMock);
  const media = await m.fetchInstagramGraphQL("C8xYz12AbCd");
  m.setDownloaderFetchForTests(null);

  assert.ok(media);
  assert.equal(media.provider, "ig-graphql");
  assert.equal(media.authorHandle, "cristiano");
  assert.equal(media.caption, "Great win 🔥");
  assert.equal(media.durationSec, 12);
  assert.equal(media.items[0].url, "https://scontent.cdninstagram.com/v/video.mp4");
});

await test("اینستاگرام: کاروسل چند آیتمی (ویدیو + عکس)", async () => {
  const carousel = {
    data: {
      shortcode_media: {
        display_url: "https://ig.cdn/cover.jpg",
        owner: { username: "shop" },
        edge_media_to_caption: { edges: [{ node: { text: "carousel" } }] },
        edge_sidecar_to_children: {
          edges: [
            {
              node: {
                is_video: true,
                video_url: "https://ig.cdn/1.mp4",
                dimensions: { width: 1080, height: 1350 },
              },
            },
            {
              node: {
                is_video: false,
                display_url: "https://ig.cdn/2.jpg",
                dimensions: { width: 1080, height: 1350 },
              },
            },
          ],
        },
      },
    },
  };
  const fetchMock = mockFetch([
    ["https://www.instagram.com/graphql/query", () => json(carousel)],
  ]);
  m.setDownloaderFetchForTests(fetchMock);
  const media = await m.fetchInstagramGraphQL("AbCdEf12345");
  m.setDownloaderFetchForTests(null);
  assert.ok(media);
  assert.equal(media.items.length, 2);
  assert.equal(media.items[0].type, "video");
  assert.equal(media.items[1].type, "photo");
});

await test("اینستاگرام: embed/captioned فال‌بک بدون GraphQL", async () => {
  const context = JSON.stringify({ gql_data: IG_VIDEO.data });
  const page = `<html><script>window.__additionalDataLoaded('/p/x/', {"contextJSON":${JSON.stringify(
    context
  )}});</script></html>`;
  const fetchMock = mockFetch([
    [/^https:\/\/www\.instagram\.com\/p\/C8xYz12AbCd\/embed\/captioned\/$/, () => html(page)],
  ]);
  m.setDownloaderFetchForTests(fetchMock);
  const media = await m.fetchInstagramEmbed("C8xYz12AbCd");
  m.setDownloaderFetchForTests(null);
  assert.ok(media, "embed باید نتیجه بدهد");
  assert.equal(media.provider, "ig-embed");
  assert.equal(media.items[0].url, "https://scontent.cdninstagram.com/v/video.mp4");
});

// ═══════════════════════════════════════════════
// ۵) خط تولید کامل + کش  (با DB و Redis درون‌حافظه‌ای)
// ═══════════════════════════════════════════════
await test("خط تولید: لینک نامعتبر → invalid_link", async () => {
  const res = await m.resolveDownloaderFromText("https://example.com/nothing");
  assert.equal(res.kind, "not-found");
  assert.equal(res.reason, "invalid_link");
});

await test("خط تولید: استوری → unsupported", async () => {
  const res = await m.resolveDownloaderFromText(
    "https://www.instagram.com/stories/user/123"
  );
  assert.equal(res.kind, "unsupported");
  assert.equal(res.reason, "story");
});

await test("خط تولید: تیک‌تاک resolve + سپس cache-hit با همان لینک", async () => {
  const fetchMock = mockFetch([
    [
      "https://www.tikwm.com/api/",
      () =>
        json({
          code: 0,
          data: {
            id: "738192837465102",
            title: "TikTok test",
            play: "https://v16.tiktok.com/nowm.mp4",
            cover: "https://p16.tiktokcdn.com/c.jpg",
            author: { unique_id: "khaby.lame" },
          },
        }),
    ],
  ]);
  m.setDownloaderFetchForTests(fetchMock);

  const rawUrl = "https://www.tiktok.com/@khaby.lame/video/738192837465102";
  const first = await m.resolveDownloaderFromText(rawUrl, { deadlineMs: 3000 });
  assert.equal(first.kind, "resolved");
  assert.equal(first.media.platform, "tiktok");
  assert.equal(first.media.cacheKey, "video:tt:738192837465102");

  // ثبت در کش (همان چیزی که handler بعد از ارسال موفق انجام می‌دهد)
  await m.saveDownloaderCache(
    {
      cacheKey: first.media.cacheKey,
      platform: "tiktok",
      mediaId: first.media.mediaId,
      author: "khaby.lame",
      caption: first.media.caption,
      durationSec: first.media.durationSec,
      coverUrl: first.media.coverUrl,
      items: [{ type: "video", fileId: "BAACAgQAAxkBAAI", width: 720, height: 1280 }],
      provider: first.media.provider,
    },
    rawUrl
  );

  const second = await m.resolveDownloaderFromText(rawUrl);
  m.setDownloaderFetchForTests(null);
  assert.equal(second.kind, "cache-hit", "درخواست دوم باید از کش بیاید");
  assert.equal(second.entry.items[0].fileId, "BAACAgQAAxkBAAI");
});

await test("کش: ابطال کامل (DB + Redis + alias)", async () => {
  const cacheKey = "video:ig:AbCdEf12345";
  const rawUrl = "https://www.instagram.com/p/AbCdEf12345/";
  await m.saveDownloaderCache(
    {
      cacheKey,
      platform: "instagram",
      mediaId: "AbCdEf12345",
      author: "user",
      caption: null,
      durationSec: null,
      coverUrl: null,
      items: [{ type: "video", fileId: "FILEID1" }],
      provider: "ig-graphql",
    },
    rawUrl
  );
  assert.equal((await m.lookupDownloaderCache(cacheKey))?.items[0].fileId, "FILEID1");
  await m.invalidateDownloaderCache(cacheKey, rawUrl);
  assert.equal(await m.lookupDownloaderCache(cacheKey), null);
});

// ═══════════════════════════════════════════════
// ۶) اعتبارسنجی باینری
// ═══════════════════════════════════════════════
await test("امضای باینری: MP4/WebM/JPEG معتبر و HTML نامعتبر", () => {
  const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  assert.equal(m.hasValidVideoSignature(mp4), true);

  const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(m.hasValidVideoSignature(webm), true);

  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(m.hasValidVideoSignature(jpeg), true);

  const htmlBuf = new Uint8Array(Buffer.from("<!DOCTYPE html><html>login</html>"));
  assert.equal(m.hasValidVideoSignature(htmlBuf), false);
});

await test("دانلود: پاسخ HTML به‌جای ویدیو رد می‌شود", async () => {
  globalThis.fetch = async () =>
    new Response("<!DOCTYPE html><html>blocked</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  await assert.rejects(
    () =>
      m.downloadMediaItem({
        type: "video",
        url: "https://cdn.example.com/x.mp4",
      }),
    /HTML\/JSON/
  );
});

await test("دانلود: فایل بزرگ‌تر از سقف ۵۰MB رد می‌شود", async () => {
  globalThis.fetch = async () =>
    new Response(new Uint8Array(16), {
      status: 200,
      headers: {
        "content-type": "video/mp4",
        "content-length": String(60 * 1024 * 1024),
      },
    });
  await assert.rejects(
    () =>
      m.downloadMediaItem({
        type: "video",
        url: "https://cdn.example.com/big.mp4",
      }),
    /سقف تلگرام/
  );
});

console.log(failures ? `\n${failures} تست ناموفق` : "\n✅ همهٔ تست‌ها موفق");
process.exit(failures ? 1 : 0);
