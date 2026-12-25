/**
 * تست یکپارچهٔ ربات با همان مسیر واقعی کد:
 *  - lib/db.ts واقعی است و درایور postgres با یک پایگاه‌دادهٔ حافظه‌ای جابه‌جا می‌شود
 *  - middleware واقعی (userGuard، featureGuard، throttle، dedupe) اجرا می‌شود
 *  - درخواست‌های Bot API فقط به سرور محلی می‌روند (auto-fetch که همانند fetch عمل می‌کند)
 * اجرا: npm run test:bot
 */
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { build } from "esbuild";

const OWNER_ID = 424242;
const USER_ID = 777001;
const root = process.cwd();
const cjsRequire = createRequire(join(root, "package.json"));

// Actual playable media fixtures: signatures alone do not exercise delivery.
const fixtureDir = mkdtempSync(join(tmpdir(), "bot-real-media-"));
const fixtureFfmpeg = cjsRequire("@ffmpeg-installer/ffmpeg").path;
const makeFixture = (name, args) => {
  const path = join(fixtureDir, name);
  execFileSync(fixtureFfmpeg, ["-v", "error", "-y", ...args, path]);
  return readFileSync(path);
};
const voiceFixture = makeFixture("voice.ogg", ["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libopus"]);
const m4aFixture = makeFixture("song.m4a", ["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "aac", "-metadata", "album=Original album"]);
const webmFixture = makeFixture("song.webm", ["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libopus"]);
const coverFixture = makeFixture("cover.jpg", ["-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1"]);

process.env.BOT_TOKEN = "12345:TEST";
process.env.DATABASE_URL = "postgres://fake/fake";
process.env.OWNER_ID = String(OWNER_ID);

// ---------- سرور جعلی Bot API ----------
const calls = [];
const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const method = (req.url || "").split("/").pop() || "";
    const rawBuf = Buffer.concat(chunks);
    // body: شیء JSON برای درخواست‌های معمولی؛ رشتهٔ خام (latin1) برای multipart
    let body = null;
    try {
      body = rawBuf.length ? JSON.parse(rawBuf.toString("utf8")) : null;
    } catch {
      body = rawBuf.toString("latin1");
    }
    calls.push({ method, body, raw: rawBuf.toString("latin1"), rawText: rawBuf.toString("utf8") });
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
    const ALLOWED_HTML_TAGS = new Set(["b", "strong", "i", "em", "u", "ins", "s", "strike", "del", "code", "pre", "a", "tg-spoiler", "blockquote"]);
    const validateTelegramHtml = (text) => {
      if (typeof text !== "string") return null;
      const stack = [];
      let i = 0;
      while (i < text.length) {
        const lt = text.indexOf("<", i);
        const gt = text.indexOf(">", i);
        if (gt !== -1 && (lt === -1 || gt < lt)) {
          return 'Unescaped ">" character';
        }
        if (lt === -1) break;
        const end = text.indexOf(">", lt + 1);
        if (end === -1) return 'Unclosed "<" character';
        const inner = text.slice(lt + 1, end);
        if (inner.includes("<")) return 'Unescaped "<" inside tag';
        const m = inner.match(/^(\/?)([a-zA-Z0-9-]+)(?:\s+href="[^"]*")?$/);
        if (!m) return `Invalid HTML tag <${inner}>`;
        const isClose = m[1] === "/";
        const tag = m[2].toLowerCase();
        if (!ALLOWED_HTML_TAGS.has(tag)) return `Disallowed HTML tag <${tag}>`;
        if (isClose) {
          if (stack.length === 0 || stack[stack.length - 1] !== tag) {
            return `Unexpected closing tag </${tag}>`;
          }
          stack.pop();
        } else {
          stack.push(tag);
        }
        i = end + 1;
      }
      if (stack.length > 0) {
        return `Can't find end tag corresponding to start tag "${stack[stack.length - 1]}"`;
      }
      return null;
    };

    if (method === "sendVideo") {
      res.end(JSON.stringify({ ok: true, result: {
        message_id: calls.length,
        date: 0,
        chat: { id: body?.chat_id || USER_ID, type: "private" },
        video: { file_id: "tg_music_video_file", file_unique_id: "music-video-1", width: 640, height: 360, duration: 210 },
      } }));
      return;
    }
    if (method === "sendPhoto") {
      if (body && body.parse_mode === "HTML" && body.caption) {
        const htmlErr = validateTelegramHtml(body.caption);
        if (htmlErr) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error_code: 400, description: `Bad Request: can't parse entities: ${htmlErr}` }));
          return;
        }
      }
      res.end(
        JSON.stringify({
          ok: true,
          result: {
            message_id: calls.length,
            date: 0,
            chat: { id: (body && body.chat_id) || USER_ID, type: "private" },
            caption: body && body.caption,
            photo: [
              { file_id: "tg_cover_small_" + calls.length, file_size: 8_000, width: 90, height: 90 },
              { file_id: "tg_cover_photo_" + calls.length, file_size: 180_000, width: 600, height: 600 },
            ],
          },
        })
      );
      return;
    }
    if (method === "sendMessage" || method === "editMessageText") {
      if (
        method === "sendMessage" &&
        globalThis.__stallSendMessageOnce &&
        body &&
        typeof body.text === "string" &&
        body.text.includes(globalThis.__stallSendMessageOnce)
      ) {
        // Model a Bot API connection that never answers: only the caller's own
        // abort signal can release it.
        globalThis.__stallSendMessageOnce = null;
        return;
      }
      if (body && body.parse_mode === "HTML" && body.text) {
        const htmlErr = validateTelegramHtml(body.text);
        if (htmlErr) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error_code: 400, description: `Bad Request: can't parse entities: ${htmlErr}` }));
          return;
        }
      }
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
      // The test uploads synthetic audio bytes. Mirror its declared duration in
      // the fake Telegram response so cache-validation tests model a valid file.
      const multipartDuration =
        typeof body === "string" ? body.match(/name="duration"\r\n\r\n(\d+)/)?.[1] : undefined;
      let responseDuration = Number(multipartDuration ?? body?.duration) || 210;
      if (typeof globalThis.__overrideTelegramAudioDurationOnce === "number") {
        responseDuration = globalThis.__overrideTelegramAudioDurationOnce;
        globalThis.__overrideTelegramAudioDurationOnce = null;
      }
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
              duration: responseDuration,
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
    return Promise.resolve(new Response(voiceFixture, { status: 200 }));
  }
  if (url === "https://stream.example/fallback.mp3") {
    return Promise.resolve(
      new Response(Buffer.from("ID3-streamed-mp3"), {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": "16" },
      })
    );
  }
  if (url === "https://cf-media.sndcdn.example/rick.m4a") {
    const ftypM4a = m4aFixture;
    return Promise.resolve(
      new Response(ftypM4a, {
        status: 200,
        headers: { "content-type": "audio/mp4", "content-length": String(ftypM4a.length) },
      })
    );
  }
  if (url === "https://cdn.example/music-video.mp4") {
    const mp4 = Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00]);
    return Promise.resolve(new Response(mp4, {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": String(mp4.length) },
    }));
  }
  if (url === "https://cdn.example/album-cover.jpg") {
    return Promise.resolve(
      new Response(coverFixture, {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })
    );
  }
  if (url === "https://cdn.example/broken-cover.jpg") {
    return Promise.resolve(new Response("not found", { status: 404 }));
  }
  // کاور یوتیوب/موزیک‌فا (برای پیام اول و thumbnail صوت)
  if (url === "https://i.ytimg.com/vi/abc123music/hqdefault.jpg") {
    return Promise.resolve(
      new Response(coverFixture, {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })
    );
  }
  // MP3 carries valid album metadata plus provider-promo title/artist frames; only the ad identity is replaced.
  if (
    url === "https://cf-media.sndcdn.example/viva.mp3" ||
    url === "https://cf-media.sndcdn.example/duration-mismatch.mp3" ||
    url === "https://dl.music-fa.com/taghdir-320.mp3"
  ) {
    const makeTextFrame = (id, value) => {
      const payload = Buffer.concat([Buffer.from([0]), Buffer.from(value, "latin1")]);
      const frame = Buffer.alloc(10 + payload.length);
      frame.write(id, 0, "ascii"); frame.writeUInt32BE(payload.length, 4); payload.copy(frame, 10);
      return frame;
    };
    const body = Buffer.concat([
      makeTextFrame("TIT2", "Download from MUSIC-FA"),
      makeTextFrame("TPE1", "MUSIC-FA"),
      makeTextFrame("TALB", "Source Album"),
    ]);
    const legacyHeader = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1");
    const size = body.length;
    legacyHeader[6] = (size >>> 21) & 0x7f; legacyHeader[7] = (size >>> 14) & 0x7f;
    legacyHeader[8] = (size >>> 7) & 0x7f; legacyHeader[9] = size & 0x7f;
    const legacyTag = Buffer.concat([legacyHeader, body]);
    const frames = Buffer.from([0xff, 0xfb, 0x90, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
    return Promise.resolve(
      new Response(Buffer.concat([legacyTag, frames]), {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": String(legacyTag.length + frames.length) },
      })
    );
  }
  // کاور iTunes (نسخهٔ 600x600 برای پیام تصویر، 300x300 برای تامبنیل صوت)
  if (url.startsWith("https://is1-ssl.mzstatic.com/image/thumb/Music/")) {
    return Promise.resolve(
      new Response(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(512, 0x20)]), {
        status: 200,
        headers: { "content-type": "image/jpeg" },
      })
    );
  }
  // درخواست‌های غنی‌سازی متادیتا در تست مسدودند (مگر خود تست آن‌ها را mock کند)
  if (/itunes\.apple\.com|api\.deezer\.com/.test(url)) {
    return Promise.resolve(new Response("blocked in tests", { status: 404 }));
  }
  if (url === "https://cf-media.sndcdn.example/opus-track.webm") {
    return Promise.resolve(
      new Response(webmFixture, {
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
export const BUTTON_INTRO_BUTTONS = [
  { key: "voice", btn: "voice" },
  { key: "music", btn: "music" },
  { key: "news", btn: "news" },
  { key: "prices", btn: "prices" },
  { key: "media_video_note", btn: "mediaVideoNote" },
  { key: "media_stickers", btn: "mediaStickers" },
  { key: "feedback", btn: "feedback" },
  { key: "help", btn: "help" },
];
export function isButtonIntroKey(v) { return BUTTON_INTRO_BUTTONS.some((e) => e.key === v); }
export async function getButtonIntroEntry(key) {
  const raw = await getSetting("admin:button_intro:" + key, null);
  if (!raw) return null;
  if (typeof raw === "string") return { text: raw };
  return raw.text ? { text: raw.text, entities: raw.entities } : null;
}
export async function getButtonIntro(key) { return (await getButtonIntroEntry(key))?.text ?? null; }
export async function setButtonIntro(key, text, entities) {
  if (text === null) store.delete("admin:button_intro:" + key);
  else await setSetting("admin:button_intro:" + key, entities && entities.length ? { text, entities } : text);
}
export async function getAllButtonIntros() {
  const entries = await Promise.all(BUTTON_INTRO_BUTTONS.map(async (e) => [e.key, await getButtonIntro(e.key)]));
  return new Map(entries);
}
export async function sendButtonIntro(ctx, key, replyMarkup) {
  const entry = await getButtonIntroEntry(key);
  if (!entry) return false;
  const other = {};
  if (entry.entities && entry.entities.length) other.entities = entry.entities;
  if (replyMarkup !== undefined) other.reply_markup = replyMarkup;
  if (Object.keys(other).length) await ctx.reply(entry.text, other);
  else await ctx.reply(entry.text);
  return true;
}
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
  "lib/news": `export const archiveNewsStory = async ()=>{};
export const changeNewsSelection = async ()=>{};
export const clearNewsReads = async ()=>{};
export const getArchivedNewsStories = async ()=> [];
export const searchNewsStories = async ()=> [];
export const beginNewsCategoryDraft = async ()=>{};
export const formatNewsItem = ()=> "";
export const formatNewsRelativeTime = ()=> "همین حالا";
export const formatNewsTitle = (s)=> s || "";
export const latinNewsDigits = (s)=> s;
export const getNewsAlertsEnabled = async ()=> false;
export const getNewsCategoryDraft = async ()=> null;
export const getNewsFeed = async ()=> (globalThis.__newsFeed ?? { stories: [], categories: [], updatedAt: new Date().toISOString(), stale: false });
export const getNewsSelection = async ()=> [];
export const getNewsUserState = async ()=> ({ favoriteIds: [], readIds: globalThis.__newsRead ?? [], deliveredIds: [] });
export const saveNewsUnreadSession = async (_user, ids)=>{ globalThis.__unreadSession = ids; };
export const getNewsUnreadSession = async ()=> globalThis.__unreadSession ?? null;
export const markNewsRead = async (_user, id)=>{ (globalThis.__newsRead ??= []).push(id); };
export const refreshNewsFeed = async ()=>{};
export const setNewsAlertsEnabled = async ()=>{};
export const setNewsSelection = async ()=>{};
export const toggleNewsFavorite = async ()=>{};
export const toggleNewsAlerts = async ()=>({ enabled: false, noSelection: false });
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
  // مسیر Video Note در تست اختصاصی scripts/test-media-convert.mjs پوشش داده می‌شود
  "lib/videoNotePipeline": `export const claimMediaJob=async()=>true;
export const releaseMediaJob=async()=>{};
export const reapStaleMediaJobs=async()=>{};
export const runVideoNotePipeline=async()=>({ok:false,reason:"user",message:"x",elapsedMs:0});
export const STATUS={received:()=>"",probed:()=>"",converting:()=>"",retrying:()=>"",sending:()=>"",done:()=>"",expired:()=>""};
export const GENERIC_FAILURE="";
export const MEDIA_BUDGET={totalMs:48000,downloadMs:12000,probeMs:8000,deliverReserveMs:6000,leaseMs:90000};`,
  "lib/mediaStatus": `export class MediaStatus{constructor(){this.id=undefined}async start(){this.id=1}update(){return Promise.resolve()}finish(){return Promise.resolve()}}`,
  "lib/adminObservability": `export const buildAdminExport = async ()=>({ rows: [] });
export const collectHealthChecks = async ()=>({ checks: [], runtime: { uptimeSeconds: 0, checkedAt: "now", version: "test" } });`,
};

const TABLE_NAMES = [
  "users","admins","cache","processed_updates","bans","quotas","feedback","operational_errors",
  "admin_audit_logs","voice_jobs","media_jobs","news_delivery_queue",
  "price_alerts","watchlist","processedUpdates","music_cache",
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
    `export { getBot, botApiTimeoutSeconds } from ${JSON.stringify(join(root, "lib/bot"))};`,
    `export { setYoutubeSearchForTests } from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
    `export { setPersianFetchForTests } from ${JSON.stringify(join(root, "lib/music/persian"))};`,
    `export { setCobaltFetchForTests } from ${JSON.stringify(join(root, "lib/music/cobalt"))};`,
    `export { setYoutubeDirectVideoForTests } from ${JSON.stringify(join(root, "lib/music/youtubeDirectVideo"))};`,
    `export { setMusicVideoMediaProbeForTests } from ${JSON.stringify(join(root, "lib/music/musicVideoMedia"))};`,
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
      const selected = limit ? list.slice(0, limit) : list;
      const rowsOut = asRows(sqlText, selected.map(row => ({ ...row, updated_at: row.updated_at ?? row.updatedAt })));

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
      // حذف بدون کلید = housekeeping تصادفی؛ فقط ردیف‌های کهنه را پاک می‌کند و این‌جا ردیف کهنه‌ای نیست.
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
  botApiTimeoutSeconds,
  setYoutubeSearchForTests,
  setPersianFetchForTests,
  setCobaltFetchForTests,
  setYoutubeDirectVideoForTests,
  setMusicVideoMediaProbeForTests,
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
const q = (batch) => batch.map((c) => c.method + " :: " + JSON.stringify(c.body).slice(0, 300));
const textOf = (c) => String((c.body && (c.body.text || c.body.caption)) || "");
/** مقدار یک فیلد فرم: از بدنهٔ JSON یا از بدنهٔ خام multipart */
const CRLF = String.fromCharCode(13, 10);
function fieldOf(c, field) {
  if (c.body && typeof c.body === "object" && c.body[field] !== undefined) return String(c.body[field]);
  // مقدار فیلدهای فرم با utf8 خوانده می‌شود تا متن فارسی درست مقایسه شود
  const raw = String(c.rawText ?? c.raw ?? "");
  const at = raw.indexOf('name="' + field + '"');
  if (at < 0) return undefined;
  const start = raw.indexOf(CRLF + CRLF, at);
  if (start < 0) return undefined;
  const end = raw.indexOf(CRLF + "--", start + 4);
  return raw.slice(start + 4, end < 0 ? undefined : end);
}
const hasField = (c, field) =>
  c.body && typeof c.body === "object"
    ? c.body[field] !== undefined
    : String(c.rawText ?? c.raw ?? "").includes(`name="${field}"`);
const isUploadCall = (c) => typeof c.body === "string";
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

await test("/start منو را با ترتیب درخواستی می‌فرستد و راهنما و تنظیمات را از کاربر عادی پنهان می‌کند", async () => {
  const s = sent(await run(msg(USER_ID, "/start")));
  assert.equal(s.length, 1, q(await run(msg(USER_ID, "/start"))).join("\n"));
  const markup = kbOf(s[0]);
  assert.deepEqual(markup?.keyboard, [
    ["⚡️ دانلودر  Instagram & TikTok"],
    ["🎧 دانلودر  Spotify & SoundCloud"],
    ["🪄 ویدئو مسیج بساز", "🎙 ویس ⟵ متن"],
    ["✨ Sticker | GIF"],
    ["💰 قیمت ارزها", "📰 خبرهای امروز"],
  ]);
  const kb = JSON.stringify(markup);
  assert.ok(!kb.includes("راهنما"), "راهنما نباید در منوی اصلی باشد");
  assert.ok(!kb.includes("تنظیمات"), "دکمهٔ ادمین تنظیمات نباید برای کاربر عادی نمایش داده شود");
});

await test("/start منوی ادمین را با تنظیمات در انتها می‌فرستد", async () => {
  const s = sent(await run(msg(OWNER_ID, "/start")));
  assert.equal(s.length, 1);
  assert.deepEqual(kbOf(s[0])?.keyboard, [
    ["⚡️ دانلودر  Instagram & TikTok"],
    ["🎧 دانلودر  Spotify & SoundCloud"],
    ["🪄 ویدئو مسیج بساز", "🎙 ویس ⟵ متن"],
    ["✨ Sticker | GIF"],
    ["💰 قیمت ارزها", "📰 خبرهای امروز"],
    ["⚙️ تنظیمات"],
  ]);
});

// تلگرام متن پیام را با فاصله شروع نمی‌کند؛ بقیهٔ کاراکترها و فاصله‌های داخلی/پایانی باید حفظ شوند
const CUSTOM = "<b>سلام</b> & «متن» *دقیقاً* 100% حفظ می‌شود\n\nخط دوم\tبا تب  \n<i>tail</i>  ";

await test("ثبت متن راهنما از بخش «متن دکمه‌های کاربران» دقیقاً همان‌طور که فرستاده شده (با entities)", async () => {
  globalThis.__memory.admins.set(OWNER_ID, { userId: OWNER_ID, title: "مالک", permissions: [], createdAt: new Date() });
  const panelKb = JSON.stringify(kbOf(sent(await run(msg(OWNER_ID, "⚙️ تنظیمات")))[0]));
  assert.ok(!panelKb.includes("📝 متن راهنما"), "دکمهٔ تکراری متن راهنما باید حذف شده باشد");
  assert.ok(panelKb.includes("🔤 متن دکمه‌های کاربران"), "دکمهٔ متن دکمه‌های کاربران نیست");
  await run(cb(OWNER_ID, "admin:intro"));
  await run(cb(OWNER_ID, "admin:intro:edit:help"));
  const helpEntities = [{ type: "bold", offset: 0, length: 6 }, { type: "blockquote", offset: 7, length: 10 }];
  const helpMsg = msg(OWNER_ID, CUSTOM);
  helpMsg.message.entities = helpEntities;
  await run(helpMsg);
  const rec = globalThis.__settings.get("admin:button_intro:help");
  assert.ok(rec && rec.text === CUSTOM, "متن راهنما ذخیره نشد");
  assert.deepEqual(rec.entities, helpEntities, "entities (بولد/نقل‌قول) ذخیره نشد");
});

await test("/help متن سفارشی را عیناً با entities و بدون parse_mode می‌فرستد", async () => {
  const s = sent(await run(msg(USER_ID, "/help")));
  assert.equal(s.length, 1);
  assert.equal(textOf(s[0]), CUSTOM);
  assert.equal(s[0].body.parse_mode, undefined);
  assert.ok(Array.isArray(s[0].body.entities) && s[0].body.entities.length === 2, "entities ارسال نشد");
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

// ---------- متن پیام بعد از دکمه‌های منو (تنظیمیِ ادمین) ----------
const INTRO_VOICE = "سلام! 🎙 ویست رو بفرست؛ چند لحظه بعد متنش رو می‌گیری.";
const INTRO_MUSIC = "🎵 اسم آهنگ یا یک تیکه از شعرش رو بفرست 🎧";

await test("پنل: دکمهٔ «🔤 متن دکمه‌های کاربران» و فهرست ۸ دکمه", async () => {
  await run(cb(OWNER_ID, "admin:intro:reset:help"));
  const panelKb = JSON.stringify(kbOf(sent(await run(msg(OWNER_ID, "⚙️ تنظیمات")))[0]));
  assert.ok(panelKb.includes("🔤 متن دکمه‌های کاربران"), "دکمهٔ پنل نیست: " + panelKb);
  const mgr = textOf(sent(await run(cb(OWNER_ID, "admin:intro")))[0]);
  for (const label of ["ویس ⟵ متن", "🎧 دانلودر  Spotify & SoundCloud", "خبرهای امروز", "قیمت ارزها", "🪄 ویدئو مسیج بساز", "✨ Sticker | GIF", "نظرت چیه؟", "راهنما"]) {
    assert.ok(mgr.includes(label), "ردیف " + label + " نیست");
  }
  assert.ok(mgr.includes("همه روی متن خود ربات"), "وضعیت اولیه اشتباه است: " + mgr);
});

await test("ذخیرهٔ متن دکمه عیناً (بدون تغییر) و فقط برای همان دکمه", async () => {
  await run(cb(OWNER_ID, "admin:intro:edit:voice"));
  await run(msg(OWNER_ID, INTRO_VOICE));
  assert.equal(globalThis.__settings.get("admin:button_intro:voice"), INTRO_VOICE, "متن عوض شده یا ذخیره نشده");
  const s = sent(await run(msg(USER_ID + 71, "🎙 ویس ⟵ متن")));
  assert.equal(s.length, 1, q(await run(msg(USER_ID + 71, "🎙 ویس ⟵ متن"))).join(" | "));
  assert.equal(textOf(s[0]), INTRO_VOICE);
  assert.equal(s[0].body.parse_mode, undefined, "متن سفارشی نباید با قالب بفرستد");
  assert.deepEqual(s[0].body.reply_markup?.keyboard, [["✖️ لغو"]], "متن سفارشی دکمهٔ حالت‌دار باید کیبورد لغو داشته باشد");
  const other = sent(await run(msg(USER_ID + 71, "🎧 دانلودر  Spotify & SoundCloud")));
  assert.ok(other.length >= 1, "دکمهٔ دیگر باید پاسخ بدهد");
  assert.ok(!other.some((c) => textOf(c) === INTRO_VOICE), "متن این دکمه نباید به دکمهٔ دیگر برسد");
});

await test("دکمهٔ بدون متن سفارشی، پاسخ همیشگی‌اش را می‌فرستد", async () => {
  const s = sent(await run(msg(USER_ID + 72, "📰 خبرهای امروز")));
  assert.ok(s.length >= 1, "دکمهٔ خبر باید پاسخ بدهد");
  assert.ok(!s.some((c) => textOf(c) === INTRO_VOICE), "متن دکمهٔ دیگر به این دکمه راه پیدا کرده");
});

await test("🔁 برگشت به متن خود ربات: فقط همان دکمه آزاد می‌شود", async () => {
  await run(cb(OWNER_ID, "admin:intro"));
  await run(cb(OWNER_ID, "admin:intro:reset:voice"));
  assert.equal(globalThis.__settings.get("admin:button_intro:voice"), undefined, "حذف نشد");
  const s = sent(await run(msg(USER_ID + 73, "🎙 ویس ⟵ متن")));
  assert.ok(s.length >= 1);
  assert.ok(!s.some((c) => textOf(c) === INTRO_VOICE), "هنوز متن سفارشی می‌رود");
});

await test("جایگزینی متن دکمهٔ موزیک، راهنمای ورودی بخش را می‌پوشاند", async () => {
  await run(cb(OWNER_ID, "admin:intro:edit:music"));
  await run(msg(OWNER_ID, INTRO_MUSIC));
  const s = sent(await run(msg(USER_ID + 74, "🎧 دانلودر  Spotify & SoundCloud")));
  assert.equal(s.length, 1, q(await run(msg(USER_ID + 74, "🎧 دانلودر  Spotify & SoundCloud"))).join(" | "));
  assert.equal(textOf(s[0]), INTRO_MUSIC);
  await run(cb(OWNER_ID, "admin:intro:reset:music"));
  assert.equal(globalThis.__settings.get("admin:button_intro:music"), undefined);
});

await test("دکمه‌های کیبورد قدیمی همان بخش دکمهٔ جدید را باز می‌کنند", async () => {
  for (const [offset, oldLabel, newLabel] of [
    [76, "🎧 دانلودر Spotify", "🎧 دانلودر  Spotify & SoundCloud"],
    [77, "⚡️دانلودر  Insta & TikTok", "⚡️ دانلودر  Instagram & TikTok"],
  ]) {
    const fromOld = sent(await run(msg(USER_ID + offset, oldLabel)));
    const fromNew = sent(await run(msg(USER_ID + offset + 10, newLabel)));
    assert.ok(fromNew.length >= 1, "دکمهٔ جدید پاسخی نداد: " + newLabel);
    assert.deepEqual(fromOld.map(textOf), fromNew.map(textOf), "پاسخ دکمهٔ قدیمی فرق دارد: " + oldLabel);
    assert.deepEqual(fromOld.map(kbOf), fromNew.map(kbOf));
  }
});

await test("متن دکمهٔ راهنما پس از لغو به راهنمای پیش‌فرض برمی‌گردد", async () => {
  await run(cb(OWNER_ID, "admin:intro:edit:help"));
  await run(msg(OWNER_ID, "راهنما بعداً 🙏"));
  assert.equal(textOf(sent(await run(msg(USER_ID + 75, "❓ راهنما")))[0]), "راهنما بعداً 🙏");
  await run(cb(OWNER_ID, "admin:intro:reset:help"));
  assert.match(textOf(sent(await run(msg(USER_ID + 75, "❓ راهنما")))[0]), /راهنما/, "باید به متن پیش‌فرض راهنما برگردد");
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

await test("/start و /help و /comment دستورهای مجاز هستند", async () => {
  const a = sent(await run(msg(USER_ID, "/start")));
  assert.equal(a.length, 1);
  const h = sent(await run(msg(USER_ID, "/help")));
  assert.equal(h.length, 1);
});

await test("دکمهٔ تنظیمات: ادمین وارد پنل، کاربر عادی رد", async () => {
  const ok = sent(await run(msg(OWNER_ID, "⚙️ تنظیمات")));
  assert.match(textOf(ok[0]), /پنل مدیریت/);
  const no = sent(await run(msg(USER_ID + 5, "⚙️ تنظیمات")));
  assert.match(textOf(no[0]), /ادمین این ربات نیستید/);
});

await test("بازخورد با دستور /comment ثبت می‌شود", async () => {
  const batch = await run(msg(USER_ID, "/comment"));
  const s = sent(batch);
  assert.equal(s.length, 1);
  assert.match(textOf(s[0]), /پیشنهاد|انتقاد/);
  assert.deepEqual(kbOf(s[0]).keyboard, [["✖️ لغو"]]);
  const saved = sent(await run(msg(USER_ID, "پیشنهاد من برای بهتر شدن ربات")));
  assert.match(textOf(saved[0]), /بازخوردت ثبت شد/);
  assert.ok(!JSON.stringify(kbOf(saved[0])).includes("نظرت چیه؟"));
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
  assert.ok(JSON.stringify(kbOf(s[0])).includes("🎙 ویس ⟵ متن"));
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

await test("setMyCommands سه دستور را ثبت می‌کند", async () => {
  const script = await readFile(join(root, "scripts/set-commands.mjs"), "utf8");
  const cmds = [...script.matchAll(/command:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cmds.sort(), ["comment", "help", "start"]);
  assert.match(script, /command:\s*"comment",\s*description:\s*"کامنت"/);
});

await test("خبر: خانه، فهرست عددی، مرور دسته و بازگشت از عکس", async () => {
  globalThis.__newsFeed = { updatedAt: new Date().toISOString(), stale: false,
    categories: [{ id: "123456abcdef", label: "ایران", count: 1 }],
    stories: [{ id: "1234567890abcdef", title: "تیتر تست", categoryId: "123456abcdef", category: "ایران", description: "خلاصه", publishedAt: null }] };
  try {
    let result = sent(await run(cb(USER_ID, "menu:news")));
    const home = kbOf(result.at(-1)).inline_keyboard;
    assert.deepEqual(home[0].map((button) => button.text), ["🗞 همهٔ خبرها", "🆕 تازه‌ها"]);
    assert.deepEqual(home[1].map((button) => button.text), ["⭐ ذخیره‌ها", "📚 خونده‌شده‌ها"]);
    assert.equal(home[2][0].text, "🔄 بیار دوباره");
    assert.ok(JSON.stringify(home).includes("news:browse"));
    result = sent(await run(cb(USER_ID, "news:list:unread:0")));
    assert.match(textOf(result.at(-1)), /تیتر تست/);
    assert.ok(JSON.stringify(kbOf(result.at(-1))).includes("news:open:unread:1234567890abcdef"));
    assert.ok(JSON.stringify(kbOf(result.at(-1))).includes("📰 خبر 1"));
    result = sent(await run(cb(USER_ID, "news:browse")));
    assert.ok(JSON.stringify(kbOf(result.at(-1))).includes("news:list:cat-123456abcdef:0"));
    const update = cb(USER_ID, "news:list:all:0");
    delete update.callback_query.message.text;
    update.callback_query.message.photo = [{ file_id: "photo", file_unique_id: "p", width: 10, height: 10 }];
    const calls = await run(update);
    assert.ok(calls.some((call) => call.method === "deleteMessage"));
    assert.ok(calls.some((call) => call.method === "sendMessage"));
  } finally { delete globalThis.__newsFeed; }
});

await test("خبر: پیمایش تازه‌ها بعد از خواندن خبر", async () => {
  globalThis.__newsRead = [];
  globalThis.__newsFeed = { updatedAt: new Date().toISOString(), stale: false, categories: [], stories: [
    { id: "1111111111111111", title: "اول", categoryId: "123456abcdef", category: "ایران", description: "متن", publishedAt: null },
    { id: "2222222222222222", title: "دوم", categoryId: "123456abcdef", category: "ایران", description: "متن", publishedAt: null },
  ] };
  try {
    await run(cb(USER_ID, "news:list:unread:0"));
    let result = sent(await run(cb(USER_ID, "news:open:unread:1111111111111111")));
    assert.ok(JSON.stringify(kbOf(result.at(-1))).includes("news:open:unread:2222222222222222"));
    result = sent(await run(cb(USER_ID, "news:open:unread:2222222222222222")));
    assert.ok(JSON.stringify(kbOf(result.at(-1))).includes("news:open:unread:1111111111111111"));
    result = sent(await run(cb(USER_ID, "news:open:unread:1111111111111111")));
    assert.ok(JSON.stringify(kbOf(result.at(-1))).includes("news:open:unread:2222222222222222"));
    result = sent(await run(cb(USER_ID, "news:list:unread:0")));
    assert.match(textOf(result.at(-1)), /همهٔ خبرها رو خوندی/);
  } finally { delete globalThis.__newsFeed; delete globalThis.__newsRead; delete globalThis.__unreadSession; }
});

/** ساندکلاد جعلی با یک نتیجه؛ null یعنی این URL به ساندکلاد ربطی ندارد. */
function soundCloudResponse(url, { artist, title, durationSec, mediaUrl, mimeType = "audio/mpeg" }) {
  if (url === "https://m.soundcloud.com") return new Response('{"clientId":"scBotTestClient1234567890"}');
  if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
    return Response.json({ collection: [{
      id: 1, title: `${artist} - ${title}`, duration: durationSec * 1000, full_duration: durationSec * 1000,
      policy: "ALLOW", streamable: true, user: { username: artist },
      media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/one", format: { protocol: "progressive", mime_type: mimeType } }] },
    }] });
  }
  if (url.startsWith("https://api-v2.soundcloud.com/media/one")) return Response.json({ url: mediaUrl });
  return null;
}

await test("موتور موزیک: دو پیام متوالی (کاور با کپشن بولد، سپس صوت بدون کپشن با تگ و تامبنیل)", async () => {
  let audioLookups = 0;
  setYoutubeSearchForTests(async (query) => {
    if (query.includes("Bia To Migam") || query.includes("bayat")) {
      return [
        {
          id: "bayat9",
          title: "Younes Bayat - Bia To Migam (Official Audio)",
          url: "https://www.youtube.com/watch?v=bayat9",
          duration: 231_000,
          live: false,
          shorts: false,
          views: 900_000,
          channel: { name: "Younes Bayat", verified: true },
        },
      ];
    }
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
  const vivaOnSoundCloud = async (url) => {
    if (url.startsWith("https://api-v2.soundcloud.com/media/one")) audioLookups++;
    return soundCloudResponse(url, {
      artist: "Coldplay", title: "Viva La Vida", durationSec: 242, mediaUrl: "https://cf-media.sndcdn.example/viva.mp3",
    }) ?? new Response("not found", { status: 404 });
  };
  setProviderFetchForTests(vivaOnSoundCloud);
  setShazamFactoryForTests(() => ({
    recognise: async () => ({
      matches: [{ id: "1", offset: 0, timeskew: 0, frequencyskew: 0 }],
      track: {
        title: "Viva La Vida",
        subtitle: "Coldplay",
        images: { coverarthq: "https://i.ytimg.com/vi/abc123music/hqdefault.jpg" },
      },
    }),
  }));

  const musicUser = USER_ID + 55;
  const enterBatch = await run(msg(musicUser, "🎧 دانلودر  Spotify & SoundCloud"));
  assert.match(textOf(sent(enterBatch)[0]), /موزیک رو پیدا کنم/);

  // ── ۰) «فقط ۳۲۰ واقعی» با انتخاب خود کاربر: بدون مستر هیچ فایلی نمی‌رود و هیچ منبع lossy پرسیده نمی‌شود ──
  await run(cb(musicUser, "music:quality:strict"));
  const strictBatch = await run(msg(musicUser, "Coldplay Viva La Vida"));
  assert.equal(strictBatch.some((c) => c.method === "sendAudio" || c.method === "sendPhoto"), false);
  assert.equal(audioLookups, 0, "حالت ۳۲۰ نباید سراغ ساندکلاد برود");
  const refusal = strictBatch.find((c) => c.method === "editMessageText" && textOf(c).includes("۳۲۰ موجود نیست"));
  assert.ok(refusal, "پیام «۳۲۰ موجود نیست» ارسال نشد: " + q(strictBatch).join(" | "));
  assert.match(JSON.stringify(kbOf(refusal)), /music:quality:best/);
  const switched = await run(cb(musicUser, "music:quality:best"));
  assert.ok(switched.some((c) => textOf(c)?.includes("بهترین نسخهٔ موجود")));

  // ── ۱) جستجوی متنی: پیام اول کاور با کپشن بولد، پیام دوم صوت بدون کپشن ──
  const searchBatch = await run(msg(musicUser, "Coldplay Viva La Vida"));
  assert.ok(
    searchBatch.some((c) => c.method === "sendMessage" && textOf(c).includes("دارم می‌گردم")),
    "پیام وضعیت جستجو ارسال نشد: " + q(searchBatch).join(" | ")
  );

  const photoIdx = searchBatch.findIndex((c) => c.method === "sendPhoto");
  const audioIdx = searchBatch.findIndex((c) => c.method === "sendAudio");
  assert.ok(photoIdx >= 0, "پیام کاور ارسال نشد: " + q(searchBatch).join(" | "));
  assert.ok(audioIdx > photoIdx, "صوت باید بلافاصله بعد از کاور ارسال شود");
  assert.equal(
    searchBatch
      .slice(photoIdx + 1, audioIdx)
      .filter((c) => c.method === "sendMessage" || c.method === "sendPhoto").length,
    0,
    "بین کاور و صوت نباید پیام دیگری باشد"
  );

  const photo = searchBatch[photoIdx];
  assert.equal(
    fieldOf(photo, "caption"),
    "<b>Artist : Coldplay\nTrack : Viva La Vida\n\nRelease date: Unknown</b>"
  );
  assert.equal(fieldOf(photo, "parse_mode"), "HTML");
  assert.ok(isUploadCall(photo), "کاور با کیفیت اصلی (بافر سرور) آپلود می‌شود");

  const audio = searchBatch[audioIdx];
  assert.ok(isUploadCall(audio), "بار اول باید با استریم/بافر InputFile آپلود شود، نه URL خام");
  assert.ok(!String(audio.raw).includes("cf-media.sndcdn.example"), "URL خام مبداء به تلگرام داده نمی‌شود");
  assert.equal(fieldOf(audio, "caption"), undefined, "فایل صوتی نباید کپشن داشته باشد");
  assert.equal(fieldOf(audio, "parse_mode"), undefined);
  assert.equal(fieldOf(audio, "title"), "Viva La Vida");
  assert.equal(fieldOf(audio, "performer"), "Coldplay");
  assert.ok(String(audio.raw).includes("filename=Coldplay - Viva La Vida.mp3"), "نام فایل از artist - title ساخته می‌شود");
  assert.ok(String(audio.raw).includes('name="thumbnail"'), "تامبنیل باید روی فایل صوتی ست شود");
  assert.ok(String(audio.raw).includes("cover.jpg"), "تصویر کاور به‌عنوان تامبنیل آپلود می‌شود");

  // ID3v2.3 replaces untrusted source metadata and embeds requested artwork.
  const rawAudio = String(audio.raw);
  assert.ok(rawAudio.includes("ID3"), "MP3 should have an ID3v2 header");
  assert.ok(rawAudio.includes("TIT2") && rawAudio.includes("TPE1") && rawAudio.includes("TALB") && rawAudio.includes("TPE2") && rawAudio.includes("TRCK") && rawAudio.includes("APIC"));
  assert.ok(rawAudio.includes("Viva La Vida"), "album should default to the track title");
  assert.ok(!rawAudio.includes("Download from MUSIC-FA") && !rawAudio.includes("MUSIC-FA"), "promotional identity values should be replaced");

  // ── ۲) ویسِ همان آهنگ: کش file_id با همان دو مرحله (بدون دانلود دوبارهٔ کاور) ──
  const voiceBatch = await run(
    msg(musicUser, undefined, {
      voice: { file_id: "voice_music_1", file_unique_id: "vu1", duration: 8, file_size: 2048, mime_type: "audio/ogg" },
    })
  );
  const cachedPhoto = voiceBatch.find((c) => c.method === "sendPhoto");
  const cachedAudio = voiceBatch.find((c) => c.method === "sendAudio");
  assert.ok(cachedPhoto && cachedAudio, "مسیر کش‌شده هم باید دو پیام بفرستد: " + q(voiceBatch).join(" | "));
  assert.equal(isUploadCall(cachedPhoto), false, "کاور کش‌شده با file_id خودش ارسال می‌شود");
  assert.ok(String(cachedPhoto.body.photo).startsWith("tg_cover_photo_"));
  assert.equal(
    fieldOf(cachedPhoto, "caption"),
    "<b>Artist : Coldplay\nTrack : Viva La Vida\n\nRelease date: Unknown</b>"
  );
  assert.ok(String(fieldOf(cachedAudio, "audio")).startsWith("tg_audio_stream_"), "صوت آپلودشدهٔ قبلی از کش file_id سرویس می‌شود");
  assert.equal(fieldOf(cachedAudio, "caption"), undefined);
  assert.equal(fieldOf(cachedAudio, "title"), "Viva La Vida");
  assert.equal(fieldOf(cachedAudio, "performer"), "Coldplay");
  assert.equal(audioLookups, 1, "برای آهنگ کش‌شده نباید دوباره منبع صوتی گرفته شود");
  assert.ok(
    !voiceBatch.slice(voiceBatch.indexOf(cachedAudio)).some((c) => c.method === "editMessageText"),
    "پیام جستجو نباید به خطا تبدیل شود"
  );

  // ── ۳) ویدیوی بالای ۲۰ مگابایت رد می‌شود ──
  const bigVideoBatch = await run(
    msg(musicUser, undefined, {
      video: { file_id: "big_vid", file_unique_id: "bv1", duration: 60, width: 1280, height: 720, file_size: 25 * 1024 * 1024 },
    })
  );
  assert.match(textOf(sent(bigVideoBatch)[0]), /۲۰ مگابایت/);

  // ── ۴) file_id منقضی: حذف پیام کاور تکراری + ارسال تازه ──
  const storedViva = mem.musicCache.get("track:yt:abc123music");
  assert.ok(storedViva && storedViva.telegram_file_id);
  globalThis.__failAudioOnce = storedViva.telegram_file_id;
  const recoveredBatch = await run(msg(musicUser, "Coldplay Viva La Vida"));
  assert.ok(
    recoveredBatch.some((c) => c.method === "deleteMessage"),
    "پیام کاورِ مسیر کشیِ ناموفق باید پاک شود: " + q(recoveredBatch).join(" | ")
  );
  const recoveredAudios = recoveredBatch.filter((c) => c.method === "sendAudio");
  const freshAudio = recoveredAudios[recoveredAudios.length - 1];
  assert.ok(isUploadCall(freshAudio), "پس از انقضای file_id، فایل تازه آپلود می‌شود");
  assert.equal(fieldOf(freshAudio, "caption"), undefined);
  assert.ok(recoveredBatch.some((c) => c.method === "sendPhoto"));
  globalThis.__failAudioOnce = null;

  // ── ۵) تاریخ انتشار از iTunes Search در همان کپشن بولد ──
  setProviderFetchForTests(async (url) => {
    if (url.startsWith("https://itunes.apple.com/search")) {
      return new Response(
        JSON.stringify({
          resultCount: 1,
          results: [
            {
              artistName: "Younes Bayat",
              trackName: "Bia To Migam",
              releaseDate: "2019-04-11T00:00:00Z",
              artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/100x100bb.jpg",
              trackTimeMillis: 231_000,
            },
          ],
        }),
        { status: 200 }
      );
    }
    return soundCloudResponse(url, {
      artist: "Younes Bayat", title: "Bia To Migam", durationSec: 231, mediaUrl: "https://cf-media.sndcdn.example/viva.mp3",
    }) ?? new Response("not found", { status: 404 });
  });
  const bayatBatch = await run(msg(musicUser, "Younes Bayat Bia To Migam"));
  const bayatPhoto = bayatBatch.find((c) => c.method === "sendPhoto");
  assert.ok(bayatPhoto, "کاور iTunes باید ارسال شود: " + q(bayatBatch).join(" | "));
  assert.equal(
    fieldOf(bayatPhoto, "caption"),
    "<b>Artist : Younes Bayat\nTrack : Bia To Migam\n\nRelease date: 2019-04-11</b>"
  );
  assert.ok(isUploadCall(bayatPhoto), "نسخهٔ 600x600 باکیفیت برای پیام تصویر");
  const bayatAudio = bayatBatch.find((c) => c.method === "sendAudio");
  assert.equal(fieldOf(bayatAudio, "caption"), undefined);
  assert.ok(String(bayatAudio.raw).includes("cover.jpg"), "تصویر کاور iTunes روی تامبنیل صوت می‌نشیند");
  // کش، تاریخ انتشار را هم نگه می‌دارد تا در مراجعات بعدی همان کپشن ساخته شود
  const storedBayat = mem.musicCache.get("track:yt:bayat9");
  assert.ok(storedBayat, "آهنگ باید در کش ذخیره می‌شد");
  assert.ok(mem.cache.size > 0, "متادیتای جانبی (تاریخ/کاور) در جدول cache ذخیره می‌شود");
  setProviderFetchForTests(null);

  // ── ۶) آهنگ فارسی بدون کاور: پیام اول متنی با همان فرمت بولد ──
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
  assert.equal(persianBatch.some((c) => c.method === "sendPhoto"), false, "بدون کاور نباید پیام تصویری رفت");
  const faText = sent(persianBatch).find((c) => textOf(c).includes("Artist :"));
  assert.ok(faText, "پیام متنی جایگزین کاور ارسال نشد: " + q(persianBatch).join(" | "));
  assert.equal(textOf(faText), "<b>Artist : شادمهر عقیلی\nTrack : تقدیر\n\nRelease date: Unknown</b>");
  const faAudio = persianBatch.find((c) => c.method === "sendAudio");
  assert.ok(faAudio);
  assert.equal(fieldOf(faAudio, "caption"), undefined);
  assert.equal(fieldOf(faAudio, "title"), "تقدیر");
  assert.equal(fieldOf(faAudio, "performer"), "شادمهر عقیلی");
  assert.ok(String(faAudio.raw).includes("TIT2"));
  assert.ok(!String(faAudio.raw).includes("AAAAAAAA"), "هدر تبلیغاتی MP3 سایت مبدأ حذف می‌شود");
  const faTextIdx = persianBatch.indexOf(faText);
  assert.ok(faTextIdx >= 0 && persianBatch.indexOf(faAudio) > faTextIdx, "ترتیب دو پیام حفظ شود");
  setPersianFetchForTests(null);

  // ── ۷) غیرفعال‌کردن قابلیت music و خروج به منوی اصلی ──
  globalThis.__settings.set("admin:feature:music", false);
  const blockedBatch = await run(msg(musicUser, "Another Song"));
  assert.match(textOf(sent(blockedBatch)[0]), /غیرفعال/);
  globalThis.__settings.set("admin:feature:music", true);

  await run(msg(musicUser, "🏠 منوی اصلی"));
  const afterExit = await run(msg(musicUser, "سلام چطوری؟"));
  assert.match(textOf(sent(afterExit)[0]), /دکمه‌های پایین صفحه/);

  setYoutubeSearchForTests(null);
  setCobaltFetchForTests(null);
  setShazamFactoryForTests(null);
  assert.equal(audioLookups, 2, "فقط بار اول و پس از انقضای file_id");
});

await test("تحویل تلگرام: حذف صوتی که اختلاف مدت آن از حد هویت قفل‌شده بیشتر است", async () => {
  const mismatchUser = USER_ID + 77;
  setYoutubeSearchForTests(async () => [{
    id: "duration_mismatch_video",
    title: "Example Artist - Safe Song (Official Audio)",
    url: "https://www.youtube.com/watch?v=duration_mismatch_video",
    duration: 210_000,
    live: false,
    shorts: false,
    views: 200_000,
    channel: { name: "Example Artist", verified: true },
    music: [{ title: "Safe Song", artist: "Example Artist" }],
  }]);
  setProviderFetchForTests(async (url) => soundCloudResponse(url, {
    artist: "Example Artist", title: "Safe Song", durationSec: 210, mediaUrl: "https://cf-media.sndcdn.example/duration-mismatch.mp3",
  }) ?? new Response("not found", { status: 404 }));
  await run(msg(mismatchUser, "🎧 دانلودر  Spotify & SoundCloud"));

  globalThis.__overrideTelegramAudioDurationOnce = 250;
  const batch = await run(msg(mismatchUser, "Example Artist Safe Song"));
  const audioIndex = batch.findIndex((call) => call.method === "sendAudio");
  assert.ok(audioIndex >= 0, "primary audio candidate should reach Telegram for duration inspection");
  assert.ok(
    batch.some((call, index) => index > audioIndex && call.method === "deleteMessage"),
    "mismatched audio must be deleted rather than delivered"
  );
  assert.equal(
    mem.musicCache.has("track:yt:duration_mismatch_video"),
    false,
    "a duration-mismatched Telegram upload must never populate the file_id cache"
  );
  assert.equal(globalThis.__overrideTelegramAudioDurationOnce, null);

  setYoutubeSearchForTests(null);
  setCobaltFetchForTests(null);
  setProviderFetchForTests(null);
});

await test("موتور موزیک: منبع خراب، استریم webm و کش لینک Spotify (بدون URL خام)", async () => {
  const musicUser = USER_ID + 55;
  // پاک‌سازی دفاعی mockها (تست قبلی ممکن است زودتر شکست خورده باشد)
  setCobaltFetchForTests(null);
  setShazamFactoryForTests(null);
  setPersianFetchForTests(null);
  setProviderFetchForTests(null);
  await run(msg(musicUser, "🎧 دانلودر  Spotify & SoundCloud"));

  // ۱) منبع SoundCloud (HLS): اسمبل سگمنت‌ها سمت سرور + تاریخ انتشار در کپشن
  setYoutubeSearchForTests(async () => [
    {
      id: "erfan_yt",
      title: "Erfan Tahmasbi - Delgir (Official)",
      url: "https://www.youtube.com/watch?v=erfan_yt",
      duration: 210_000,
      live: false,
      shorts: false,
      views: 900_000,
      channel: { name: "Erfan Tahmasbi", verified: true },
    },
  ]);
  setPersianFetchForTests(async () => new Response("not found", { status: 404 }));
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
              release_date: "2023-02-09T00:00:00Z",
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
  const failoverBatch = await run(msg(musicUser, "Erfan Tahmasbi Delgir"));
  const failoverAudios = failoverBatch.filter((c) => c.method === "sendAudio");
  assert.equal(failoverAudios.length, 1, "فقط فایل سالم باید ارسال شود: " + q(failoverBatch).join(" | "));
  assert.ok(isUploadCall(failoverAudios[0]), "HLS اسمبل‌شده با بافر سرور آپلود می‌شود");
  assert.ok(String(failoverAudios[0].raw).includes("audio-part2"), "سگمنت‌های HLS باید به هم چسبیده باشند");
  assert.equal(
    failoverAudios[0] && failoverBatch.filter((c) => c.method === "sendPhoto").length,
    0,
    "بدون کاور نباید پیام تصویری برود"
  );
  const failoverText = sent(failoverBatch).find((c) => textOf(c).includes("Artist :"));
  assert.ok(failoverText, "متن بولد جایگزین کاور ارسال نشد: " + q(failoverBatch).join(" | "));
  assert.equal(textOf(failoverText), "<b>Artist : Erfan Tahmasbi\nTrack : Delgir\n\nRelease date: 2023-02-09</b>");
  assert.equal(fieldOf(failoverAudios[0], "caption"), undefined);
  assert.equal(fieldOf(failoverAudios[0], "performer"), "Erfan Tahmasbi");
  assert.ok(String(failoverAudios[0].raw).includes("ID3"), "تگ ID3v2 استاندارد نوشته می‌شود");
  assert.ok(!failoverBatch.some((c) => textOf(c).includes("لینک مستقیم MP3 از منبع دریافت نشد")));
  setProviderFetchForTests(null);
  setPersianFetchForTests(null);

  // ۲) لینک Spotify → دانلود استریم M4A سمت سرور و سپس سرویس کش‌شدهٔ همان لینک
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
        JSON.stringify({
          title: "Never Gonna Give You Up",
          thumbnail_url: "https://cdn.example/album-cover.jpg",
        }),
        { status: 200 }
      );
    }
    if (url === "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT") {
      return new Response(
        `<html><head><meta property="music:release_date" content="1987-07-27" /></head><title>Never Gonna Give You Up - song and lyrics by Rick Astley | Spotify</title></html>`,
        { status: 200 }
      );
    }
    if (url.startsWith("https://lrclib.net/api/get")) {
      return new Response(
        JSON.stringify({
          trackName: "Never Gonna Give You Up",
          artistName: "Rick Astley",
          duration: 213,
          plainLyrics: "We're no strangers to love\nYou know the rules and so do I",
        }),
        { status: 200 }
      );
    }
    if (url === "https://open.spotify.com/get_access_token") {
      return new Response(JSON.stringify({ accessToken: "spotify-test-token" }), { status: 200 });
    }
    if (url === "https://api.spotify.com/v1/tracks/4cOdK2wGLETKBW3PvgPWqT") {
      return new Response(
        JSON.stringify({ artists: [{ id: "artistRickAstley123456", name: "Rick Astley" }] }),
        { status: 200 }
      );
    }
    if (url === "https://api.spotify.com/v1/artists/artistRickAstley123456") {
      return new Response(
        JSON.stringify({
          name: "Rick Astley",
          followers: { total: 1234567 },
          genres: ["pop", "synth-pop"],
          popularity: 84,
          images: [{ url: "https://i.scdn.co/image/artist-test" }],
          external_urls: { spotify: "https://open.spotify.com/artist/artistRickAstley123456" },
        }),
        { status: 200 }
      );
    }
    const soundCloud = soundCloudResponse(url, {
      artist: "Rick Astley", title: "Never Gonna Give You Up", durationSec: 213,
      mediaUrl: "https://cf-media.sndcdn.example/rick.m4a", mimeType: "audio/mp4",
    });
    if (soundCloud) return soundCloud;
    return new Response("not found", { status: 404 });
  });
  const spotifyTrackId = "4cOdK2wGLETKBW3PvgPWqT";
  // کاربر ادمین مجزا برای مسیر ادمین‌محور (اطلاعات خواننده)
  const musicAdmin = USER_ID + 56;
  globalThis.__memory.admins.set(musicAdmin, { userId: musicAdmin, title: "ادمین تست", permissions: [], createdAt: new Date() });

  const spotifyBatch = await run(msg(musicUser, `https://open.spotify.com/track/${spotifyTrackId}?si=tracking999`));
  const spotifyPreview = spotifyBatch.find((c) => c.method === "sendPhoto");
  assert.ok(spotifyPreview, "لینک Spotify باید ابتدا کارت کاوردار بفرستد: " + q(spotifyBatch).join(" | "));
  assert.equal(spotifyBatch.some((c) => c.method === "sendAudio"), false, "دانلود تا زدن دکمه شروع نمی‌شود");
  assert.ok(
    String(fieldOf(spotifyPreview, "caption")).includes("Release date: 1987-07-27"),
    "تاریخ انتشار Spotify باید روی کارت کاور باشد"
  );
  const previewMarkup = JSON.parse(fieldOf(spotifyPreview, "reply_markup"));
  assert.deepEqual(
    previewMarkup.inline_keyboard.map((row) => row.map((button) => button.text)),
    [["دانلود", "متن"], ["موزیک ویدیو"]],
    "کاربر عادی باید دکمهٔ موزیک ویدیو را ببیند ولی دکمهٔ اطلاعات خواننده را نه"
  );
  assert.equal(previewMarkup.inline_keyboard[0][0].callback_data, `music:spotify:download:${spotifyTrackId}`);
  assert.equal(previewMarkup.inline_keyboard[0][1].callback_data, `music:spotify:lyrics:${spotifyTrackId}`);
  assert.equal(previewMarkup.inline_keyboard[1][0].callback_data, `music:spotify:musicvideo:${spotifyTrackId}`);

  // پیش‌نمایش ادمین هر چهار دکمه را دارد
  await run(msg(musicAdmin, "🎧 دانلودر  Spotify & SoundCloud"));
  const adminSpotifyBatch = await run(msg(musicAdmin, `https://open.spotify.com/track/${spotifyTrackId}?si=tracking999`));
  const adminSpotifyPreview = adminSpotifyBatch.find((c) => c.method === "sendPhoto");
  assert.ok(adminSpotifyPreview, "لینک Spotify برای ادمین هم باید کارت کاوردار بفرستد: " + q(adminSpotifyBatch).join(" | "));
  const adminPreviewMarkup = JSON.parse(fieldOf(adminSpotifyPreview, "reply_markup"));
  assert.deepEqual(
    adminPreviewMarkup.inline_keyboard.map((row) => row.map((button) => button.text)),
    [
      ["دانلود", "متن"],
      ["موزیک ویدیو"],
      ["اطلاعات خواننده"],
    ],
    "ادمین باید چیدمان سه‌ردیفی دکمه‌ها را ببیند"
  );
  assert.equal(adminPreviewMarkup.inline_keyboard[1][0].callback_data, `music:spotify:musicvideo:${spotifyTrackId}`);
  assert.equal(adminPreviewMarkup.inline_keyboard[2][0].callback_data, `music:spotify:artist:${spotifyTrackId}`);

  const spotifyButtonUpdate = (action, userId = musicUser) => {
    const update = cb(userId, `music:spotify:${action}:${spotifyTrackId}`);
    delete update.callback_query.message.text;
    update.callback_query.message.caption = "<b>Artist : Rick Astley\nTrack : Never Gonna Give You Up</b>";
    update.callback_query.message.photo = [
      { file_id: "tg_spotify_preview_cover", file_unique_id: "spotify-cover", width: 600, height: 600 },
    ];
    return update;
  };

  // دکمهٔ قدیمی/جعلی برای کاربر عادی نباید اجرا شود
  const deniedArtistBatch = await run(spotifyButtonUpdate("artist"));
  assert.equal(
    deniedArtistBatch.some((c) => textOf(c).includes("Followers")),
    false,
    "کاربر عادی نباید اطلاعات خواننده بگیرد: " + q(deniedArtistBatch).join(" | ")
  );
  const deniedArtistAnswer = deniedArtistBatch.find((c) => c.method === "answerCallbackQuery");
  assert.ok(deniedArtistAnswer && String(deniedArtistAnswer.body?.text || "").includes("مدیران"), "به کاربر عادی باید پیام ادمین‌محور نشان داده شود");

  const lyricsBatch = await run(spotifyButtonUpdate("lyrics"));
  assert.ok(
    sent(lyricsBatch).some((call) => textOf(call).includes("We're no strangers to love")),
    "دکمهٔ متن باید متن آهنگ را در چت نشان بدهد"
  );

  const artistBatch = await run(spotifyButtonUpdate("artist", musicAdmin));
  const artistInfoMessage = artistBatch.find((call) => call.method === "sendPhoto");
  assert.ok(artistInfoMessage, "عکس پروفایل خواننده باید همراه اطلاعات ارسال شود");
  assert.equal(fieldOf(artistInfoMessage, "photo"), "https://i.scdn.co/image/artist-test");
  assert.ok(textOf(artistInfoMessage).includes("Rick Astley"));
  assert.ok(textOf(artistInfoMessage).includes("Followers: 1.23M"));
  assert.ok(textOf(artistInfoMessage).includes("❞"));
  assert.ok(textOf(artistInfoMessage).includes("pop"));
  assert.ok(textOf(artistInfoMessage).includes("84/100"));
  assert.equal(
    kbOf(artistInfoMessage).inline_keyboard[0][0].url,
    "https://open.spotify.com/artist/artistRickAstley123456"
  );

  let musicVideoSearchQuery = "";
  setYoutubeSearchForTests(async (query) => {
    musicVideoSearchQuery = query;
    return [{
      id: "dQw4w9WgXcQ",
      title: "Rick Astley - Never Gonna Give You Up (Official Music Video)",
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      duration: 213000,
      live: false,
      shorts: false,
      views: 1000000,
      channel: { name: "RickAstleyVEVO", verified: true },
      music: [{ title: "Never Gonna Give You Up", artist: "Rick Astley" }],
    }];
  });
  let directMusicVideoLookups = 0;
  let cobaltMusicVideoCalls = 0;
  let musicVideoPlayerDuration = 213;
  let musicVideoMediaDuration = 213;
  const mp4Box = (type, payload = Buffer.alloc(0)) => {
    const output = Buffer.alloc(8 + payload.length);
    output.writeUInt32BE(output.length, 0);
    output.write(type, 4, 4, "ascii");
    payload.copy(output, 8);
    return output;
  };
  const directMp4 = Buffer.concat([
    mp4Box("ftyp", Buffer.from([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32])),
    mp4Box("moov"),
    mp4Box("mdat", Buffer.from([0, 0, 0, 1, 9, 16])),
  ]);
  const directFormat = {
    itag: 18, mimeType: "video/mp4; codecs=\"avc1, mp4a\"", container: "mp4", codecs: "avc1, mp4a",
    videoCodec: "avc1", audioCodec: "mp4a.40.2", audioBitrate: 96, isDrc: false,
    hasAudio: true, hasVideo: true, isLive: false, isHLS: false, isDrm: false, isOtf: false,
    client: "visionos", height: 360, width: 640, bitrate: 500000, contentLength: directMp4.length,
    url: "https://cdn.example/music-video.mp4",
  };
  setYoutubeDirectVideoForTests({
    client: {
      async getInfo(videoId) {
        directMusicVideoLookups++;
        assert.equal(videoId, "dQw4w9WgXcQ");
        return {
          videoDetails: {
            id: videoId,
            lengthSeconds: musicVideoPlayerDuration,
            title: "Rick Astley - Never Gonna Give You Up (Official Music Video)",
            author: { name: "Rick Astley", verified: true },
            isLive: false,
          },
          formats: [directFormat], relatedVideos: [], captionTracks: [], client: "visionos",
          playerResponse: {}, expiresAt: Date.now() + 60000, playableAt: 0,
        };
      },
      download() { return Readable.from([directMp4]); },
    },
  });
  setMusicVideoMediaProbeForTests(async () => ({
    durationSec: musicVideoMediaDuration,
    durationIsEstimate: false,
    packetStreamVerified: true,
    videoDurationSec: musicVideoMediaDuration,
    audioDurationSec: musicVideoMediaDuration,
    videoCodec: "h264",
    hasAudio: true,
    audioCodec: "aac",
    probeSource: "ffprobe",
  }));
  setCobaltFetchForTests(async () => {
    cobaltMusicVideoCalls++;
    throw new Error("Cobalt must not be used for Spotify Music Video");
  });
  // موزیک ویدیو برای کاربر عادی هم فعال است (بدون نیاز به ادمین بودن)
  const musicVideoBatch = await run(spotifyButtonUpdate("musicvideo"));
  const musicVideoFile = musicVideoBatch.find(call => call.method === "sendVideo");
  assert.ok(musicVideoFile, "دکمهٔ موزیک ویدیو برای کاربر عادی باید خود فایل ویدیو را بفرستد: " + q(musicVideoBatch).join(" | "));
  assert.match(musicVideoSearchQuery, /official music video/i);
  assert.ok(hasField(musicVideoFile, "video"), "آپلود فایل باید با متد sendVideo انجام شود");
  assert.ok(String(musicVideoFile.raw).includes("music-video-dQw4w9WgXcQ.mp4"));
  assert.ok(String(musicVideoFile.raw).includes("ftyp"), "بایت‌های واقعی MP4 باید آپلود شوند");
  assert.equal(fieldOf(musicVideoFile, "caption"), "🎬 Never Gonna Give You Up — Rick Astley");
  assert.equal(directMusicVideoLookups, 1);
  assert.equal(cobaltMusicVideoCalls, 0, "مسیر موزیک‌ویدیو نباید Cobalt را صدا بزند");
  const cachedMusicVideoBatch = await run(spotifyButtonUpdate("musicvideo", musicAdmin));
  const cachedMusicVideo = cachedMusicVideoBatch.find(call => call.method === "sendVideo");
  assert.equal(cachedMusicVideo?.body.video, "tg_music_video_file", "ارسال بعدی باید از file_id کش‌شده استفاده کند");
  assert.equal(directMusicVideoLookups, 1, "cache hit نباید دوباره YouTube را صدا بزند");

  const videoCacheKey = `music:video:spotify:${spotifyTrackId}`;
  assert.equal(mem.cache.delete(videoCacheKey), true);
  musicVideoPlayerDuration = 120;
  musicVideoMediaDuration = 120;
  const mismatchedPlayerBatch = await run(spotifyButtonUpdate("musicvideo", musicAdmin));
  assert.equal(mismatchedPlayerBatch.some((call) => call.method === "sendVideo"), false,
    "حتی بدون مدت Spotify، مدت Player باید با کاندیدای ۲۱۳ ثانیه‌ای جستجو برابر باشد");
  assert.equal(directMusicVideoLookups, 2);
  assert.equal(mem.cache.has(videoCacheKey), false);

  musicVideoPlayerDuration = 213;
  musicVideoMediaDuration = 120;
  const shortenedMediaBatch = await run(spotifyButtonUpdate("musicvideo", musicAdmin));
  assert.equal(shortenedMediaBatch.some((call) => call.method === "sendVideo"), false,
    "فایل ۱۲۰ ثانیه‌ای دانلودشده به‌جای ویدیوی ۲۱۳ ثانیه‌ای نباید به کاربر فرستاده شود");
  assert.equal(directMusicVideoLookups, 3);
  assert.equal(mem.cache.has(videoCacheKey), false, "فایل ناقص نباید cache شود");
  assert.equal(cobaltMusicVideoCalls, 0);
  setMusicVideoMediaProbeForTests(null);
  setYoutubeDirectVideoForTests(null);
  setCobaltFetchForTests(null);
  setYoutubeSearchForTests(null);

  // دکمهٔ دانلود همان کارت را نگه می‌دارد و فقط صوت را پاسخ می‌دهد.
  const spotifyDownloadBatch = await run(spotifyButtonUpdate("download"));
  const spotifyAudio = spotifyDownloadBatch.find((c) => c.method === "sendAudio");
  assert.ok(spotifyAudio, "با زدن دانلود باید فایل ارسال شود: " + q(spotifyDownloadBatch).join(" | "));
  assert.ok(String(spotifyAudio.raw).includes(".m4a"), "نام فایل باید پسوند .m4a داشته باشد");
  assert.ok(String(spotifyAudio.raw).includes("ftyp"), "بافر m4a سمت سرور خوانده و دوباره آپلود می‌شود");
  // Inspect the exact multipart bytes sent to Telegram, not merely a header signature.
  const multipart = spotifyAudio.raw;
  const boundary = multipart.slice(0, multipart.indexOf("\r\n"));
  const attachment = /name="audio"\r\n\r\nattach:\/\/([^\r\n]+)/.exec(multipart)?.[1];
  assert.ok(attachment);
  const part = multipart.indexOf(`name="${attachment}"`);
  assert.ok(part >= 0);
  const start = multipart.indexOf("\r\n\r\n", part) + 4;
  const end = multipart.indexOf(`\r\n${boundary}`, start);
  assert.ok(start >= 4 && end > start);
  const sentPath = join(fixtureDir, "telegram-upload.m4a");
  await writeFile(sentPath, Buffer.from(multipart.slice(start, end), "latin1"));
  const probe = join(root, "node_modules/ffprobe-static/bin/linux/x64/ffprobe");
  const sentInfo = JSON.parse(execFileSync(probe, ["-v", "error", "-show_format", "-show_streams", "-of", "json", sentPath], { encoding: "utf8" }));
  assert.equal(sentInfo.format.tags.album, "Never Gonna Give You Up");
  assert.equal(sentInfo.format.tags.album_artist, "Rick Astley");
  assert.equal(sentInfo.format.tags.track, "1");
  assert.equal(sentInfo.format.tags.date, "1987");
  assert.equal(sentInfo.format.tags.title, "Never Gonna Give You Up");
  assert.equal(sentInfo.format.tags.artist, "Rick Astley");
  assert.ok(sentInfo.streams.some(stream => stream.disposition?.attached_pic === 1));
  const extractedArtwork = execFileSync(fixtureFfmpeg, ["-v", "error", "-i", sentPath, "-map", "0:v:0", "-c", "copy", "-f", "image2pipe", "pipe:1"]);
  // Validate actual embedded JPEG bytes; Telegram's separately scaled thumbnail may differ.
  assert.ok(extractedArtwork.length > 4);
  assert.deepEqual(extractedArtwork.subarray(0, 2), Buffer.from([0xff, 0xd8]));
  assert.deepEqual(extractedArtwork.subarray(-2), Buffer.from([0xff, 0xd9]));
  execFileSync(fixtureFfmpeg, ["-v", "error", "-xerror", "-i", sentPath, "-map", "0:a:0", "-f", "null", "-"]);
  assert.equal(fieldOf(spotifyAudio, "caption"), undefined);
  assert.equal(spotifyDownloadBatch.some((c) => c.method === "sendPhoto"), false, "کاور preview دوباره ارسال نمی‌شود");
  assert.equal(
    mem.musicCache.has(`track:spotify:${spotifyTrackId}`),
    true,
    "فایل دانلودشده باید با شناسهٔ Spotify در کش ثبت شود"
  );

  // زدن دوبارهٔ دانلود از همان کارت باید file_id کش‌شده را بدهد، بدون درخواست provider.
  let networkCallsOnRepeat = 0;
  setProviderFetchForTests(async () => {
    networkCallsOnRepeat++;
    return new Response("should not be called", { status: 500 });
  });
  const spotifyCachedBatch = await run(spotifyButtonUpdate("download"));
  const cachedAudio2 = spotifyCachedBatch.find((c) => c.method === "sendAudio");
  assert.ok(cachedAudio2 && String(fieldOf(cachedAudio2, "audio")).startsWith("tg_audio_stream_"));
  assert.equal(spotifyCachedBatch.some((c) => c.method === "sendPhoto"), false);
  assert.equal(networkCallsOnRepeat, 0, "دانلود دوباره باید از کش Spotify انجام شود");
  setProviderFetchForTests(null);

  // ۳) استریم webm → تبدیل به .m4a + قرارگیری کاور روی تامبنیل
  setYoutubeSearchForTests(async () => [
    {
      id: "voyager_yt",
      title: "Daft Punk - Voyager",
      url: "https://www.youtube.com/watch?v=voyager_yt",
      duration: 227_000,
      live: false,
      shorts: false,
      views: 500_000,
      channel: { name: "Daft Punk", verified: true },
      thumbnail: { url: "https://cdn.example/album-cover.jpg" },
    },
  ]);
  setProviderFetchForTests(async (url) => soundCloudResponse(url, {
    artist: "Daft Punk", title: "Voyager", durationSec: 227, mediaUrl: "https://cf-media.sndcdn.example/opus-track.webm",
  }) ?? new Response("not found", { status: 404 }));
  const webmBatch = await run(msg(musicUser, "Daft Punk Voyager"));
  const webmAudio = webmBatch.find((c) => c.method === "sendAudio");
  assert.ok(webmAudio, "استریم webm باید پس از تبدیل ارسال شود: " + q(webmBatch).join(" | "));
  assert.ok(String(webmAudio.raw).includes(".m4a"), "webm باید به .m4a تبدیل شود");
  assert.ok(String(webmAudio.raw).includes("ftyp"), "real FFmpeg output must be an MP4 container");
  assert.ok(String(webmAudio.raw).includes('name="thumbnail"'), "کاور باید روی تامبنیل صوت بنشیند");
  assert.equal(fieldOf(webmAudio, "caption"), undefined, "فایل صوتی هیچ کپشنی ندارد");
  const webmPhoto = webmBatch.find((c) => c.method === "sendPhoto");
  assert.ok(webmPhoto, "کاور آلبوم یوتیوب باید در پیام اول برود");
  assert.ok(webmBatch.indexOf(webmPhoto) < webmBatch.indexOf(webmAudio));
  setHandlerFfmpegForTests(null);
  setProviderFetchForTests(null);
  setYoutubeSearchForTests(null);
});

await test("تایم‌اوت Bot API و پاسخ وضعیت معلق: تماس تلگرامِ بی‌پاسخ وضعیت را قفل نمی‌کند", async () => {
  // grammY defaults to 500s per Bot API request, beyond the 60s serverless
  // limit; the configured client timeout must be a bounded value.
  delete process.env.BOT_API_TIMEOUT_SECONDS;
  assert.equal(botApiTimeoutSeconds(), 30);
  process.env.BOT_API_TIMEOUT_SECONDS = "45";
  assert.equal(botApiTimeoutSeconds(), 45);
  process.env.BOT_API_TIMEOUT_SECONDS = "9999";
  assert.equal(botApiTimeoutSeconds(), 30);
  process.env.BOT_API_TIMEOUT_SECONDS = "1";
  assert.equal(botApiTimeoutSeconds(), 30);
  delete process.env.BOT_API_TIMEOUT_SECONDS;

  // دکمهٔ اطلاعات خواننده فعلاً ادمین‌محور است؛ این تست باید با کاربر ادمین اجرا شود
  const musicAdmin = USER_ID + 56;
  globalThis.__memory.admins.set(musicAdmin, { userId: musicAdmin, title: "ادمین تست", permissions: [], createdAt: new Date() });
  const spotifyTrackId = "4cOdK2wGLETKBW3PvgPWqT";
  setYoutubeSearchForTests(async () => []);
  setProviderFetchForTests(async (url) => {
    if (url === "https://open.spotify.com/get_access_token") {
      return new Response(JSON.stringify({ accessToken: "spotify-test-token" }), { status: 200 });
    }
    if (url === `https://api.spotify.com/v1/tracks/${spotifyTrackId}`) {
      return new Response(
        JSON.stringify({ artists: [{ id: "artistRickAstley123456", name: "Rick Astley" }] }),
        { status: 200 }
      );
    }
    if (url === "https://api.spotify.com/v1/artists/artistRickAstley123456") {
      return new Response(
        JSON.stringify({
          name: "Rick Astley",
          followers: { total: 1234567 },
          genres: ["pop"],
          popularity: 84,
          external_urls: { spotify: "https://open.spotify.com/artist/artistRickAstley123456" },
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  // The status send never resolves on its own; only the short text-reply
  // abort releases it. Without that abort this call would hang until the
  // serverless function was killed (observed in production: "started" logged,
  // no lookup ever started, no "update done").
  process.env.MUSIC_TEXT_REPLY_TIMEOUT_MS = "300";
  globalThis.__stallSendMessageOnce = "دارم اطلاعات خواننده";
  const startedAt = Date.now();
  const update = cb(musicAdmin, `music:spotify:artist:${spotifyTrackId}`);
  delete update.callback_query.message.text;
  update.callback_query.message.caption = "<b>Artist : Rick Astley</b>";
  const batch = await run(update);
  const elapsedMs = Date.now() - startedAt;
  delete process.env.MUSIC_TEXT_REPLY_TIMEOUT_MS;
  globalThis.__stallSendMessageOnce = null;
  setProviderFetchForTests(null);
  setYoutubeSearchForTests(null);

  assert.ok(elapsedMs < 5_000, "پاسخ وضعیت معلق نباید کل پردازش را قفل کند: " + elapsedMs + "ms");
  const artistInfo = sent(batch).at(-1);
  assert.ok(artistInfo, "پس از لغو پاسخ وضعیت، اطلاعات خواننده باید ارسال شود: " + q(batch).join(" | "));
  assert.ok(textOf(artistInfo).includes("Rick Astley"));
  assert.ok(textOf(artistInfo).includes("Followers"));
});

await test("در کد /start و /help و /comment ثبت شده‌اند", async () => {
  const files = ["lib/bot.ts", "lib/adminPanel.ts", "lib/mediaConvert.ts", "lib/music/handler.ts"];
  const found = [];
  for (const f of files) {
    const src = await readFile(join(root, f), "utf8");
    found.push(...[...src.matchAll(/bot\.command\(\s*"([^"]+)"/g)].map((m) => m[1]));
  }
  assert.deepEqual(found.sort(), ["comment", "help", "start"], "دستورهای ثبت‌شده: " + found.join(", "));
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
rmSync(fixtureDir, { recursive: true, force: true });
console.log(failures === 0 ? "\nهمهٔ تست‌ها سبز شدند. ✅" : "\n" + failures + " تست ناموفق ❌");
process.exit(failures === 0 ? 0 : 1);
