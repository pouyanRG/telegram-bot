/**
 * تست تضمین ۳۲۰: ffmpeg واقعی، Postgres واقعی (PGlite با همان migration)، هندلر واقعی ربات.
 * فقط شبکه جعلی است: انبار S3 در حافظه، Jamendo و Bot API.
 * اجرا: npm run test:quality
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getTableConfig } from "drizzle-orm/pg-core";
import { build } from "esbuild";
import { Bot } from "grammy";

const root = process.cwd();
const dir = await mkdtemp(join(root, ".arena-music-masters-"));
const ffmpeg = createRequire(import.meta.url)("@ffmpeg-installer/ffmpeg").path;

for (const key of Object.keys(process.env)) {
  if (/^(?:MASTER_STORE_|JAMENDO_|ACOUSTID_|MUSIC_|KV_|UPSTASH_|SPOTIFY_)/.test(key)) delete process.env[key];
}
process.env.OWNER_ID = "1";

let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("  ✅ " + name);
  } catch (error) {
    failures++;
    console.error("  ❌ " + name + "\n     " + (error?.stack ?? error));
  }
}

const path = (name) => join(dir, name);
const encode = (input, name, ...args) => {
  execFileSync(ffmpeg, ["-v", "error", "-y", "-i", input, ...args, path(name)]);
  return path(name);
};
const pinkNoise = (name, seconds, seed) => {
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i",
    `anoisesrc=color=pink:duration=${seconds}:sample_rate=44100:amplitude=0.4:seed=${seed}`,
    "-ac", "2", "-sample_fmt", "s16", path(name)]);
  return path(name);
};

try {
  await writeFile(path("entry.ts"), [
    "music/deliveredQuality", "music/fingerprint", "music/losslessMaster", "music/masterLibrary",
    "music/masterIngest", "music/masterSources", "music/masterStorage", "music/handler", "mode",
  ].map((file) => `export * from ${JSON.stringify(join(root, "lib", file))};`).concat(
    `export { setDbForTests } from ${JSON.stringify(join(root, "lib/db"))};`,
    `export { housekeeping } from ${JSON.stringify(join(root, "lib/middleware"))};`,
    `export { setYoutubeSearchForTests } from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
    `export { resetSpotifyCanvasForTests, setProviderFetchForTests } from ${JSON.stringify(join(root, "lib/music/providers"))};`,
    `export { setPersianFetchForTests } from ${JSON.stringify(join(root, "lib/music/persian"))};`,
    `export { setShazamFactoryForTests } from ${JSON.stringify(join(root, "lib/music/shazam"))};`,
    `export { GET as masterCron } from ${JSON.stringify(join(root, "app/api/cron/music-masters/route"))};`,
    `export * as schema from ${JSON.stringify(join(root, "lib/schema"))};`
  ).join("\n"));
  await build({
    entryPoints: [path("entry.ts")], outfile: path("entry.mjs"), bundle: true, packages: "external",
    platform: "node", format: "esm", logLevel: "error", tsconfig: join(root, "tsconfig.json"),
  });
  const m = await import(pathToFileURL(path("entry.mjs")).href);
  m.setShazamFactoryForTests(() => ({ recognise: async () => null }));

  // ---------- دیتابیس: جدول‌های قدیمی از اسکما، جدول‌های مستر از همان migration ----------
  const databaseBefore0004 = async () => {
    const db = new PGlite();
    for (const table of [m.schema.cache, m.schema.musicCache, m.schema.admins, m.schema.operationalErrors]) {
      const { name, columns } = getTableConfig(table);
      await db.exec(`CREATE TABLE ${name} (${columns.map((column) => [
        `"${column.name}"`, column.getSQLType(), column.primary && "PRIMARY KEY", column.isUnique && "UNIQUE",
        column.hasDefault && column.getSQLType().startsWith("timestamp") && "DEFAULT now()",
        typeof column.default === "number" && `DEFAULT ${column.default}`,
      ].filter(Boolean).join(" ")).join(", ")})`);
    }
    return db;
  };
  const pg = await databaseBefore0004();
  const migration = await readFile("drizzle/0004_music_masters.sql", "utf8");
  await pg.exec(migration);
  await pg.exec(migration);
  m.setDbForTests(drizzle(pg));
  const rows = async (query) => (await pg.query(query)).rows;

  // ---------- شبکهٔ جعلی ----------
  const store = new Map();
  let storeGets = 0;
  let jamendo = () => Response.json({ headers: { status: "success" }, results: [] });
  let jamendoQuery = null;
  let jamendoFile = null;
  let audioFile = async () => new Response("missing", { status: 404 });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init?.body ? { ...init, duplex: "half" } : init);
    const url = new URL(request.url);
    if (url.hostname === "store.example") {
      if (request.method === "PUT") {
        assert.match(request.headers.get("authorization") ?? "", /^AWS4-HMAC-SHA256 /);
        store.set(url.pathname, Buffer.from(await request.arrayBuffer()));
        return new Response("");
      }
      assert.ok(url.searchParams.get("X-Amz-Signature"), "دانلود از انبار فقط با لینک امضاشده");
      storeGets++;
      const body = store.get(url.pathname);
      return body ? new Response(body, { headers: { "content-type": "audio/mpeg" } }) : new Response("missing", { status: 404 });
    }
    if (url.hostname === "api.jamendo.com") {
      jamendoQuery = url.searchParams;
      return jamendo();
    }
    if (url.hostname === "dl.jamendo.example") return new Response(jamendoFile);
    if (url.hostname === "cdn.example") return audioFile(url, init);
    return new Response("not found", { status: 404 });
  };
  const configureStore = () => Object.assign(process.env, {
    MASTER_STORE_ENDPOINT: "https://store.example", MASTER_STORE_BUCKET: "music",
    MASTER_STORE_ACCESS_KEY_ID: "key", MASTER_STORE_SECRET_ACCESS_KEY: "secret",
  });

  // ---------- فایل‌های نمونه ----------
  const original = pinkNoise("original.flac", 40, 7);
  const fromMp3 = (kbps) => encode(encode(original, `lossy-${kbps}.mp3`, "-b:a", `${kbps}k`), `fake-${kbps}.flac`, "-sample_fmt", "s16");
  const identity = { artist: "Test Artist", title: "Clean Song", durationSec: 40 };
  const rejects = (file, reason, options = {}) => assert.rejects(
    m.verifyMaster(file, { expected: identity, ...options }),
    (error) => error instanceof m.MasterRejectedError && error.reason === reason
      || assert.fail(`expected ${reason}, got: ${error?.stack ?? error}`)
  );

  console.log("\nدروازهٔ مستر");
  await test("مستر واقعی قبول می‌شود؛ FLAC ساخته‌شده از MP3 128/192/320 و AAC رد می‌شود", async () => {
    const verified = await m.verifyMaster(original, { expected: identity });
    assert.equal(verified.codec, "FLAC");
    assert.equal(verified.spectral.verdict, "clean");
    assert.equal(verified.identityCheck, "catalog", "بدون کلید AcoustID ادعای تأیید صوتی نمی‌شود");
    for (const kbps of [128, 192, 320]) await rejects(fromMp3(kbps), "spectral_lossy", { acceptInconclusive: true });
    await rejects(encode(encode(original, "aac.m4a", "-c:a", "aac", "-b:a", "128k"), "fake-aac.flac", "-sample_fmt", "s16"), "spectral_lossy");
  });
  await test("فایل lossy، کوتاه، با مدت اشتباه، نرخ پایین یا بریده رد می‌شود", async () => {
    await rejects(path("lossy-320.mp3"), "not_lossless");
    await rejects(pinkNoise("short.flac", 10, 1), "duration_out_of_range");
    await rejects(original, "duration_mismatch", { expected: { ...identity, durationSec: 60 } });
    await rejects(encode(original, "low.flac", "-ar", "32000"), "sample_rate_too_low");
    const bytes = await readFile(original);
    await writeFile(path("cut.flac"), bytes.subarray(0, Math.floor(bytes.length / 2)));
    // هر جا گیر بیفتد مهم نیست؛ مهم این است که انکود ناقص هرگز به‌عنوان «موفق» برنگردد.
    await assert.rejects(async () => {
      const verified = await m.verifyMaster(path("cut.flac"), { expected: identity });
      await m.encodeMaster320(path("cut.flac"), path("cut.mp3"), verified);
    }, m.MasterRejectedError);
  });
  await test("AcoustID: آهنگ دیگر رد، همان آهنگ تأیید، خطای سرویس = هنوز مستر نیست", async () => {
    process.env.ACOUSTID_APP_KEY = "app";
    const answer = (title) => async () => Response.json({ status: "ok", results: [
      { id: "aid", score: 0.97, recordings: [{ title, artists: [{ name: "Test Artist" }], isrcs: [] }] },
    ] });
    try {
      m.setAcoustIdFetchForTests(answer("Clean Song"));
      assert.equal((await m.verifyMaster(original, { expected: identity })).identityCheck, "acoustid");
      m.setAcoustIdFetchForTests(answer("Completely Different"));
      await rejects(original, "fingerprint_mismatch");
      m.setAcoustIdFetchForTests(async () => Response.json({ status: "error", error: { code: 21 } }, { status: 400 }));
      await assert.rejects(m.verifyMaster(original, { expected: identity }), /AcoustID lookup failed/);
    } finally {
      delete process.env.ACOUSTID_APP_KEY;
      m.setAcoustIdFetchForTests(null);
    }
  });
  await test("سنجش فایل نهایی: فقط CBR 320 از مستر تأییدشده «۳۲۰ واقعی» است", async () => {
    const measure = async (file, ext, masterCodec) => m.measureFinalAudio(await readFile(file), ext, { masterCodec });
    const real = await measure(encode(original, "real.mp3", "-b:a", "320k"), "mp3", "FLAC");
    assert.ok(m.isVerified320(real));
    assert.equal(m.formatDeliveredQuality(real), "MP3 320kbps (از FLAC)");
    const noMaster = await measure(path("real.mp3"), "mp3");
    assert.equal(m.isVerified320(noMaster), false, "بدون مستر، ۳۲۰ بودن بیت‌ریت چیزی را ثابت نمی‌کند");
    assert.equal(m.formatDeliveredQuality(noMaster), "MP3 320kbps (منشأ تأییدنشده)");
    const reencoded = await measure(encode(path("lossy-128.mp3"), "upscaled.mp3", "-b:a", "320k"), "mp3");
    assert.equal(reencoded.origin, "reencoded");
    assert.equal(m.isVerified320(await measure(encode(original, "vbr.mp3", "-q:a", "0"), "mp3", "FLAC")), false);
    assert.equal(m.isVerified320(await measure(encode(original, "256.mp3", "-b:a", "256k"), "mp3", "FLAC")), false);
  });

  console.log("\nانبار و کاتالوگ");
  const track = { ...identity, cacheKey: "track:x" };
  await test("بدون تنظیم انبار: نه مستری هست، نه صفی پر می‌شود", async () => {
    assert.equal(await m.findMasterDelivery(track), null);
    await m.enqueueMasterUpgrade(track);
    assert.equal((await rows("SELECT * FROM music_upgrade_queue")).length, 0);
  });
  configureStore();
  await test("ورود مستر: دو فایل در انبار، ردیف‌های مرتبط؛ ورود دوباره ردیف تکراری نمی‌سازد", async () => {
    const input = { path: original, identity: { ...identity, isrc: "USABC2400001" }, origin: { source: "own" } };
    const first = await m.ingestMaster(input);
    assert.equal(first.deliveredKbps, 320);
    const second = await m.ingestMaster(input);
    assert.deepEqual([second.trackId, second.masterId], [first.trackId, first.masterId]);
    assert.deepEqual([...store.keys()].map((key) => key.replace(/[0-9a-f]{64}/, "HASH")).sort(),
      ["/music/deliveries/HASH-320.mp3", "/music/masters/HASH.flac"]);
    const [row] = await rows(`SELECT t.isrc, m.codec, m.sample_rate, m.bit_depth, m.spectral_verdict, d.measured_kbps
      FROM music_deliveries d JOIN music_masters m ON m.id = d.master_id JOIN music_tracks t ON t.id = d.track_id`);
    assert.deepEqual(row, { isrc: "USABC2400001", codec: "FLAC", sample_rate: 44100, bit_depth: 16, spectral_verdict: "clean", measured_kbps: 320 });
  });
  await test("جست‌وجو: همان ضبط پیدا می‌شود؛ نسخهٔ Live، خوانندهٔ دیگر و مدت متفاوت نه", async () => {
    assert.ok(await m.findMasterDelivery(track));
    assert.ok(await m.findMasterDelivery({ ...track, title: "Other Spelling", isrc: "USABC2400001" }), "ISRC یکسان = همان ضبط");
    assert.equal(await m.findMasterDelivery({ ...track, title: "Clean Song (Live)" }), null);
    assert.equal(await m.findMasterDelivery({ ...track, artist: "Someone Else" }), null);
    assert.equal(await m.findMasterDelivery({ ...track, durationSec: 55 }), null);
  });

  console.log("\nصف ارتقا و Jamendo");
  const jamendoTrack = { id: "77", name: "Open Song", artist_name: "Free Band", duration: 40,
    audiodownload: "https://dl.jamendo.example/77.flac", audiodownload_allowed: true,
    license_ccurl: "http://creativecommons.org/licenses/by-sa/3.0/" };
  const wanted = { artist: "Free Band", title: "Open Song", durationSec: 40, cacheKey: "track:y" };
  await test("بدون منبع، کرون کاری برنمی‌دارد و تلاش‌ها نمی‌سوزد؛ بدون CRON_SECRET درست 401", async () => {
    process.env.CRON_SECRET = "cron";
    await m.enqueueMasterUpgrade(wanted);
    await m.enqueueMasterUpgrade(wanted);
    const call = (secret) => m.masterCron(new Request("https://bot.example/api/cron/music-masters", { headers: { authorization: `Bearer ${secret}` } }));
    assert.equal((await call("wrong")).status, 401);
    assert.deepEqual(await (await call("cron")).json(), { ok: true, disabled: true });
    assert.deepEqual(await rows("SELECT request_count, attempts, status FROM music_upgrade_queue"), [{ request_count: 2, attempts: 0, status: "pending" }]);
  });
  await test("Jamendo: فقط flac، فقط با اجازهٔ دانلود، فقط همان نسخه", async () => {
    process.env.JAMENDO_CLIENT_ID = "client";
    const [source] = m.configuredMasterSources();
    jamendo = () => Response.json({ headers: { status: "success" }, results: [
      { ...jamendoTrack, id: "1", audiodownload_allowed: false },
      { ...jamendoTrack, id: "2", name: "Open Song (Live)" },
      { ...jamendoTrack, id: "3", artist_name: "Other Band" },
      jamendoTrack,
    ] });
    const found = await source.find(wanted);
    assert.deepEqual(found.map((item) => item.sourceRef), ["77"]);
    assert.equal(found[0].attribution, "Jamendo · CC BY-SA 3.0");
    assert.equal(jamendoQuery.get("audiodlformat"), "flac");
    jamendo = () => Response.json({ headers: { status: "failed", error_message: "bad client" } });
    await assert.rejects(source.find(wanted), /bad client/);
  });
  const cron = async () => (await m.masterCron(new Request("https://bot.example/", { headers: { authorization: "Bearer cron" } }))).json();
  await test("FLAC تقلبیِ منبع رسمی هم مستر نمی‌شود و فردا دوباره امتحان می‌شود", async () => {
    jamendo = () => Response.json({ headers: { status: "success" }, results: [jamendoTrack] });
    jamendoFile = await readFile(path("fake-128.flac"));
    const { outcomes } = await cron();
    assert.equal(outcomes.length, 1);
    assert.match(outcomes[0].error, /spectral_lossy/);
    assert.equal(await m.findMasterDelivery(wanted), null);
    const [job] = await rows("SELECT status, attempts, round(extract(epoch FROM next_attempt_at - now()) / 3600)::int AS hours FROM music_upgrade_queue");
    assert.deepEqual(job, { status: "pending", attempts: 1, hours: 24 });
  });
  await test("FLAC واقعی از منبع رسمی: مستر با ذکر مجوز ثبت و کار بسته می‌شود", async () => {
    await pg.exec("UPDATE music_upgrade_queue SET next_attempt_at = now()");
    jamendoFile = await readFile(pinkNoise("open.flac", 40, 21));
    const { outcomes } = await cron();
    assert.equal(outcomes[0].status, "done");
    assert.equal((await m.findMasterDelivery(wanted)).mp3.master.attribution, "Jamendo · CC BY-SA 3.0");
    assert.equal((await rows("SELECT status FROM music_upgrade_queue"))[0].status, "done");
    assert.deepEqual((await cron()).outcomes, []);
  });

  console.log("\nربات (هندلر واقعی)");
  const sentCalls = [];
  let telegramDuration = 40;
  const bot = new Bot("1:TEST", { botInfo: { id: 1, is_bot: true, first_name: "t", username: "t_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } });
  bot.api.config.use(async (_prev, method, payload) => {
    const call = { method, ...payload };
    if (method === "sendAudio" && typeof payload.audio !== "string") call.bytes = Buffer.from(await payload.audio.toRaw());
    sentCalls.push(call);
    const message = { message_id: 100 + sentCalls.length, date: 0, chat: { id: 5, type: "private" } };
    if (method === "sendAudio") message.audio = { file_id: call.bytes ? `file-${sentCalls.length}` : payload.audio, file_unique_id: "u", duration: telegramDuration };
    return { ok: true, result: message };
  });
  m.registerMusic(bot);
  bot.on("message:text", m.handleMusicText);
  let updateId = 0;
  const say = async (text) => {
    sentCalls.length = 0;
    const from = { id: 5, is_bot: false, first_name: "u" };
    await bot.handleUpdate({ update_id: ++updateId, message: { message_id: updateId, date: 0, chat: { id: 5, type: "private" }, from, text } });
    return [...sentCalls];
  };
  const press = async (data) => {
    const from = { id: 5, is_bot: false, first_name: "u" };
    await bot.handleUpdate({ update_id: ++updateId, callback_query: { id: "1", from, chat_instance: "1", data, message: { message_id: 1, date: 0, chat: { id: 5, type: "private" } } } });
  };
  const youtubeHit = (artist, title) => m.setYoutubeSearchForTests(async () => [{
    id: `yt-${title.replace(/\W/g, "")}`, title: `${artist} - ${title}`, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", duration: 40_000,
    live: false, shorts: false, views: 1000, channel: { name: artist, verified: true }, music: [{ title, artist }],
  }]);
  const lossyLookups = [];
  m.setProviderFetchForTests(async (url) => { lossyLookups.push(new URL(url).hostname); return new Response("not found", { status: 404 }); });
  m.setPersianFetchForTests(async (url) => { lossyLookups.push(new URL(url).hostname); return new Response("", { status: 404 }); });
  const audioOf = (calls) => calls.filter((call) => call.method === "sendAudio");
  const textOf = (calls) => calls.map((call) => call.caption ?? call.text ?? "").join("\n");

  await test("پیش‌فرض کد «بهترین نسخه» است؛ strict فقط با انتخاب کاربر یا env", async () => {
    assert.equal(await m.getMusicQualityMode(5), "best");
    process.env.MUSIC_DEFAULT_QUALITY_MODE = "strict";
    assert.equal(await m.getMusicQualityMode(5), "strict");
    delete process.env.MUSIC_DEFAULT_QUALITY_MODE;
    await press("music:quality:strict");
    assert.equal(await m.getMusicQualityMode(5), "strict");
  });
  await test("۳۲۰ واقعی: فایل آپلودشده CBR 320 است و کپشن از سنجش همان فایل می‌آید", async () => {
    youtubeHit("Test Artist", "Clean Song");
    const calls = await say("Test Artist Clean Song");
    const [audio] = audioOf(calls);
    assert.ok(audio?.bytes, textOf(calls));
    const scan = m.scanMp3Frames(audio.bytes);
    assert.equal(scan.constantBitrate, true);
    assert.equal(scan.kbps, 320);
    assert.match(textOf(calls), /Quality : MP3 320kbps \(از FLAC\)/);
  });
  await test("بار دوم: همان file_id تلگرام، بدون دانلود دوباره، با همان خط کیفیت", async () => {
    const before = storeGets;
    const calls = await say("Test Artist Clean Song");
    assert.equal(typeof audioOf(calls)[0]?.audio, "string");
    assert.equal(storeGets, before);
    assert.match(textOf(calls), /Quality : MP3 320kbps \(از FLAC\)/);
  });
  await test("بدون مستر: «۳۲۰ موجود نیست» + ورود به صف؛ کش lossy قدیمی هم نشت نمی‌کند", async () => {
    youtubeHit("Test Artist", "Missing Song");
    await pg.query(`INSERT INTO music_cache (cache_key, title, artist, source, telegram_file_id, duration_sec)
      VALUES ('track:yt:yt-MissingSong', 'Missing Song', 'Test Artist', 'soundcloud', 'lossy-file', 40)`);
    lossyLookups.length = 0;
    const calls = await say("Test Artist Missing Song");
    assert.equal(audioOf(calls).length, 0);
    assert.match(textOf(calls), /۳۲۰ موجود نیست/);
    assert.equal(lossyLookups.some((host) => /soundcloud|music-fa/.test(host)), false, lossyLookups.join(", "));
    assert.equal((await rows("SELECT status FROM music_upgrade_queue WHERE title = 'Missing Song'"))[0]?.status, "pending");
  });
  await test("فایل خراب‌شده در انبار (۱۲۸ به‌جای ۳۲۰) به کاربر نمی‌رسد و «موجود نیست» هم گفته نمی‌شود", async () => {
    await pg.exec("UPDATE music_deliveries SET telegram_file_id = NULL");
    const saved = new Map(store);
    const fake = await readFile(path("lossy-128.mp3"));
    for (const key of store.keys()) if (key.includes("/deliveries/")) store.set(key, fake);
    youtubeHit("Test Artist", "Clean Song");
    const calls = await say("Test Artist Clean Song");
    assert.equal(audioOf(calls).length, 0);
    assert.match(textOf(calls), /الان ارسالش نشد/);
    for (const [key, value] of saved) store.set(key, value);
  });
  await test("انتخاب کیفیت ذخیره می‌ماند و مستر در حالت «بهترین نسخه» هم اولویت دارد", async () => {
    assert.equal(await m.getMusicQualityMode(5), "strict");
    await press("music:quality:best");
    assert.equal(await m.getMusicQualityMode(5), "best");
    assert.match(textOf(await say("Test Artist Clean Song")), /از FLAC/);
    await press("music:quality:strict");
    assert.equal(await m.getMusicQualityMode(5), "strict");
  });
  await test("پاک‌سازی دوره‌ای دیتابیس انتخاب کیفیت کاربر را پاک نمی‌کند، هرقدر هم قدیمی باشد", async () => {
    await pg.exec(`UPDATE cache SET updated_at = now() - interval '400 days' WHERE key = 'music_quality:5';
      INSERT INTO cache (key, data, updated_at) VALUES
        ('music_q:old', '{}', now() - interval '400 days'), ('profile_step:9', '{}', now())`);
    // بقیهٔ جدول‌های پاک‌سازی در این دیتابیس نیستند؛ خطای آن‌ها در خود تابع گرفته و فقط لاگ می‌شود.
    const { error } = console;
    console.error = () => {};
    try { await m.housekeeping(); } finally { console.error = error; }
    assert.deepEqual(await rows("SELECT key FROM cache WHERE key IN ('music_q:old', 'profile_step:9')"), [], "پاک‌سازی واقعاً اجرا شده");
    assert.equal(await m.getMusicQualityMode(5), "strict");
  });

  // ---------- همان وضعیت production: بدون migration 0004 و بدون MASTER_STORE_* ----------
  console.log("\nحالت «بهترین نسخه» بدون migration و بدون انبار");
  for (const key of Object.keys(process.env)) if (/^(?:MASTER_STORE_|JAMENDO_|MUSIC_)/.test(key)) delete process.env[key];
  const oldPg = await databaseBefore0004();
  const oldQueries = [];
  m.setDbForTests(drizzle(oldPg, { logger: { logQuery: (query) => oldQueries.push(query) } }));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const persianVideo = async () => [{
    id: "kabehkabehk", title: "معین - کعبه", url: "https://www.youtube.com/watch?v=kabehkabehk", duration: 41_000,
    live: false, shorts: false, views: 1000, channel: { name: "Moein", verified: true },
  }];
  /** ساندکلاد با یک نتیجهٔ درست ۴۰ ثانیه‌ای؛ file نام فایل روی cdn.example است */
  const soundCloudWith = (file, delayMs = 0) => async (input) => {
    const url = new URL(input);
    if (url.hostname === "m.soundcloud.com") return new Response('{"clientId":"scClient1234567890abcdef"}');
    if (url.pathname.startsWith("/media/")) return Response.json({ url: `https://cdn.example/${file}` });
    if (url.pathname !== "/search/tracks") return new Response("not found", { status: 404 });
    await wait(delayMs);
    return Response.json({ collection: [{
      id: 1, title: "معین - کعبه", duration: 40_000, full_duration: 40_000, policy: "ALLOW", streamable: true, user: { username: "Moein" },
      media: { transcodings: [{ url: "https://api-v2.soundcloud.com/media/1", preset: "aac_160k", format: { protocol: "progressive", mime_type: "audio/mp4" } }] },
    }] });
  };
  const persianSiteWith = (file) => async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "cdn.example") {
      const bytes = await readFile(path(file));
      return new Response(bytes.subarray(0, 65_536), { status: 206, headers: { "content-range": `bytes 0-65535/${bytes.length}` } });
    }
    if (init.signal.aborted) throw init.signal.reason;
    if (url.searchParams.has("s")) return new Response('<article><h2><a href="/kabeh/">دانلود آهنگ معین کعبه</a></h2></article>');
    return url.pathname === "/kabeh/"
      ? new Response(`<h1>معین - کعبه</h1><a href="https://cdn.example/${file}">دانلود 320</a>`)
      : new Response("", { status: 404 });
  };
  const serveFiles = async (url) => new Response(await readFile(path(url.pathname.slice(1))), {
    headers: { "content-type": url.pathname.endsWith(".mp3") ? "audio/mpeg" : "audio/mp4" },
  });

  await test("پیش‌فرض best: فایل می‌رسد، در کش می‌ماند و هیچ کوئری‌ای به جدول‌های 0004 نمی‌رود", async () => {
    encode(original, "sc-160.m4a", "-c:a", "aac", "-b:a", "160k");
    audioFile = serveFiles;
    m.setYoutubeSearchForTests(persianVideo);
    m.setProviderFetchForTests(soundCloudWith("sc-160.m4a"));
    m.setPersianFetchForTests(async () => new Response("", { status: 404 }));
    assert.equal(await m.getMusicQualityMode(5), "best");
    const first = await say("معین کعبه");
    assert.ok(audioOf(first)[0]?.bytes, textOf(first));
    assert.match(textOf(first), /Quality : M4A|Quality : AAC/);
    assert.doesNotMatch(textOf(first), /320/);
    const second = await say("معین کعبه");
    assert.equal(typeof audioOf(second)[0]?.audio, "string", "بار دوم از کش");
    assert.equal((await oldPg.query("SELECT count(*)::int AS n FROM music_cache")).rows[0].n, 1);
    assert.ok(oldQueries.length > 0);
    assert.deepEqual(oldQueries.filter((query) => /music_(?:tracks|masters|deliveries|upgrade_queue)/.test(query)), []);
    assert.deepEqual((await oldPg.query("SELECT * FROM operational_errors")).rows, []);
  });
  await test("۳۲۰ واقعی‌نما: «۳۲۰»ِ ساخته‌شده از ۱۲۸ کنار می‌رود و نسخهٔ درست ساندکلاد ارسال می‌شود", async () => {
    await oldPg.exec("DELETE FROM music_cache; DELETE FROM cache");
    m.setPersianFetchForTests(persianSiteWith("upscaled.mp3"));
    const calls = await say("معین کعبه");
    assert.equal(audioOf(calls).length, 1);
    assert.doesNotMatch(textOf(calls), /320/);
  });
  await test("اگر تنها نسخه همان «۳۲۰»ِ مشکوک باشد ارسال می‌شود، ولی کپشن آن را ۳۲۰ واقعی نمی‌نامد", async () => {
    await oldPg.exec("DELETE FROM music_cache; DELETE FROM cache");
    m.setProviderFetchForTests(async () => new Response("not found", { status: 404 }));
    const calls = await say("معین کعبه");
    assert.equal(audioOf(calls).length, 1, textOf(calls));
    assert.doesNotMatch(textOf(calls), /از FLAC/);
    assert.match(textOf(calls), /Quality : /);
    console.log("     کپشن:", textOf(calls).match(/Quality : .*/)?.[0]);
  });
  await test("سرور فایلِ اول گیر کند: نسخهٔ درستِ ساندکلاد در همان درخواست می‌رسد", async () => {
    await oldPg.exec("DELETE FROM music_cache; DELETE FROM cache");
    m.setYoutubeSearchForTests(persianVideo);
    m.setProviderFetchForTests(soundCloudWith("sc-160.m4a"));
    m.setPersianFetchForTests(persianSiteWith("real.mp3"));
    const server = createServer((_request, response) => response.writeHead(200, { "content-type": "audio/mpeg" }).write("x"));
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const served = [];
    audioFile = (url, init) => {
      served.push(url.pathname);
      return url.pathname.endsWith(".mp3") ? realFetch(`http://127.0.0.1:${server.address().port}`, init) : serveFiles(url);
    };
    const startedAt = Date.now();
    const calls = await say("معین کعبه").finally(() => { server.closeAllConnections(); server.close(); });
    const seconds = (Date.now() - startedAt) / 1000;
    assert.match(served[0] ?? "", /\.mp3$/, "اول ۳۲۰ سایت فارسی امتحان شده");
    assert.equal(audioOf(calls).length, 1, textOf(calls));
    assert.match(textOf(calls), /Quality : (?:M4A|AAC)/);
    assert.ok(seconds < 24, `${seconds}s`);
    console.log(`     زمان: ${seconds.toFixed(1)} ثانیه`);
  });
  await test("بدترین حالت: جستجوی کند + دانلودی که هیچ‌وقت تمام نمی‌شود، پاسخ قبل از ۲۸ ثانیه", async () => {
    await oldPg.exec("DELETE FROM music_cache; DELETE FROM cache");
    m.setYoutubeSearchForTests(async () => { await wait(4_000); return persianVideo(); });
    m.setProviderFetchForTests(soundCloudWith("sc-160.m4a", 5_000));
    // سرور واقعی: فایل را شروع می‌کند و هیچ‌وقت تمام نمی‌کند؛ سایت‌های فارسی اصلاً جواب نمی‌دهند
    const server = createServer((request, response) => {
      if (request.url === "/audio") response.writeHead(200, { "content-type": "audio/mp4" }).write("x");
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const stuck = `http://127.0.0.1:${server.address().port}`;
    m.setPersianFetchForTests((_url, init) => realFetch(`${stuck}/page`, init));
    audioFile = (_url, init) => realFetch(`${stuck}/audio`, init);
    const startedAt = Date.now();
    const calls = await say("معین کعبه").finally(() => { server.closeAllConnections(); server.close(); });
    const seconds = (Date.now() - startedAt) / 1000;
    assert.equal(audioOf(calls).length, 0);
    assert.match(textOf(calls), /جستجو این بار طول کشید/);
    assert.ok(seconds < 28, `${seconds}s`);
    console.log(`     زمان: ${seconds.toFixed(1)} ثانیه`);
  });

  // ---------- شزم فایل دانلودشده را قبل از ارسال می‌شنود ----------
  console.log("\nبررسی فایل با شزم قبل از ارسال");
  {
    const long = pinkNoise("long.flac", 60, 11);
    encode(long, "right.m4a", "-c:a", "aac", "-b:a", "128k");
    encode(long, "cover.m4a", "-c:a", "aac", "-b:a", "160k");
    telegramDuration = 60;
    const COVER = ["Justrumental", "Hello (Instrumental Version) [Adele Cover]"];
    const RIGHT = ["Adele", "Hello"];
    let playing, asked;
    /** says: نام فایل → چیزی که شزم در آن می‌شنود */
    const shazamHears = (says) => {
      asked = [];
      m.setShazamFactoryForTests(() => ({ recognise: async (clip) => {
        asked.push(playing);
        const name = await says[playing]?.();
        // تکه‌ها به ترتیب از ۷۰٪، ۴۵٪ و ۲۵٪ِ ۶۰ ثانیه‌اند و همان‌جای ضبط اصلی را نشان می‌دهند
        const offset = [42, 27, 15][Number(/(\d)\.wav$/.exec(clip)[1])];
        return name ? { matches: [{ offset }], track: { title: name[1], subtitle: name[0] } } : null;
      } }));
    };
    const served = [];
    audioFile = async (url) => { playing = url.pathname.slice(1); served.push(playing); return serveFiles(url); };
    const listing = (...uploads) => async (input) => {
      const url = new URL(input);
      if (url.hostname === "m.soundcloud.com") return new Response('{"clientId":"scClient1234567890abcdef"}');
      if (url.pathname.startsWith("/media/")) return Response.json({ url: `https://cdn.example/${url.pathname.slice(7)}` });
      if (url.pathname !== "/search/tracks") return new Response("not found", { status: 404 });
      return Response.json({ collection: uploads.map(([title, username, file, preset], id) => ({
        id, title, duration: 60_000, full_duration: 60_000, policy: "ALLOW", streamable: true, user: { username },
        media: { transcodings: [{ url: `https://api-v2.soundcloud.com/media/${file}`, preset, format: { protocol: "progressive", mime_type: "audio/mp4" } }] },
      })) });
    };
    const uploads = [["Hello - Adele", "Hello Adele", "cover.m4a", "aac_160k"], ["Adele - Hello", "Mayra Oliveira", "right.m4a", "aac_96k"]];
    const ask = async (says, { listed = uploads, text = "Adele Hello", video = ["Adele", "Hello"] } = {}) => {
      await oldPg.exec("DELETE FROM music_cache; DELETE FROM cache");
      served.length = 0;
      m.setYoutubeSearchForTests(async () => [{
        id: "hellohello1", title: `${video[0]} - ${video[1]}`, url: "https://www.youtube.com/watch?v=hellohello1", duration: 61_000,
        live: false, shorts: false, views: 1000, channel: { name: video[0], verified: true },
      }]);
      m.setProviderFetchForTests(listing(...listed));
      m.setPersianFetchForTests(async () => new Response("", { status: 404 }));
      shazamHears(says);
      const startedAt = Date.now();
      const calls = await say(text);
      return { calls, seconds: (Date.now() - startedAt) / 1000 };
    };
    const cached = async () => (await oldPg.query("SELECT count(*)::int AS n FROM music_cache")).rows[0].n;

    await test("آهنگ ۱: شزم فایل اول را کاور بی‌کلام می‌نامد؛ کاربر فقط فایل درستِ بعدی را می‌گیرد", async () => {
      const { calls } = await ask({ "cover.m4a": () => COVER, "right.m4a": () => RIGHT });
      assert.deepEqual(served, ["cover.m4a", "right.m4a"]);
      assert.equal(audioOf(calls).length, 1, textOf(calls));
      assert.ok(audioOf(calls)[0].bytes.length < (await readFile(path("cover.m4a"))).length, "فایل ۱۲۸، نه کاور ۱۶۰");
      assert.equal(await cached(), 1);
      assert.deepEqual(asked, ["cover.m4a", "cover.m4a", "cover.m4a", "right.m4a"], "فایل درست فقط یک درخواست شزم می‌خواهد");
    });
    await test("همهٔ فایل‌ها کاور بودند: چیزی فرستاده و کش نمی‌شود و پیام دلیلش را می‌گوید", async () => {
      const { calls } = await ask({ "cover.m4a": () => COVER, "right.m4a": () => COVER });
      assert.deepEqual(served, ["cover.m4a", "right.m4a"]);
      assert.equal(audioOf(calls).length, 0);
      assert.match(textOf(calls), /نسخهٔ خودِ این آهنگ نبود/);
      assert.equal(await cached(), 0);
    });
    await test("شزم نشناخت یا خطا داد: همان فایل اول بدون معطلی می‌رسد", async () => {
      for (const answer of [() => null, () => { throw new Error("shazam is down"); }]) {
        const { calls, seconds } = await ask({ "cover.m4a": answer });
        assert.deepEqual(served, ["cover.m4a"]);
        assert.equal(audioOf(calls).length, 1, textOf(calls));
        assert.ok(seconds < 3, `${seconds}s`);
      }
    });
    await test("سقف درخواست شزم (۴۲۹) با یک تلاش دیگر رد می‌شود و کاور باز هم به کاربر نمی‌رسد", async () => {
      const limited = () => {
        if (asked.length === 1) throw new TypeError("Cannot read properties of undefined (reading 'length')");
        return COVER;
      };
      const { calls, seconds } = await ask({ "cover.m4a": limited, "right.m4a": () => RIGHT });
      assert.deepEqual(served, ["cover.m4a", "right.m4a"]);
      assert.equal(audioOf(calls).length, 1);
      assert.equal(asked.filter((file) => file === "cover.m4a").length, 4, "تکهٔ اول یک بار دیگر پرسیده شده");
      assert.ok(seconds < 5, `${seconds}s`);
    });
    await test("تکهٔ اول گیر کرد: دو تکهٔ دیگر کاور را لو می‌دهند", async () => {
      const { calls, seconds } = await ask({ "cover.m4a": () => (asked.length === 1 ? new Promise(() => {}) : COVER), "right.m4a": () => RIGHT });
      assert.deepEqual(served, ["cover.m4a", "right.m4a"]);
      assert.equal(audioOf(calls).length, 1);
      assert.ok(seconds < 8, `${seconds}s`);
    });
    await test("شزم هیچ‌وقت جواب نداد: بعد از ۵ ثانیه فایل بدون نظر آن می‌رسد", async () => {
      const { calls, seconds } = await ask({ "cover.m4a": () => new Promise(() => {}) });
      assert.equal(audioOf(calls).length, 1, textOf(calls));
      assert.ok(seconds > 4.5 && seconds < 7, `${seconds}s`);
    });
    await test("آهنگ ایرانی که شزم با نام انگلیسی می‌شناسد رد نمی‌شود", async () => {
      const { calls } = await ask({ "right.m4a": () => ["Homayoun Shajarian", "Why Did You Leave Me?"] }, {
        listed: [["همایون شجریان - چرا رفتی", "Homayoun Shajarian", "right.m4a", "aac_160k"]],
        text: "همایون شجریان چرا رفتی", video: ["همایون شجریان", "چرا رفتی"],
      });
      assert.equal(audioOf(calls).length, 1, textOf(calls));
      assert.equal(asked.length, 3);
    });
    await test("«۳۲۰»ِ مشکوک کنار گذاشته شد و فایل بعدی کاور بود: نسخهٔ درستِ سوم جلوتر از مشکوک است", async () => {
      encode(encode(long, "low.mp3", "-b:a", "128k"), "suspect.mp3", "-b:a", "320k");
      const persian = ["معین", "کعبه"];
      const listed = [["معین - کعبه", "Moein", "cover.m4a", "aac_160k"], ["معین کعبه", "someone", "right.m4a", "aac_96k"]];
      await oldPg.exec("DELETE FROM music_cache; DELETE FROM cache");
      served.length = 0;
      m.setYoutubeSearchForTests(async () => [{ ...(await persianVideo())[0], duration: 60_000 }]);
      m.setProviderFetchForTests(listing(...listed));
      m.setPersianFetchForTests(persianSiteWith("suspect.mp3"));
      shazamHears({ "cover.m4a": () => ["Ahmet Kilic", "Living On My Own"], "right.m4a": () => persian, "suspect.mp3": () => persian });
      const calls = await say("معین کعبه");
      assert.deepEqual(served, ["suspect.mp3", "cover.m4a", "right.m4a"]);
      assert.equal(audioOf(calls).length, 1, textOf(calls));
      assert.doesNotMatch(textOf(calls), /320/);
    });
    await test("بالک ادمین (لینک آرتیست): کاور کش نمی‌شود، فایل درستِ بعدی کش می‌شود", async () => {
      await oldPg.exec("DELETE FROM music_cache; DELETE FROM cache; INSERT INTO admins (user_id, added_by, permissions) VALUES (5, 1, '[]')");
      served.length = 0;
      const soundCloud = listing(...uploads);
      m.setProviderFetchForTests(async (input, init) => {
        const { hostname, pathname } = new URL(input);
        if (pathname === "/get_access_token") return Response.json({ accessToken: "token", accessTokenExpirationTimestampMs: Date.now() + 3_600_000 });
        if (hostname !== "api.spotify.com") return soundCloud(input, init);
        if (/^\/v1\/artists\/[^/]+$/.test(pathname)) return Response.json({ name: "Adele" });
        const track = { id: "4aebBr4JAihzJQR0CiIZJv", name: "Hello", duration_ms: 61_000, artists: [{ name: "Adele" }] };
        if (pathname.endsWith("/top-tracks")) return Response.json({ tracks: [track] });
        if (pathname === "/v1/search") return Response.json({ tracks: { items: [track] } });
        return Response.json({ items: [] });
      });
      shazamHears({ "cover.m4a": () => COVER, "right.m4a": () => RIGHT });
      m.resetSpotifyCanvasForTests();
      const calls = await say("https://open.spotify.com/artist/4dpARuHxo51G3z768sgnrY");
      assert.deepEqual(served, ["cover.m4a", "right.m4a"], textOf(calls));
      assert.equal(audioOf(calls).length, 1);
      assert.equal(await cached(), 1);
    });
    m.setShazamFactoryForTests(() => ({ recognise: async () => null }));
  }
  await oldPg.close();
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} تست ناموفق ❌` : "\nتضمین ۳۲۰: همهٔ تست‌ها سبز ✅");
process.exit(failures ? 1 : 0);
