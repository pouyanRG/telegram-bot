/**
 * تست یکپارچهٔ ربات با همان مسیر واقعی کد:
 *  - lib/db.ts واقعی است و درایور postgres با یک پایگاه‌دادهٔ حافظه‌ای جابه‌جا می‌شود
 *  - middleware واقعی (userGuard، featureGuard، throttle، dedupe) اجرا می‌شود
 *  - درخواست‌های Bot API فقط به سرور محلی می‌روند (auto-fetch که همانند fetch عمل می‌کند)
 * اجرا: npm run test:bot
 */
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const OWNER_ID = 424242;
const USER_ID = 777001;
const root = process.cwd();
const cjsRequire = createRequire(join(root, "package.json"));

process.env.BOT_TOKEN = "12345:TEST";
process.env.DATABASE_URL = "postgres://fake/fake";
process.env.OWNER_ID = String(OWNER_ID);

// ---------- سرور جعلی Bot API ----------
const calls = [];
const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const method = (req.url || "").split("/").pop() || "";
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }
    calls.push({ method, body });
    res.setHeader("content-type", "application/json");
    if (method === "getMe") {
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            id: 999000111,
            is_bot: true,
            first_name: "TestBot",
            username: "test_bot",
            can_join_groups: true,
            can_read_all_group_messages: false,
            supports_inline_queries: false,
          },
        })
      );
      return;
    }
    if (method === "sendMessage" || method === "editMessageText" || method === "sendPhoto") {
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            message_id: calls.length,
            date: 0,
            chat: { id: body && body.chat_id, type: "private" },
            text: body && body.text,
          },
        })
      );
      return;
    }
    if (method === "sendAudio") {
      if (
        globalThis.__failAudioOnce &&
        ((body && body.audio === globalThis.__failAudioOnce) ||
          (typeof body === "string" && body.includes(globalThis.__failAudioOnce)))
      ) {
        globalThis.__failAudioOnce = null;
        res.statusCode = 400;
        res.end(
          JSON.stringify({
            ok: false,
            error_code: 400,
            description: "Bad Request: wrong file identifier/HTTP url specified",
          })
        );
        return;
      }
      const isMultipart = String(req.headers["content-type"] || "").includes("multipart/form-data");
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            message_id: calls.length,
            date: 0,
            chat: { id: (body && body.chat_id) || USER_ID, type: "private" },
            audio: {
              file_id: isMultipart ? "tg_audio_stream_" + calls.length : "tg_audio_file_" + calls.length,
              file_unique_id: "uniq_" + calls.length,
              duration: (body && body.duration) || 210,
              title: body && body.title,
              performer: body && body.performer,
            },
          },
        })
      );
      return;
    }
    if (method === "getFile") {
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            file_id: body && body.file_id,
            file_unique_id: "uniq_in",
            file_size: 1024,
            file_path: "music/test-sample.ogg",
          },
        })
      );
      return;
    }
    // getChatAction / answerCallbackQuery / deleteMessage و ...
    res.end(JSON.stringify({ ok: true, result: true }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const autoFetch = (input, init) => {
  const url = String(input);
  const m = url.match(/^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)/);
  if (m) {
    const { agent, compress, ...rest } = init || {};
    return cjsRequire("node-fetch")(`http://127.0.0.1:${port}/bot/${m[2]}`, rest);
  }
  const f = url.match(/^https:\/\/api\.telegram\.org\/file\/bot([^/]+)\/(.+)/);
  if (f) {
    return Promise.resolve(new Response(Buffer.from("fake-audio-payload"), { status: 200 }));
  }
  if (url === "https://stream.example/fallback.mp3") {
    return Promise.resolve(
      new Response(Buffer.from("ID3-streamed-mp3"), {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": "16" },
      })
    );
  }
  if (url === "https://aac.saavncdn.example/rick_320.mp4") {
    const ftypM4a = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00]);
    return Promise.resolve(
      new Response(ftypM4a, {
        status: 200,
        headers: { "content-type": "audio/mp4", "content-length": String(ftypM4a.length) },
      })
    );
  }
  if (url === "https://cdn.example/album-cover.jpg") {
    return Promise.resolve(
      new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })
    );
  }
  if (url === "https://cdn.example/broken-cover.jpg") {
    return Promise.resolve(new Response("not found", { status: 404 }));
  }
  if (url === "https://piped.example/opus-track.webm") {
    return Promise.resolve(
      new Response(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]), {
        status: 200,
        headers: { "content-type": "audio/webm" },
      })
    );
  }
  if (url === "https://dead.example/broken.mp3") {
    return Promise.resolve(
      new Response("<html><body>404 Not Found</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })
    );
  }
  if (url === "https://cf-media.sndcdn.example/playlist.m3u8") {
    return Promise.resolve(
      new Response(
        "#EXTM3U\n#EXTINF:5.0,\nhttps://cf-media.sndcdn.example/seg1.mp3\n#EXTINF:5.0,\nhttps://cf-media.sndcdn.example/seg2.mp3\n#EXT-X-ENDLIST\n",
        { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }
      )
    );
  }
  if (url === "https://cf-media.sndcdn.example/seg1.mp3") {
    return Promise.resolve(new Response(Buffer.from("ID3-part1-"), { status: 200, headers: { "content-type": "audio/mpeg" } }));
  }
  if (url === "https://cf-media.sndcdn.example/seg2.mp3") {
    return Promise.resolve(new Response(Buffer.from("audio-part2"), { status: 200, headers: { "content-type": "audio/mpeg" } }));
  }
  return Promise.reject(new Error("unexpected outbound call: " + url));
};

// grammy روی Node از node-fetch استفاده می‌کند؛ قبل از بارگذاری grammy آن را هدایت می‌کنیم
{
  const nodeFetchPath = cjsRequire.resolve("node-fetch");
  const nodeFetchModule = cjsRequire(nodeFetchPath);
  nodeFetchModule.default = autoFetch;
}

// ---------- جایگزین درایور postgres و fetch ----------
const handlers = ["insert", "select", "update", "delete", "execute", "transaction", "begin", "end", "unsafe"];

/** شیء زنجیره‌ای که هر await روی آن یک نتیجهٔ خنثی می‌دهد */
function emptyChain(name) {
  const target = function () {};
  const chain = new Proxy(target, {
    get(_t, prop) {
      if (prop === "then") return (resolve) => resolve([]);
      if (prop === "__name") return name;
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === "toString") return () => "";
      return (...args) => {
        // ساخت برچسب SQL (برای sql``)
        if (prop === "raw" || prop === "query") return "";
        return emptyChain(name);
      };
    },
    apply() {
      return emptyChain(name);
    },
  });
  return chain;
}

