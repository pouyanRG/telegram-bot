/**
 * مقایسهٔ زندهٔ تحویل موزیک بین دو نسخهٔ کد، با شبکهٔ واقعی و هندلر واقعی ربات.
 * فقط Bot API شبیه‌سازی می‌شود، پس زمانِ آپلود به تلگرام در «زمان تحویل» نیست.
 * هر دو نسخه با یک ابزار مشترک سنجیده می‌شوند، نه با کپشن خودشان.
 *
 * اجرا: node scripts/bench-live-music.mjs --old <checkout> --new <checkout> --out <dir>
 *   [--passes 2] [--group foreign|iranian] [--only 17,18] [--shard 1/5] [--versions old,new] [--gap <ثانیه بین آهنگ‌ها>]
 *   [--no-persian 1]  سایت‌های فارسی فوراً رد می‌شوند؛ فقط برای سنجش مرحلهٔ هویت/SoundCloud
 */
import { fork } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

// فهرست قبل از دیدن هر نتیجه ثابت شده است.
const SONGS = [
  ["foreign", "Adele Hello"],
  ["foreign", "The Weeknd Blinding Lights"],
  ["foreign", "Ed Sheeran Shape of You"],
  ["foreign", "Billie Eilish bad guy"],
  ["foreign", "Queen Bohemian Rhapsody"],
  ["foreign", "Eminem Lose Yourself"],
  ["foreign", "Coldplay Viva La Vida"],
  ["foreign", "Nirvana Smells Like Teen Spirit"],
  ["foreign", "Michael Jackson Billie Jean"],
  ["foreign", "Imagine Dragons Believer"],
  ["foreign", "Dua Lipa Levitating"],
  ["foreign", "Daft Punk Get Lucky"],
  ["foreign", "Arctic Monkeys Do I Wanna Know"],
  ["foreign", "Hozier Take Me to Church"],
  ["foreign", "Metallica Nothing Else Matters"],
  ["iranian", "محسن یگانه بهت قول میدم"],
  ["iranian", "شادمهر عقیلی تقدیر"],
  ["iranian", "معین کعبه"],
  ["iranian", "هایده سوغاتی"],
  ["iranian", "ابی پوست شیر"],
  ["iranian", "گوگوش پل"],
  ["iranian", "داریوش چشم من"],
  ["iranian", "محسن چاوشی سنگ صبور"],
  ["iranian", "سیروان خسروی قاب عکس خالی"],
  ["iranian", "همایون شجریان چرا رفتی"],
  ["iranian", "محمدرضا شجریان مرغ سحر"],
  ["iranian", "هیچکس اختلاف"],
  ["iranian", "آرون افشار شب رویایی"],
  ["iranian", "ماکان بند هر بار این درو"],
  ["iranian", "حامد همایون چتر خیس"],
];
const SONG_TIMEOUT_MS = 90_000;
const PERSIAN_HOSTS = /(?:music-fa|upmusics|ganja2music|rozmusic|tabamusic|musics-fa)\.com$|pop-music\.ir$/;

async function bundle(root, dir, files, extra = []) {
  const { build } = createRequire(join(root, "package.json"))("esbuild");
  const entry = join(dir, "entry.ts");
  await writeFile(entry, files.map((file) => `export * from ${JSON.stringify(join(root, file))};`).concat(extra).join("\n"));
  const outfile = join(dir, "entry.mjs");
  await build({
    entryPoints: [entry], outfile, bundle: true, packages: "external",
    platform: "node", format: "esm", logLevel: "error", tsconfig: join(root, "tsconfig.json"),
  });
  return import(pathToFileURL(outfile).href);
}

function details({ event, correlationId, timestamp, stage, status, source, provider, failureReason, elapsedMs, ...rest }) {
  return JSON.stringify(rest).slice(0, 500);
}

async function collect(value) {
  if (value instanceof Uint8Array) return Buffer.from(value);
  const parts = [];
  for await (const part of value) parts.push(Buffer.from(part));
  return Buffer.concat(parts);
}