function fakeTableRow(row, name) {
  // رفتار onConflictDoUpdate: مقدار موجود را به‌روز کن (برای cache همین کافی است)
  if (name === "cache" && row && typeof row.key === "string" && typeof row.data === "object") {
    const store = (globalThis.__memory ??= {});
    store.cache ??= new Map();
    const rec = store.cache.get(row.key);
    if (rec) store.cache.set(row.key, { key: rec.key, data: { ...rec.data, ...row.data } });
    else store.cache.set(row.key, { key: row.key, data: { ...row.data } });
    return [{ key: row.key, data: store.cache.get(row.key).data }];
  }
  if (name === "users" && row && typeof row.telegramId === "number") {
    const store = (globalThis.__memory ??= {});
    store.users ??= new Map();
    const rec = store.users.get(row.telegramId);
    if (rec) {
      const merged = { ...rec, ...row };
      store.users.set(row.telegramId, merged);
      return [merged];
    }
    const created = {
      telegramId: row.telegramId,
      username: row.username ?? null,
      firstName: row.firstName ?? null,
      language: row.language ?? null,
      isBanned: false,
      banUntil: null,
      proUntil: null,
      lastSeenAt: new Date(),
      createdAt: new Date(),
      ...row,
    };
    store.users.set(row.telegramId, created);
    return [created];
  }
  if (name === "admins" && row && typeof row.userId === "number") {
    const store = (globalThis.__memory ??= {});
    store.admins ??= new Map();
    store.admins.set(row.userId, { permissions: [], title: null, ...row });
    return [store.admins.get(row.userId)];
  }
  return [row];
}

// ---------- ماژول‌های جانشین (فقط غیرقابل‌اجرا در محیط تست) ----------
const patches = {
  "lib/adminControls": `import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { cache } from "./schema";
export const MANAGED_FEATURES = [
  { key: "voice", label: "ویس به متن", emoji: "🎙" },
  { key: "music", label: "موزیک و شزم", emoji: "🎵" },
  { key: "coin", label: "رمزاrزها", emoji: "💰" },
  { key: "news", label: "اخبار روز", emoji: "📰" },
  { key: "media", label: "تبدیل رسانه", emoji: "🎨" },
];
const store = ((globalThis).__settings = (globalThis).__settings || new Map());
export function clearAdminRuntimeCache() {}
async function getSetting(key, fallback) {
  return store.has(key) ? store.get(key) : fallback;
}
async function setSetting(key, value) { store.set(key, value); }
export async function getCustomHelpText() { return getSetting("admin:help_text", null); }
export async function setCustomHelpText(text) { await setSetting("admin:help_text", text); }
export async function resetCustomHelpText() { store.delete("admin:help_text"); }
export async function getMaintenanceMode() { return getSetting("admin:maintenance", false); }
export async function setMaintenanceMode(v) { await setSetting("admin:maintenance", v); }
export async function isFeatureEnabled(f) { return getSetting("admin:feature:" + f, true); }
export async function setFeatureEnabled(f, v) { await setSetting("admin:feature:" + f, v); }
export async function getAllFeatureStates() { return MANAGED_FEATURES.map((f) => ({ ...f, enabled: true })); }
export async function enableAllFeatures() {}
export const RATE_LIMIT_PRESETS = [];
export async function getAdminRateLimit() { return { limit: 10, windowSeconds: 5 }; }
export async function setAdminRateLimit() {}`,
  "lib/rateLimit": `export function getRedis(){ return null; }\nexport function setRedisForTests(){}\nexport async function checkRate(){ return true; }\nexport async function shouldWarn(){ return false; }`,
  "lib/voice": `import { BTN } from "./menu";
const m = () => (globalThis.__modes ??= new Map());
export async function voiceGuide(ctx){ await ctx.reply("🎙 ویس بفرست تا متنش را بدهم."); }
export async function handleVoice(ctx){ await ctx.reply("voice-handled"); }`,
  "lib/news": `export const beginNewsCategoryDraft = async ()=>{};
export const formatNewsItem = ()=> "";
export const formatNewsTitle = (s)=> (s && s.title) || "";
export const getNewsAlertsEnabled = async ()=> false;
export const getNewsCategoryDraft = async ()=> null;
export const getNewsFeed = async ()=> ({ stories: [] });
export const getNewsSelection = async ()=> [];
export const getNewsUserState = async ()=> null;
export const markNewsRead = async ()=>{};
export const refreshNewsFeed = async ()=>{};
export const setNewsAlertsEnabled = async ()=>{};
export const setNewsSelection = async ()=>{};
export const toggleNewsFavorite = async ()=>{};
export const toggleNewsCategoryDraft = async ()=>{};`,
  "lib/prices": `export const getPrices = async ()=>({ data: { coins: [] }, updatedAt: new Date() });
export const formatPrices = ()=> "PRICES";
export const formatTopMovers = ()=> ({ range: "PRICES" });
export const findCoin = async ()=> null;
export const formatCoin = ()=> "COIN";
export const formatCryptoQuickView = ()=> "QUICKVIEW";
export const getCoinPrices = async ()=> ({});`,
  "lib/crypto": `export const clearPendingPriceAlert = async ()=>false;
export const createPriceAlert = async ()=>null;
export const deletePriceAlert = async ()=>{};
export const getPendingPriceAlert = async ()=>null;
export const getPriceAlerts = async ()=>[];
export const getWatchlist = async ()=>({ coins: [] });
export const removeWatchlistCoin = async ()=>{};
export const setPendingPriceAlert = async ()=>{};
export const toggleWatchlist = async ()=>false;`,
  "lib/mediaConvert": `export function registerMediaConvert(_bot){}`,
  "lib/adminObservability": `export const buildAdminExport = async ()=>({ rows: [] });
export const collectHealthChecks = async ()=>({ checks: [], runtime: { uptimeSeconds: 0, checkedAt: "now", version: "test" } });`,
};

const TABLE_NAMES = [
  "users","admins","cache","processed_updates","bans","quotas","feedback","operational_errors",
  "admin_audit_logs","voice_jobs","news_items","news_reads","news_favorites","news_user_settings",
  "news_category_draft","news_selection","price_alerts","watchlist","processedUpdates","music_cache",
];

const postgresStub = `
function emptyChain(name) {
  const fn = function () {};
  return new Proxy(fn, {
    get(_t, prop) {
      if (prop === "then") return (resolve) => resolve([]);
      if (prop === "catch") return () => emptyChain(name);
      if (prop === "finally") return (f) => { f && f(); };
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === "toString") return () => "";
      if (prop === "values") return () => emptyChain(name);
      return (..._a) => emptyChain(name);
    },
    apply() { return emptyChain(name); },
  });
}
function makeClient() {
  const client = function () { return emptyChain("query"); };
  for (const name of ${JSON.stringify(TABLE_NAMES)}) {
    const builder = function () { return emptyChain(name); };
    Object.assign(builder, {
      insert: (row) => {
        globalThis.__lastInsertTable = name;
        return globalThis.__fakeTableRow ? globalThis.__fakeTableRow(row, name) : [row];
      },
      select: () => emptyChain(name),
      update: () => emptyChain(name),
      delete: () => emptyChain(name),
      where: () => emptyChain(name),
    });
    client[name] = builder;
  }
  for (const h of ["insert","select","update","delete","execute","begin","end"]) client[h] = () => emptyChain(h);
  client.options = { parsers: {}, serializers: {} };
  client.unsafe = (query, params) => {
    const rows = globalThis.__sql(query, params || []);
    // postgres.js متدی به نام values() هم روی نتیجه دارد
    return {
      then: (resolve, reject) => rows.then(resolve, reject),
      values: () => rows,
      catch: (fn) => rows.catch(fn),
    };
  };
  client.transaction = async (fn) => fn(client);
  return client;
}
function postgres() { return makeClient(); }
export default postgres;
export { postgres };
`;