// ───────────────────────── فرایند فرزند: یک نسخهٔ کد ─────────────────────────
async function child(root, outDir, blockPersian) {
  const searches = [];
  /** عنوانِ واقعی نزد منبع: برای داوری «آهنگ درست» باید معلوم باشد چه چیزی انتخاب و چه چیزی دیده شده */
  const seen = new Map();
  const soundcloudItems = new Map();
  const picked = [];
  const persianPages = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (blockPersian && PERSIAN_HOSTS.test(url.hostname)) return new Response("", { status: 503 });
    const isSearch = url.hostname === "api-v2.soundcloud.com" && url.pathname === "/search/tracks";
    if (isSearch) searches.push(url.searchParams.get("q"));
    const media = seen.get(url.origin + url.pathname);
    if (media) picked.push(media);
    const response = await realFetch(input, init);
    if (isSearch && response.ok) {
      const { collection = [] } = await response.clone().json().catch(() => ({}));
      for (const item of collection) {
        soundcloudItems.set(String(item.id ?? item.permalink_url ?? soundcloudItems.size), {
          id: item.id ?? null,
          title: item.title ?? null,
          uploader: item.user?.username ?? null,
          durationSec: Math.round((item.duration ?? 0) / 1000),
          fullDurationSec: Math.round((item.full_duration ?? item.duration ?? 0) / 1000),
          policy: item.policy ?? null,
          streamable: item.streamable,
          transcodings: (item.media?.transcodings ?? []).map((t) => ({
            protocol: t.format?.protocol ?? null,
            snipped: Boolean(t.snipped),
            hasUrl: typeof t.url === "string",
          })),
        });
        const label = `${item.title} | ${item.user?.username} | ${Math.round((item.duration ?? 0) / 1000)}s | ${item.policy}` +
          `${item.publisher_metadata?.artist ? ` | by ${item.publisher_metadata.artist}` : ""}` +
          ` | ${[...new Set((item.media?.transcodings ?? []).map((t) => t.snipped ? "snip" : t.format?.protocol))].join(",")}` +
          `${item.full_duration && item.full_duration !== item.duration ? ` | full ${Math.round(item.full_duration / 1000)}s` : ""}`;
        for (const { url: mediaUrl } of item.media?.transcodings ?? []) seen.set(String(mediaUrl).split("?")[0], label);
        if (!item.media?.transcodings?.length) seen.set(`none:${item.id}`, label);
      }
    } else if (PERSIAN_HOSTS.test(url.hostname) && !/\.(?:mp3|m4a)$/i.test(url.pathname)) {
      const html = response.ok ? await response.clone().text().catch(() => "") : "";
      const heading = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) ?? "";
      persianPages.push(`${url.hostname} ${response.status} ${url.searchParams.has("s") ? "search" : decodeURIComponent(url.pathname).slice(0, 80)} ${heading}`);
    }
    return response;
  };
  const dir = await mkdtemp(join(root, ".arena-music-masters-bench-"));
  const events = [];
  for (const level of ["log", "info", "warn", "error"]) {
    console[level] = (...args) => events.push(args.map(String).join(" ").slice(0, 1500));
  }
  const requireFromRoot = createRequire(join(root, "package.json"));
  const load = (name) => import(pathToFileURL(requireFromRoot.resolve(name)).href);
  const [{ PGlite }, { drizzle }, { getTableConfig }, { Bot }] = await Promise.all([
    load("@electric-sql/pglite"), load("drizzle-orm/pglite"), load("drizzle-orm/pg-core"), load("grammy"),
  ]);
  const m = await bundle(root, dir, ["lib/music/handler"], [
    `export { setDbForTests } from ${JSON.stringify(join(root, "lib/db"))};`,
    `export { runFfprobeJson } from ${JSON.stringify(join(root, "lib/ffmpeg"))};`,
    `export * as schema from ${JSON.stringify(join(root, "lib/schema"))};`,
  ]);
  const pg = new PGlite();
  for (const table of [m.schema.cache, m.schema.musicCache, m.schema.admins, m.schema.operationalErrors]) {
    const { name, columns } = getTableConfig(table);
    await pg.exec(`CREATE TABLE ${name} (${columns.map((column) => [
      `"${column.name}"`, column.getSQLType(), column.primary && "PRIMARY KEY", column.isUnique && "UNIQUE",
      column.hasDefault && column.getSQLType().startsWith("timestamp") && "DEFAULT now()",
      typeof column.default === "number" && `DEFAULT ${column.default}`,
    ].filter(Boolean).join(" ")).join(", ")})`);
  }
  // مثل production: migration 0004 اجرا نشده و MASTER_STORE_* هم نیست
  m.setDbForTests(drizzle(pg));

  let song = null;
  const bot = new Bot("1:TEST", { botInfo: { id: 1, is_bot: true, first_name: "b", username: "b_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } });
  bot.api.config.use(async (_prev, method, payload) => {
    const current = song;
    const id = 100 + ++current.calls;
    const message = { message_id: id, date: 0, chat: { id: current.user, type: "private" } };
    const text = payload.caption ?? payload.text;
    if (text) current.texts.push(String(text));
    // وقتی فایل فرستاده نشود، لینکِ دکمه می‌گوید یوتیوب کدام ویدیو را داده بود
    current.links.push(...(payload.reply_markup?.inline_keyboard ?? []).flat().flatMap((button) => button.url ?? []));
    if (method === "deleteMessage") current.deleted.push(payload.message_id);
    if (method === "sendAudio") {
      let bytes;
      if (typeof payload.audio === "string") {
        // تلگرام هم وقتی URL بگیرد خودش دانلود می‌کند
        const response = await fetch(payload.audio, { signal: AbortSignal.timeout(20_000) });
        if (!response.ok) return { ok: false, error_code: 400, description: "Bad Request: failed to get HTTP URL content" };
        bytes = Buffer.from(await response.arrayBuffer());
      } else {
        bytes = await collect(await payload.audio.toRaw());
      }
      const readyMs = Date.now() - current.startedAt;
      current.pickedAt = picked.at(-1) ?? null;
      const ext = (payload.audio?.filename?.match(/\.([a-z0-9]+)$/i)?.[1] ?? "mp3").toLowerCase();
      const file = join(outDir, `${current.key}-${id}.${ext}`);
      await writeFile(file, bytes);
      const probe = await m.runFfprobeJson(file, { timeoutMs: 15_000 }).then(({ json }) => json, () => null);
      const duration = Math.round(Number(probe?.format?.duration) || payload.duration || 0);
      current.audios.push({ id, file, readyMs, duration, title: payload.title ?? null, performer: payload.performer ?? null });
      message.audio = { file_id: `f${id}`, file_unique_id: `u${id}`, duration, file_size: bytes.length };
    }
    return { ok: true, result: message };
  });
  m.registerMusic(bot);
  bot.on("message:text", m.handleMusicText);
  let updateId = 0;

  process.on("message", async ({ key, query, reset }) => {
    if (reset) {
      await pg.exec("DELETE FROM music_cache; DELETE FROM cache WHERE key LIKE 'music_q:%'");
      return process.send({ reset: true });
    }
    events.length = 0;
    searches.length = picked.length = persianPages.length = 0;
    seen.clear();
    soundcloudItems.clear();
    const user = 1000 + ++updateId;
    song = { key, user, calls: 0, texts: [], links: [], deleted: [], audios: [], startedAt: Date.now() };
    const current = song;
    let error = null;
    try {
      await bot.handleUpdate({ update_id: updateId, message: { message_id: updateId, date: 0, chat: { id: user, type: "private" }, from: { id: user, is_bot: false, first_name: "u" }, text: query } });
    } catch (caught) {
      error = String(caught?.stack ?? caught).slice(0, 600);
    }
    const audio = current.audios.filter((item) => !current.deleted.includes(item.id)).at(-1) ?? null;
    const all = events.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    const summary = all.filter((event) => event.event === "music_request_summary").at(-1);
    // کار رهاشدهٔ درخواست قبلی (بعد از timeout) هنوز لاگ می‌نویسد؛ فقط رویدادهای همین درخواست
    const parsed = summary ? all.filter((event) => event.correlationId === summary.correlationId) : all;
    process.send({
      key, audio, error, delivered: audio ? current.pickedAt : null, searches: [...searches], picked: [...picked], seen: [...new Set(seen.values())].slice(0, 45), soundcloudItems: [...soundcloudItems.values()], persianPages: persianPages.slice(0, 40), totalMs: Date.now() - current.startedAt, texts: current.texts, links: [...new Set(current.links)],
      source: summary?.delivery?.source ?? parsed.filter((event) => event.event === "music_delivery" && event.status === "success").at(-1)?.source ?? null,
      claim: current.texts.flatMap((text) => text.match(/Quality ?: ?([^\n<]+)/)?.[1] ?? []).at(-1) ?? null,
      trace: parsed.filter((event) => event.status !== "started").map((event) => [
        event.stage, event.status, event.source ?? event.provider ?? "", event.failureReason ?? "", event.elapsedMs ?? "",
        /^(?:provider_resolution|quality_probe|persian_|youtube_search|source_mp3)/.test(event.stage) ? details(event) : "",
      ].join("|")),
      otherLogs: events.filter((line) => !line.startsWith("{")).slice(0, 15).map((line) => line.slice(0, 200)),
    });
  });
  process.send({ ready: true });
  process.on("disconnect", () => rm(dir, { recursive: true, force: true }).finally(() => process.exit(0)));
}

// ───────────────────────── فرایند اصلی ─────────────────────────
async function measure(m, file) {
  const buf = await readFile(file);
  const ext = file.match(/\.([a-z0-9]+)$/)[1];
  const { json } = await m.runFfprobeJson(file, { timeoutMs: 15_000 });
  const stream = json.streams?.find((item) => item.codec_type === "audio");
  const scan = ext === "mp3" ? m.scanMp3Frames(buf) : null;
  const duration = Number(json.format?.duration) || 0;
  const start = Math.max(0, (duration - 90) / 2);
  const rate = Number(stream?.sample_rate) || 44_100;
  const { stdout } = await m.runFfmpeg(["-ss", start.toFixed(2), "-t", "90", "-i", file, "-map", "0:a:0", "-ac", "2", "-ar", String(rate), "-f", "s16le", "-"], { timeoutMs: 30_000 });
  const pcm = new Int16Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length - (stdout.length % 4)));
  const spectrum = m.analyzeSpectrum(pcm, rate);
  const quality = await m.measureFinalAudio(buf, ext);
  // شاهد مستقل برای «آهنگ درست»: شازم روی سه بخش جدا از فایل
  const heard = [];
  for (const at of [0.25, 0.45, 0.7]) {
    const clip = await m.runFfmpeg(["-ss", (duration * at).toFixed(2), "-t", "14", "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", "44100", "-f", "wav", "-"], { timeoutMs: 30_000 });
    const hit = await m.identifyWithShazam(clip.stdout, { filenameHint: "clip.wav" }).catch(() => null);
    heard.push(hit ? `${hit.artist} - ${hit.title}` : null);
  }
  return {
    codec: stream?.codec_name ?? null, sampleRate: rate, bytes: buf.length, duration: Math.round(duration),
    kbps: scan?.kbps ?? (Math.round(Number(stream?.bit_rate ?? json.format?.bit_rate) / 1000) || null),
    cbr: scan ? scan.constantBitrate : null, origin: quality?.origin ?? null,
    cutoffHz: spectrum.cutoffHz, verdict: spectrum.verdict, highBandDb: spectrum.highBandDb,
    shazam: heard, sha: createHash("sha256").update(buf).digest("hex").slice(0, 12),
  };
}