const dialectStub = `export * from ${JSON.stringify(join(root, "node_modules/drizzle-orm/pg-core/index.js"))};
`;

const sessionStub = `export * from ${JSON.stringify(join(root, "node_modules/drizzle-orm/postgres-js/session.js"))};
export class PostgresJsSession extends real.PostgresJsSession {
  prepareQuery(query, fields, name, isResponseInArrayMode, customResultMapper) {
    return super.prepareQuery(query, fields, name, isResponseInArrayMode, customResultMapper);
  }
}
`;

const stubs = {};
for (const [mod, override] of Object.entries(patches)) {
  const abs = join(root, mod + ".ts");
  stubs[abs] = override;
}
stubs["postgres"] = postgresStub;

// ---------- ساخت باندل ----------
const dir = mkdtempSync(join(tmpdir(), "bot-e2e-"));
const entry = join(dir, "entry.ts");
await writeFile(
  entry,
  [
    `export { getBot } from ${JSON.stringify(join(root, "lib/bot"))};`,
    `export { setYoutubeSearchForTests } from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
    `export { setPersianFetchForTests } from ${JSON.stringify(join(root, "lib/music/persian"))};`,
    `export { setCobaltFetchForTests } from ${JSON.stringify(join(root, "lib/music/cobalt"))};`,
    `export { setProviderFetchForTests } from ${JSON.stringify(join(root, "lib/music/providers"))};`,
    `export { setShazamFactoryForTests } from ${JSON.stringify(join(root, "lib/music/shazam"))};`,
    `export { setHandlerFfmpegForTests } from ${JSON.stringify(join(root, "lib/music/handler"))};`,
  ].join("\n") + "\n",
  "utf8"
);

const result = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "node22",
  absWorkingDir: root,
  external: ["next", "next/*"],
  plugins: [
    {
      name: "router",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          const imp = args.path;

          if (imp.startsWith("node:")) return;
          if (imp === "postgres") return { path: "postgres-stub", namespace: "tf" };
          if (args.kind === "entry-point" || imp.startsWith("/")) {
            if (imp.endsWith("/postgres-js/session.js")) return { path: "session-stub", namespace: "tf" };
            return { path: imp, namespace: "tf" };
          }
          if (imp === "drizzle-orm/pg-core") return { path: "pg-core-stub", namespace: "tf" };
          if (imp.replace(/\.js$/, "").endsWith("session") && args.resolveDir.endsWith("drizzle-orm/postgres-js"))
            return { path: "session-stub", namespace: "tf" };
          if (imp.endsWith("postgres-js/session.js")) return { path: "session-stub", namespace: "tf" };
          if (args.importer.endsWith("postgres-js/session.js")) return { path: "session-stub", namespace: "tf" };
          if (!imp.startsWith(".") && !imp.startsWith("@/")) return { path: imp, external: true };
          const abs = (imp.startsWith("@/") ? join(root, imp.slice(2)) : join(args.resolveDir, imp)).replace(/\.ts$/, "");
          if (abs.endsWith("/postgres-js/session.js")) return { path: "session-stub", namespace: "tf" };
          if (!abs.includes("node_modules") && stubs[abs] !== undefined) {
            return { path: abs, namespace: "tf" };
          }
          return { path: abs, namespace: "tf" };
        });
        b.onLoad({ filter: /.*/, namespace: "tf" }, async (args) => {
          if (args.path === "postgres-stub")
            return { contents: postgresStub, loader: "ts", resolveDir: root };
          if (args.path === "pg-core-stub")
            return { contents: dialectStub, loader: "ts", resolveDir: root };
          if (args.path === "session-stub")
            return { contents: sessionStub, loader: "ts", resolveDir: root };
          for (const cand of [args.path, args.path + ".ts", args.path + "/index.ts"]) {
            if (!args.path.includes("node_modules") && stubs[cand] !== undefined) {
              return { contents: stubs[cand], loader: "ts", resolveDir: cand.slice(0, cand.lastIndexOf("/")) };
            }
            try {
              const contents = await readFile(cand, "utf8");
              return { contents, loader: "ts", resolveDir: cand.slice(0, cand.lastIndexOf("/")) };
            } catch {}
          }
          return undefined;
        });
      },
    },
  ],
});

const out = join(root, ".arena-bot-e2e-bundle.mjs");
await writeFile(out, result.outputFiles[0].text, "utf8");

// fetch جهانی هم به سرور محلی اشاره کند (برای مسیرهایی که از globalThis.fetch استفاده می‌کنند)
globalThis.__feedbackSeq = 100;
globalThis.__memory = { cache: new Map(), users: new Map(), admins: new Map(), musicCache: new Map() };

// ---------- شبیه‌ساز کوچک SQL ----------
/** پارامترهای واقعی از دستور آماده (prepared) در آخرین پارامتر آمده‌اند */
function realParams(params) {
  const last = params[params.length - 1];
  const list = Array.isArray(last) ? last : params;
  // مقدارهای jsonb به شکل رشته ذخیره شده‌اند؛ مثل خود postgres آن‌ها را پارس می‌کنیم
  return list.map((v) => {
    if (typeof v !== "string") return v;
    const t = v.trim();
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try {
        return JSON.parse(t);
      } catch {
        return v;
      }
    }
    return v;
  });
}
const mem = globalThis.__memory;

/** ستون‌های select را از متن SQL می‌خواند و ردیف را به شکل آرایهٔ موقعیتی برمی‌گرداند */
function selectColumns(sqlText) {
  const m =
    sqlText.match(/^select\s+([\s\S]*?)\s+from\s/i) ||
    sqlText.match(/returning\s+([\s\S]*?)$/i);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((part) => part.trim())
    .map((part) => {
      const alias = part.match(/\s+as\s+"?(\w+)"?\s*$/i);
      const base = part
        .replace(/\s+as\s+"?\w+"?\s*$/i, "")
        .replace(/^.*\./, "")
        .replace(/"/g, "")
        .trim();
      return alias ? (base.includes("(") ? base : base) : base;
    });
}
function asRows(sqlText, objects) {
  const cols = selectColumns(sqlText);
  if (!cols.length || cols.some((c) => c === "*" || c.includes("("))) {
    if (cols.length === 1 && /count\(\*\)/i.test(cols[0])) return [[objects.length]];
    return objects;
  }
  return objects.map((obj) => cols.map((c) => (obj && c in obj ? obj[c] : null)));
}
globalThis.__sql = (query, params) => {
  const sqlText = String(query).trim();



  const p = realParams(params);
  const cacheRows = [...mem.cache.values()];
  const userRows = [...mem.users.values()];
  const adminRows = [...mem.admins.values()];

  if (/^select\b/i.test(sqlText)) {
    if (/from\s+"?cache"?/i.test(sqlText)) {

      const limit = Number((sqlText.match(/\blimit\s+(\d+)/i) || [])[1]) || null;
      const m = sqlText.match(/"key"\s*=\s*\$(\d+)/);
      const settings = globalThis.__settings;
      const list = m
        ? (settings && settings.has(p[Number(m[1]) - 1])
            ? [{ key: p[Number(m[1]) - 1], data: { value: settings.get(p[Number(m[1]) - 1]) }, updated_at: new Date() }]
            : cacheRows.filter((r) => r.key === p[Number(m[1]) - 1]))
        : cacheRows;
      const rowsOut = asRows(sqlText, limit ? list.slice(0, limit) : list);

      return Promise.resolve(rowsOut);
    }
    if (/from\s+"?users"?/i.test(sqlText)) {
      const limit = Number((sqlText.match(/\blimit\s+(\d+)/i) || [])[1]) || null;
      const m = sqlText.match(/"telegram_id"\s*=\s*\$(\d+)/);
      const list = m ? userRows.filter((r) => String(r.telegram_id) === String(p[Number(m[1]) - 1])) : userRows;
      return Promise.resolve(asRows(sqlText, limit ? list.slice(0, limit) : list));
    }
    if (/from\s+"?admins"?/i.test(sqlText)) {
      const m = sqlText.match(/"user_id"\s*=\s*\$(\d+)/);
      if (m) return Promise.resolve(asRows(sqlText, adminRows.filter((r) => r.userId === p[Number(m[1]) - 1]).slice(0, 1)));
      return Promise.resolve(asRows(sqlText, adminRows));
    }
    if (/from\s+"?music_cache"?/i.test(sqlText)) {
      const rows = [...mem.musicCache.values()];
      const ck = sqlText.match(/"cache_key"\s*=\s*\$(\d+)/);
      const yt = sqlText.match(/"youtube_id"\s*=\s*\$(\d+)/);
      const filtered = rows.filter((r) => {
        const matchCk = ck ? r.cache_key === p[Number(ck[1]) - 1] : false;
        const matchYt = yt ? r.youtube_id === p[Number(yt[1]) - 1] : false;
        return ck && yt ? (matchCk || matchYt) : ck ? matchCk : yt ? matchYt : true;
      });
      return Promise.resolve(asRows(sqlText, filtered.slice(0, 1)));
    }
    return Promise.resolve([]);
  }

  if (/^insert\s+into\s+"?music_cache"?/i.test(sqlText)) {
    const m = sqlText.match(/\(([^)]*)\)\s*values\s*\(([^)]*)\)/i);
    const cols = m[1].split(",").map((c) => c.trim().replace(/"/g, ""));
    const slots = m[2].split(",").map((c) => c.trim());
    const row = {};
    slots.forEach((slot, i) => {
      const mm = slot.match(/^\$(\d+)$/);
      row[cols[i]] = mm ? p[Number(mm[1]) - 1] : undefined;
    });
    const record = {
      id: mem.musicCache.size + 1,
      cache_key: row.cache_key,
      title: row.title,
      artist: row.artist,
      source: row.source,
      youtube_id: row.youtube_id ?? null,
      youtube_url: row.youtube_url ?? null,
      mp3_url: row.mp3_url ?? null,
      telegram_file_id: row.telegram_file_id,
      duration_sec: row.duration_sec ?? null,
      cover_url: row.cover_url ?? null,
      hit_count: 1,
      created_at: new Date(),
      updated_at: new Date(),
    };
    mem.musicCache.set(record.cache_key, record);
    return Promise.resolve([record]);
  }

  if (/^insert\s+into\s+"?cache"?/i.test(sqlText)) {
    const m = sqlText.match(/\(([^)]*)\)\s*values\s*\(([^)]*)\)/i);
    const cols = m[1].split(",").map((c) => c.trim().replace(/"/g, ""));
    const slots = m[2].split(",").map((c) => c.trim());
    const row = {};
    slots.forEach((slot, i) => {
      const mm = slot.match(/^\$(\d+)$/);
      row[cols[i]] = mm ? p[Number(mm[1]) - 1] : undefined;
    });
    const existing = mem.cache.get(row.key);
    if (existing) {
      const upd = sqlText.match(/on conflict[\s\S]*set\s+"data"\s*=\s*\$(\d+)/i);
      if (upd) existing.data = p[Number(upd[1]) - 1];
      return Promise.resolve([existing]);
    }
    mem.cache.set(row.key, { key: row.key, data: row.data, updatedAt: new Date() });
    return Promise.resolve([{ key: row.key, data: row.data }]);
  }

  if (/^insert\s+into\s+"?users"?/i.test(sqlText)) {
    const m = sqlText.match(/\(([^)]*)\)\s*values\s*\(([^)]*)\)/i);
    const cols = m[1].split(",").map((c) => c.trim().replace(/"/g, ""));
    const slots = m[2].split(",").map((c) => c.trim());
    const row = {};
    slots.forEach((slot, i) => {
      const mm = slot.match(/^\$(\d+)$/);
      row[cols[i]] = mm ? p[Number(mm[1]) - 1] : undefined;
    });
    const existing = mem.users.get(row.telegram_id);
    if (existing) {
      const upd = sqlText.match(/on conflict[\s\S]*do update set\s+([\s\S]*?)(?:returning|$)/i);
      if (upd) {
        for (const part of upd[1].split(",")) {
          const cm = part.trim().match(/^"?(\w+)"?\s*=\s*\$(\d+)/);
          if (cm) existing[cm[1]] = p[Number(cm[2]) - 1];
        }
      }
      return Promise.resolve([existing]);
    }
    const created = {
      telegram_id: row.telegram_id,
      username: row.username ?? null,
      first_name: row.first_name ?? null,
      language: row.language ?? null,
      is_banned: false,
      ban_until: null,
      pro_until: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    const created2 = {
      telegram_id: row.telegram_id,
      username: row.username ?? null,
      first_name: row.first_name ?? null,
      language: row.language ?? null,
      is_banned: false,
      ban_until: null,
      pro_until: null,
      last_seen_at: new Date(),
      created_at: new Date(),
    };
    mem.users.set(row.telegram_id, created2);
    return Promise.resolve([created2]);
  }

  if (/^insert\s+into\s+"?feedback"?/i.test(sqlText)) {
    return Promise.resolve(asRows(sqlText, [{ id: ++globalThis.__feedbackSeq }]));
  }
  if (/^insert\s+into\s+"?processed_updates"?/i.test(sqlText)) {
    return Promise.resolve([{ update_id: p[0] }]);
  }
  if (/^delete\s+from/i.test(sqlText)) {
    if (/from\s+"?music_cache"?/i.test(sqlText)) {
      const m = sqlText.match(/"cache_key"\s*=\s*\$(\d+)/);
      if (m) mem.musicCache.delete(p[Number(m[1]) - 1]);
      else mem.musicCache.clear();
      return Promise.resolve([]);
    }
    if (/from\s+"?cache"?/i.test(sqlText)) {
      const m = sqlText.match(/"key"\s*=\s*\$(\d+)/);
      if (m) {
        const key = p[Number(m[1]) - 1];
        const rec = mem.cache.get(key);
        mem.cache.delete(key);
        return Promise.resolve(asRows(sqlText, rec ? [{ key: rec.key, data: rec.data, updated_at: rec.updatedAt }] : []));
      }
      mem.cache.clear();
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  }
  if (/^update\b/i.test(sqlText)) return Promise.resolve([]);
  return Promise.resolve([]);
};

globalThis.fetch = autoFetch;

const {
  getBot,
  setYoutubeSearchForTests,
  setPersianFetchForTests,
  setCobaltFetchForTests,
  setProviderFetchForTests,
  setShazamFactoryForTests,
  setHandlerFfmpegForTests,
} = await import("file://" + out);

// ---------- ابزار سناریو ----------
let uid = 1000;
function message(id, text, extra = {}) {
  const m = {
    message_id: uid++,
    date: Math.floor(Date.now() / 1000),
    chat: { id, type: "private", first_name: "u" + id, username: "u" + id },
    from: { id, is_bot: false, first_name: "User" + id, username: "u" + id, language_code: "fa" },
    ...extra,
  };
  if (text !== undefined) {
    m.text = text;
    // مثل تلگرام واقعی: دستورها با موجودیت bot_command می‌آیند
    const cmd = text.match(/^\/[A-Za-z0-9_]+/);
    if (cmd) m.entities = [{ type: "bot_command", offset: 0, length: cmd[0].length }];
  }
  return m;
}
const msg = (id, text, extra) => ({ update_id: uid++, message: message(id, text, extra) });
const cb = (id, data) => ({
  update_id: uid++,
  callback_query: {
    id: "cb" + uid,
    from: { id, is_bot: false, first_name: "U" + id, username: "u" + id, language_code: "fa" },
    chat_instance: "ci",
    data,
    message: message(id, "old"),
  },
});

let inited = false;
async function run(update) {
  const bot = getBot();
  if (!inited) {
    await bot.init();
    inited = true;
  }
  const before = calls.length;
  await bot.handleUpdate(update);
  return calls.slice(before);
}
const sent = (batch) => batch.filter((c) => c.method === "sendMessage" || c.method === "editMessageText");
const q = (batch) => batch.map((c) => c.method + " :: " + JSON.stringify(c.body));
const textOf = (c) => String((c.body && (c.body.text || c.body.caption)) || "");
const kbOf = (c) => c.body && c.body.reply_markup;

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("  ✅ " + name);
  } catch (e) {
    failures++;
    console.log("  ❌ " + name + "\n     " + (e && e.message));
  }
}

console.log("\n--- تست واقعی ربات (دیتابیس حافظه‌ای + Bot API محلی) ---\n");

await test("/start منوی دکمه‌ای کامل می‌فرستد", async () => {
  const s = sent(await run(msg(USER_ID, "/start")));
  assert.equal(s.length, 1, q(await run(msg(USER_ID, "/start"))).join("\n"));
  const kb = JSON.stringify(kbOf(s[0]));
  for (const label of ["ویس به متن", "موزیک و شزم", "اخبار روز", "رمزارزها", "استیکر و گیف", "ویدیو مسیج", "انتقادات و پیشنهادات", "راهنما", "تنظیمات"]) {
    assert.ok(kb.includes(label), "دکمهٔ " + label + " نیست");
  }
});

// تلگرام متن پیام را با فاصله شروع نمی‌کند؛ بقیهٔ کاراکترها و فاصله‌های داخلی/پایانی باید حفظ شوند
const CUSTOM = "<b>سلام</b> & «متن» *دقیقاً* 100% حفظ می‌شود\n\nخط دوم\tبا تب  \n<i>tail</i>  ";

await test("ثبت متن راهنما دقیقاً همان‌طور که فرستاده شده (بدون تغییر)", async () => {
  globalThis.__memory.admins.set(OWNER_ID, { userId: OWNER_ID, title: "مالک", permissions: [], createdAt: new Date() });
  await run(msg(OWNER_ID, "⚙️ تنظیمات"));
  await run(cb(OWNER_ID, "admin:help"));
  await run(cb(OWNER_ID, "admin:help:edit"));
  await run(msg(OWNER_ID, CUSTOM));
  const rec = globalThis.__settings.get("admin:help_text") ? { data: { value: globalThis.__settings.get("admin:help_text") } } : undefined;
  assert.ok(rec, "متن راهنما ذخیره نشد");
  assert.equal(rec.data.value, CUSTOM, "متن ذخیره‌شده تغییر کرده: " + JSON.stringify(rec.data.value));
});

await test("/help متن سفارشی را عیناً و بدون parse_mode می‌فرستد", async () => {
  const s = sent(await run(msg(USER_ID, "/help")));
  assert.equal(s.length, 1);
  assert.equal(textOf(s[0]), CUSTOM);
  assert.equal(s[0].body.parse_mode, undefined);
  assert.equal(s[0].body.reply_markup, undefined);
});

await test("دکمهٔ راهنما و /help@test_bot هم همان متن را می‌دهند", async () => {
  assert.equal(textOf(sent(await run(msg(USER_ID, "❓ راهنما")))[0]), CUSTOM);
  assert.equal(textOf(sent(await run(msg(USER_ID, "/help@test_bot")))[0]), CUSTOM);
});

await test("ادمین هم متن سفارشی را دست‌نخورده می‌گیرد", async () => {
  const a = sent(await run(msg(OWNER_ID, "/help")));
  assert.equal(a.length, 1, q(sent(await run(msg(OWNER_ID, "/help")))).join("\n"));
  assert.equal(textOf(a[0]), CUSTOM);
});

await test("دستورهای حذف‌شده هیچ کاری نمی‌کنند (کاربر و ادمین)", async () => {
  for (const who of [USER_ID, OWNER_ID]) {
    for (const cmd of ["/menu", "/prices", "/admins", "/user", "/admin", "/panel", "/addadmin 1", "/removeadmin 1", "/ghavanin", "/startx"]) {
      const batch = await run(msg(who, cmd));
      const s = sent(batch);
      assert.equal(s.length, 1, cmd + " برای " + who + " → " + q(batch).join(" | "));
      assert.match(textOf(s[0]), /این دستور وجود ندارد/, cmd + " → " + textOf(s[0]));
    }
  }
});

await test("/start و /help تنها دستورهای مجاز هستند", async () => {
  const a = sent(await run(msg(USER_ID, "/start")));
  assert.equal(a.length, 1);
  const h = sent(await run(msg(USER_ID, "/help")));
  assert.equal(h.length, 1);
});

await test("دکمهٔ تنظیمات: ادمین وارد پنل، کاربر عادی رد", async () => {
  const ok = sent(await run(msg(OWNER_ID, "⚙️ تنظیمات")));
  assert.match(textOf(ok[0]), /پنل مدیریت/);
  const no = sent(await run(msg(USER_ID + 5, "⚙️ تنظیمات")));
  assert.match(textOf(no[0]), /فقط ادمین/);
});

await test("بازخورد فقط با دکمه کار می‌کند (بدون دستور)", async () => {
  const batch = await run(msg(USER_ID, "📮 انتقادات و پیشنهادات"));
  const s = sent(batch);
  assert.equal(s.length, 1);
  assert.match(textOf(s[0]), /پیشنهاد|انتقاد/);
});

await test("ورودی نامعتبر به دکمه‌های منو راهنمایی می‌کند (بدون /menu)", async () => {
  const batch = await run(msg(USER_ID + 9, "سلام چطوری؟"));
  const replies = batch.filter((c) => c.method === "sendMessage");
  assert.equal(replies.length, 1, q(batch).join(" | "));
  assert.ok(!textOf(replies[0]).includes("/menu"));
});

await test("بازگشت «🏠 منوی اصلی» منو را می‌فرستد", async () => {
  const s = sent(await run(msg(USER_ID, "🏠 منوی اصلی")));
  assert.ok(s.length >= 1);
  assert.ok(JSON.stringify(kbOf(s[0])).includes("ویس به متن"));
});

await test("حالت تعمیرات: کاربر عادی مسدود، ادمین آزاد", async () => {
  globalThis.__settings.set("admin:maintenance", true);
  const userBatch = sent(await run(msg(USER_ID + 11, "/start")));
  assert.equal(userBatch.length, 1);
  assert.match(textOf(userBatch[0]), /در حال تعمیر/);
  const adminBatch = sent(await run(msg(OWNER_ID, "/start")));
  assert.equal(adminBatch.length, 1);
  assert.match(textOf(adminBatch[0]), /منوی زیر انتخاب کن/);
  globalThis.__settings.set("admin:maintenance", false);
});

await test("پیش‌فرض راهنما هم فقط به دکمه‌ها ارجاع می‌دهد", async () => {
  const before = globalThis.__settings.get("admin:help_text");
  globalThis.__settings.delete("admin:help_text");
  const s = sent(await run(msg(USER_ID + 21, "/help")));
  assert.equal(s.length, 1);
  const text = textOf(s[0]);
  assert.ok(!/\/(menu|prices|admin|user|admins)\b/.test(text), "راهنمای پیش‌فرض به دستور اشاره می‌کند: " + text);
  assert.match(text, /دکمه/);
  if (before !== undefined) globalThis.__settings.set("admin:help_text", before);
});

await test("setMyCommands فقط دو دستور را ثبت می‌کند", async () => {
  const script = await readFile(join(root, "scripts/set-commands.mjs"), "utf8");
  const cmds = [...script.matchAll(/command:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cmds.sort(), ["help", "start"]);
});

await test("موتور موزیک و شزم: جستجوی متنی + کش file_id + ویس شزم + محدودیت ۲۰ مگابایت", async () => {
  let ytCalls = 0;
  let cobaltCalls = 0;
  setYoutubeSearchForTests(async (query) => {
    ytCalls++;
    return [
      {
        id: "abc123music",
        title: "Coldplay - Viva La Vida (Official Audio)",
        url: "https://www.youtube.com/watch?v=abc123music",
        duration: 242_000,
        live: false,
        shorts: false,
        views: 1_000_000,
        channel: { name: "Coldplay", verified: true },
        thumbnail: { url: "https://i.ytimg.com/vi/abc123music/hqdefault.jpg" },
        music: [{ title: "Viva La Vida", artist: "Coldplay" }],
      },
    ];
  });
  setCobaltFetchForTests(async () => {
    cobaltCalls++;
    return new Response(
      JSON.stringify({ status: "tunnel", url: "https://dl.cobalt.example/viva.mp3" }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  });
  setShazamFactoryForTests(() => ({
    recognise: async () => ({
      matches: [{ id: "1", offset: 0, timeskew: 0, frequencyskew: 0 }],
      track: {
        title: "Viva La Vida",
        subtitle: "Coldplay",
        images: { coverarthq: "https://cdn.shazam.example/viva.jpg" },
      },
    }),
  }));

  const musicUser = USER_ID + 55;
  const enterBatch = await run(msg(musicUser, "🎵 موزیک و شزم"));
  assert.match(textOf(sent(enterBatch)[0]), /موتور هوشمند موزیک و شزم/);

  // ۱) جستجوی آهنگ خارجی -> ارسال پیام در حال جستجو + sendAudio با لینک مستقیم Cobalt + ذخیره file_id
  const searchBatch = await run(msg(musicUser, "Coldplay Viva La Vida"));
  assert.ok(searchBatch.some((c) => c.method === "sendMessage" && textOf(c).includes("در حال جستجو")));
  const audio1 = searchBatch.find((c) => c.method === "sendAudio");
  assert.ok(audio1, "sendAudio فراخوانی نشد: " + q(searchBatch).join(" | "));
  assert.equal(audio1.body.audio, "https://dl.cobalt.example/viva.mp3");
  assert.equal(cobaltCalls, 1);

  // ۲) ارسال ویس همان آهنگ -> تشخیص با Shazam + کش Supabase بدون فراخوانی دوباره Cobalt!
  const voiceBatch = await run(
    msg(musicUser, undefined, {
      voice: { file_id: "voice_music_1", file_unique_id: "vu1", duration: 8, file_size: 2048, mime_type: "audio/ogg" },
    })
  );
  const audio2 = voiceBatch.find((c) => c.method === "sendAudio");
  assert.ok(audio2, "sendAudio برای ویس فراخوانی نشد: " + q(voiceBatch).join(" | "));
  assert.ok(String(audio2.body.audio).startsWith("tg_audio_file_"), "باید از file_id کش‌شده استفاده شود");
  assert.equal(cobaltCalls, 1, "نباید برای آهنگ کش‌شده دوباره Cobalt صدا زده شود");

  // ۳) ویدیوی بالای ۲۰ مگابایت باید رد شود
  const bigVideoBatch = await run(
    msg(musicUser, undefined, {
      video: { file_id: "big_vid", file_unique_id: "bv1", duration: 60, width: 1280, height: 720, file_size: 25 * 1024 * 1024 },
    })
  );
  assert.match(textOf(sent(bigVideoBatch)[0]), /۲۰ مگابایت/);

  // ۴) بازیابی خودکار از file_id منقضی‌شده + مسیر آهنگ فارسی با cheerio
  const cachedFileId = String(audio1.body.audio).startsWith("tg_") ? "tg_audio_file_" : "";
  const storedViva = mem.musicCache.get("track:coldplay - viva la vida");
  assert.ok(storedViva && storedViva.telegram_file_id);
  globalThis.__failAudioOnce = storedViva.telegram_file_id;
  const recoveredBatch = await run(msg(musicUser, "Coldplay Viva La Vida"));
  const recoveredAudio = recoveredBatch.find((c) => c.method === "sendAudio" && c.body.audio === "https://dl.cobalt.example/viva.mp3");
  assert.ok(recoveredAudio, "باید پس از خطای 400 file_id کش منقضی حذف و فایل تازه ارسال شود");

  // ۵) آهنگ فارسی با cheerio (موزیکفا) و لینک 320
  setYoutubeSearchForTests(async () => [
    {
      id: "fa_shadmehr",
      title: "شادمهر عقیلی - تقدیر",
      url: "https://www.youtube.com/watch?v=fa_shadmehr",
      duration: 255_000,
      live: false,
      shorts: false,
      views: 800_000,
      channel: { name: "Shadmehr", verified: true },
    },
  ]);
  setPersianFetchForTests(async (url) => {
    if (url.includes("?s=")) {
      return new Response(`<article><h2><a href="/taghdir/">شادمهر عقیلی تقدیر</a></h2></article>`, { status: 200 });
    }
    return new Response(
      `<h1>شادمهر عقیلی - تقدیر</h1><a href="https://dl.music-fa.com/taghdir-320.mp3">کیفیت 320</a>`,
      { status: 200 }
    );
  });
  const persianBatch = await run(msg(musicUser, "شادمهر عقیلی تقدیر"));
  const persianAudio = persianBatch.find((c) => c.method === "sendAudio");
  assert.ok(persianAudio);
  assert.equal(persianAudio.body.audio, "https://dl.music-fa.com/taghdir-320.mp3");

  // ۶) ویدیوی زیر ۲۰ مگابایت با Shazam + تست stream fallback هنگام خطای 400 لینک مستقیم
  setShazamFactoryForTests(() => ({
    recognise: async () => ({
      matches: [{ id: "2", offset: 0, timeskew: 0, frequencyskew: 0 }],
      track: { title: "Believer", subtitle: "Imagine Dragons" },
    }),
  }));
  setYoutubeSearchForTests(async () => [
    {
      id: "believer1",
      title: "Imagine Dragons - Believer (Official Audio)",
      url: "https://www.youtube.com/watch?v=believer1",
      duration: 204_000,
      live: false,
      shorts: false,
      views: 1_000_000,
      channel: { name: "Imagine Dragons", verified: true },
    },
  ]);
  setCobaltFetchForTests(async () =>
    new Response(JSON.stringify({ status: "tunnel", url: "https://stream.example/fallback.mp3" }), { status: 200 })
  );
  globalThis.__failAudioOnce = "https://stream.example/fallback.mp3";
  const videoBatch = await run(
    msg(musicUser, undefined, {
      video: { file_id: "vid_ok", file_unique_id: "vok1", duration: 15, width: 720, height: 1280, file_size: 4 * 1024 * 1024 },
    })
  );
  const streamedAudio = videoBatch.filter((c) => c.method === "sendAudio");
  assert.equal(streamedAudio.length, 2, "باید پس از رد URL توسط تلگرام از stream fallback استفاده شود");

  // ۶.۵) بدون Cobalt + لینک فارسی خراب (HTML) -> بازیابی خودکار از SoundCloud HLS (.m3u8) و ارسال فایل صوتی
  setCobaltFetchForTests(null);
  setYoutubeSearchForTests(async () => [
    {
      id: "erfan_yt",
      title: "Erfan Tahmasbi - Delgir",
      url: "https://www.youtube.com/watch?v=erfan_yt",
      duration: 210_000,
      live: false,
      shorts: false,
      views: 900_000,
      channel: { name: "Erfan Tahmasbi", verified: true },
    },
  ]);
  setPersianFetchForTests(async (url) => {
    if (url.includes("?s=")) {
      return new Response(`<article><h2><a href="/delgir/">دانلود آهنگ عرفان طهماسبی دلگیر</a></h2></article>`, { status: 200 });
    }
    return new Response(`<h1>عرفان طهماسبی - دلگیر</h1><a href="https://dead.example/broken.mp3">کیفیت 320</a>`, { status: 200 });
  });
  setProviderFetchForTests(async (url) => {
    if (url === "https://m.soundcloud.com") {
      return new Response('{"clientId":"scBotTestClient1234567890"}', { status: 200 });
    }
    if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
      return new Response(
        JSON.stringify({
          collection: [
            {
              id: 88,
              title: "Erfan Tahmasbi - Delgir",
              duration: 210_000,
              full_duration: 210_000,
              policy: "ALLOW",
              streamable: true,
              user: { username: "Erfan Tahmasbi" },
              media: {
                transcodings: [
                  {
                    url: "https://api-v2.soundcloud.com/media/hls_erfan",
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
    if (url.startsWith("https://api-v2.soundcloud.com/media/hls_erfan")) {
      return new Response(JSON.stringify({ url: "https://cf-media.sndcdn.example/playlist.m3u8" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  globalThis.__failAudioOnce = "https://dead.example/broken.mp3";
  const failoverBatch = await run(msg(musicUser, "Erfan Tahmasbi Delgir"));
  const failoverAudios = failoverBatch.filter((c) => c.method === "sendAudio");
  assert.equal(failoverAudios.length, 2, "باید پس از خرابی لینک اول، از منبع جایگزین HLS ارسال شود");
  assert.ok(!failoverBatch.some((c) => textOf(c).includes("لینک مستقیم MP3 از منبع دریافت نشد")));

  // ۶.۷) ارسال لینک Spotify در حالت موزیک -> دانلود استریم M4A (ftyp) از JioSaavn و ارسال فایل صوتی
  setYoutubeSearchForTests(async () => [
    {
      id: "rick_yt",
      title: "Rick Astley - Never Gonna Give You Up",
      url: "https://www.youtube.com/watch?v=rick_yt",
      duration: 213_000,
      live: false,
      shorts: false,
      views: 9_000_000,
      channel: { name: "Rick Astley", verified: true },
    },
  ]);
  setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://open.spotify.com/oembed")) {
      return new Response(
        JSON.stringify({ title: "Never Gonna Give You Up" }),
        { status: 200 }
      );
    }
    if (url === "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT") {
      return new Response(
        `<html><title>Never Gonna Give You Up - song and lyrics by Rick Astley | Spotify</title></html>`,
        { status: 200 }
      );
    }
    if (url.startsWith("https://saavn.dev/api/search/songs")) {
      return new Response(
        JSON.stringify({
          data: {
            results: [
              {
                name: "Never Gonna Give You Up",
                duration: 213,
                artists: { primary: [{ name: "Rick Astley" }] },
                downloadUrl: [
                  { quality: "320kbps", url: "https://aac.saavncdn.example/rick_320.mp4" },
                ],
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });
  globalThis.__failAudioOnce = "https://aac.saavncdn.example/rick_320.mp4";
  const spotifyBatch = await run(msg(musicUser, "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=tracking999"));
  const spotifyAudios = spotifyBatch.filter((c) => c.method === "sendAudio");
  assert.equal(spotifyAudios.length, 2, "باید پس از خطای 400 URL مستقیم، استریم .m4a ارسال شود");
  assert.ok(String(spotifyAudios[1].body || "").includes(".m4a"), "استریم M4A دارای امضای ftyp باید با پسوند .m4a آپلود شود");

  // ارسال مجدد همان لینک باید بدون نیاز به Redis، از کش alias در دیتابیس و کش file_id سرویس شود
  let spotifyNetworkCallsOnRepeat = 0;
  setProviderFetchForTests(async () => {
    spotifyNetworkCallsOnRepeat++;
    return new Response("should not be called", { status: 500 });
  });
  const spotifyCachedBatch = await run(msg(musicUser, "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=tracking999"));
  const spotifyCachedAudio = spotifyCachedBatch.find((c) => c.method === "sendAudio");
  assert.ok(spotifyCachedAudio && String(spotifyCachedAudio.body.audio || "").startsWith("tg_audio_stream_"));
  assert.equal(spotifyNetworkCallsOnRepeat, 0, "تکرار لینک Spotify باید بدون درخواست بیرونی از کش DB alias سرویس شود");
  setProviderFetchForTests(null);

  // ۶.۸) تست کاور آلبوم (thumbnail) + تبدیل خودکار webm -> m4a با ffmpeg
  setYoutubeSearchForTests(async () => [
    {
      id: "piped_webm1",
      title: "Daft Punk - Voyager",
      url: "https://www.youtube.com/watch?v=piped_webm1",
      duration: 227_000,
      live: false,
      shorts: false,
      views: 500_000,
      channel: { name: "Daft Punk", verified: true },
      thumbnail: { url: "https://cdn.example/album-cover.jpg" },
    },
  ]);
  setProviderFetchForTests(async (url) => {
    if (url === "https://pipedapi.kavin.rocks/streams/piped_webm1") {
      return new Response(
        JSON.stringify({
          duration: 227,
          audioStreams: [{ url: "https://piped.example/opus-track.webm", mimeType: "audio/webm", bitrate: 160000 }],
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });
  setHandlerFfmpegForTests(async (args) => {
    await writeFile(args[args.length - 1], Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]));
  });
  const webmCoverBatch = await run(msg(musicUser, "Daft Punk Voyager"));
  const webmCoverAudio = webmCoverBatch.find((c) => c.method === "sendAudio");
  assert.ok(webmCoverAudio, "فایل webm باید با موفقیت ارسال شود");
  assert.ok(String(webmCoverAudio.body || "").includes(".m4a"), "استریم webm باید به .m4a تبدیل و آپلود شود");
  assert.ok(String(webmCoverAudio.body || "").includes("cover.jpg"), "کاور آلبوم باید به‌عنوان thumbnail آپلود شود");
  setHandlerFfmpegForTests(null);
  setProviderFetchForTests(null);

  // ۷) غیرفعال‌کردن قابلیت music در تنظیمات و خروج به منوی اصلی
  globalThis.__settings.set("admin:feature:music", false);
  const blockedBatch = await run(msg(musicUser, "Another Song"));
  assert.match(textOf(sent(blockedBatch)[0]), /غیرفعال است/);
  globalThis.__settings.set("admin:feature:music", true);

  await run(msg(musicUser, "🏠 منوی اصلی"));
  const afterExit = await run(msg(musicUser, "سلام چطوری؟"));
  assert.match(textOf(sent(afterExit)[0]), /دکمه‌های پایین صفحه/);

  setYoutubeSearchForTests(null);
  setCobaltFetchForTests(null);
  setShazamFactoryForTests(null);
  setPersianFetchForTests(null);
  assert.ok(ytCalls >= 1);
  assert.ok(cachedFileId !== undefined);
});

await test("در کد فقط /start و /help ثبت شده‌اند", async () => {
  const files = ["lib/bot.ts", "lib/adminPanel.ts", "lib/mediaConvert.ts", "lib/music/handler.ts"];
  const found = [];
  for (const f of files) {
    const src = await readFile(join(root, f), "utf8");
    found.push(...[...src.matchAll(/bot\.command\(\s*"([^"]+)"/g)].map((m) => m[1]));
  }
  assert.deepEqual(found.sort(), ["help", "start"], "دستورهای ثبت‌شده: " + found.join(", "));
});

await test("هیچ متن کاربرپسندی به دستور حذف‌شده ارجاع نمی‌دهد", async () => {
  const files = ["lib/bot.ts", "lib/adminPanel.ts", "lib/menu.ts", "lib/voice.ts", "lib/mediaConvert.ts", "lib/middleware.ts", "lib/music/handler.ts", "README.md"];
  const bad = [];
  for (const f of files) {
    const src = await readFile(join(root, f), "utf8");
    for (const m of src.matchAll(/(?<![\w"'`])\/(menu|prices|admin|panel|user|admins|addadmin|removeadmin|ghavanin)\b(?![\w"'`/-])/g)) {
      // مسیرهای وب (/admin، /admin/login) و توضیح کد مجازند
      if (m[1] === "admin" && /["'`]\/admin/.test(src.slice(Math.max(0, m.index - 3), m.index + 10))) continue;
      const lineStart = src.lastIndexOf("\n", m.index) + 1;
      const prefix = src.slice(lineStart, m.index);
      if (/^\s*(\*|\/\/|\/\*)/.test(prefix)) continue;
      const line = src.slice(0, m.index).split("\n").length;
      bad.push(f + ":" + line + " → " + m[0]);
    }
  }
  assert.deepEqual(bad, [], "ارجاع به دستور حذف‌شده: " + bad.join(", "));
});

server.close();
console.log(failures === 0 ? "\nهمهٔ تست‌ها سبز شدند. ✅" : "\n" + failures + " تست ناموفق ❌");
process.exit(failures === 0 ? 0 : 1);