async function main() {
  const arg = (name, fallback) => { const i = process.argv.lastIndexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
  const roots = { old: resolve(arg("old")), new: resolve(arg("new")) };
  const out = resolve(arg("out", "bench-out"));
  const versions = arg("versions", "old,new").split(",");
  const only = arg("only", "").split(",").filter(Boolean).map(Number);
  const [shard, shards] = arg("shard", "1/1").split("/").map(Number);
  const gapMs = Number(arg("gap", 0)) * 1000;
  const songs = SONGS.map(([group, query], i) => ({ index: i + 1, group, query }))
    .filter((song) => !only.length || only.includes(song.index))
    .filter((song) => arg("group", song.group) === song.group)
    .filter((_, i) => i % shards === shard - 1);
  await mkdir(join(out, "audio"), { recursive: true });
  process.chdir(roots.new); // ffprobe از cwd پیدا می‌شود
  const toolDir = await mkdtemp(join(roots.new, ".arena-music-masters-bench-"));
  const tool = await bundle(roots.new, toolDir, ["lib/music/deliveredQuality", "lib/music/spectral", "lib/ffmpeg", "lib/music/shazam"]);

  const workers = {};
  const start = (name) => new Promise((ready, fail) => {
    const worker = fork(fileURLToPath(import.meta.url), ["--child", roots[name], join(out, "audio"), arg("no-persian", "")], { cwd: roots[name] });
    worker.on("message", (message) => message.ready && ready(worker));
    worker.on("exit", (code) => fail(new Error(`${name} worker exited (${code})`)));
    workers[name] = worker;
  });
  const ask = (name, message) => new Promise((done) => {
    const worker = workers[name];
    const finish = (value) => { clearTimeout(timer); worker.off("message", finish); done(value); };
    const timer = setTimeout(async () => {
      worker.off("message", finish);
      worker.removeAllListeners("exit");
      worker.kill("SIGKILL");
      await start(name);
      done({ key: message.key, audio: null, error: "bench timeout", totalMs: SONG_TIMEOUT_MS, texts: [], trace: [] });
    }, SONG_TIMEOUT_MS);
    worker.on("message", finish);
    worker.send(message);
  });
  await Promise.all(versions.map(start));

  const results = [];
  for (let pass = 1; pass <= Number(arg("passes", 2)); pass++) {
    for (const name of versions) await ask(name, { reset: true });
    for (const { index, group, query } of songs) {
      if (gapMs && results.length) await new Promise((done) => setTimeout(done, gapMs));
      // نوبت‌ها یکی‌درمیان عوض می‌شود تا هیچ نسخه‌ای همیشه از کش سرورهای مبدأ سود نبرد
      for (const name of (index + pass) % 2 ? versions : versions.toReversed()) {
        const result = await ask(name, { key: `p${pass}-${index}-${name}`, query });
        const measured = result.audio ? await measure(tool, result.audio.file).catch((error) => ({ measureError: String(error).slice(0, 300) })) : null;
        results.push({ pass, index, group, query, version: name, ...result, measured });
        console.log(`p${pass} #${index} ${name.padEnd(3)} ${query} → ${result.audio
          ? `${result.source} ${measured?.codec} ${measured?.kbps}k cutoff=${measured?.cutoffHz} ${(result.audio.readyMs / 1000).toFixed(1)}s | ${result.delivered} | ${measured?.shazam}`
          : `NOT DELIVERED ${(result.totalMs / 1000).toFixed(1)}s ${result.error ?? result.texts.at(-1)?.slice(0, 80)}`}`);
        if (result.audio) await rm(result.audio.file, { force: true });
        await writeFile(join(out, "results.json"), JSON.stringify(results));
      }
    }
  }
  for (const worker of Object.values(workers)) { worker.removeAllListeners("exit"); worker.disconnect(); }
  await rm(toolDir, { recursive: true, force: true });
}

if (process.argv[2] === "--child") await child(process.argv[3], process.argv[4], Boolean(process.argv[5]));
else { await main(); process.exit(0); }
