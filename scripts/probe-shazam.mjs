/** موقت: برای هر نتیجهٔ پذیرفته‌شدهٔ ساندکلاد، شزم در سه تکه چه می‌شنود (با جای تکه در ضبط مرجع). */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import https from "node:https";
import { pathToFileURL } from "node:url";

const root = resolve(".");
const dir = await mkdtemp(join(root, ".arena-music-masters-bench-"));
await writeFile(join(dir, "entry.ts"), ["lib/music/providers", "lib/music/shazam", "lib/music/songMatch", "lib/ffmpeg"].map((f) => `export * from ${JSON.stringify(join(root, f))};`).join("\n"));
await createRequire(join(root, "package.json"))("esbuild").build({ entryPoints: [join(dir, "entry.ts")], outfile: join(dir, "entry.mjs"), bundle: true, packages: "external", platform: "node", format: "esm", logLevel: "error", tsconfig: join(root, "tsconfig.json") });
const m = await import(pathToFileURL(join(dir, "entry.mjs")).href);
console.info = console.warn = () => {};
let answers = [];
const request = https.request;
https.request = (...args) => {
  const sent = request.apply(https, args);
  if (String(args[0]?.hostname ?? args[0]).includes("shazam")) sent.on("response", (r) => answers.push(`${r.statusCode}/${r.headers["content-length"] ?? "?"}${r.headers["retry-after"] ? ` retry ${r.headers["retry-after"]}` : ""}`));
  return sent;
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const [, , group] = process.argv;
const LATIN = {
  "محسن یگانه": ["Mohsen Yeganeh", "Behet Ghol Midam"], "شادمهر عقیلی": ["Shadmehr Aghili", "Taghdir"], "معین": ["Moein", "Kaabeh"], "هایده": ["Hayedeh", "Soghati"],
  "ابی": ["Ebi", "Pooste Shir"], "گوگوش": ["Googoosh", "Pol"], "داریوش": ["Dariush", "Cheshme Man"], "محسن چاوشی": ["Mohsen Chavoshi", "Sange Saboor"],
  "سیروان خسروی": ["Sirvan Khosravi", "Ghabe Akse Khali"], "همایون شجریان": ["Homayoun Shajarian", "Chera Rafti"], "محمدرضا شجریان": ["Mohammad Reza Shajarian", "Morghe Sahar"],
  "هیچکس": ["Hichkas", "Ekhtelaf"], "آرون افشار": ["Aron Afshar", "Shabe Royaei"], "ماکان بند": ["Macan Band", "Har Bar In Daro"], "حامد همایون": ["Hamed Homayoun", "Chatre Khis"],
};
const SONGS = {
  foreign: [["Adele", "Hello", 296], ["The Weeknd", "Blinding Lights", 200], ["Ed Sheeran", "Shape of You", 234], ["Billie Eilish", "bad guy", 194], ["Queen", "Bohemian Rhapsody", 355],
    ["Eminem", "Lose Yourself", 326], ["Coldplay", "Viva La Vida", 242], ["Nirvana", "Smells Like Teen Spirit", 301], ["Michael Jackson", "Billie Jean", 294], ["Imagine Dragons", "Believer", 204],
    ["Dua Lipa", "Levitating", 204], ["Daft Punk", "Get Lucky ft. Pharrell Williams, Nile Rodgers", 248], ["Arctic Monkeys", "Do I Wanna Know?", 272], ["Hozier", "Take Me To Church", 242], ["Metallica", "Nothing Else Matters", 388],
    ["Taylor Swift", "Shake It Off", 219], ["Bruno Mars", "Just The Way You Are", 221], ["Linkin Park", "Numb", 187], ["Sia", "Chandelier", 216], ["Rihanna", "Diamonds", 225]],
  iranian: [["محسن یگانه", "بهت قول میدم"], ["شادمهر عقیلی", "تقدیر"], ["معین", "کعبه"], ["هایده", "سوغاتی"], ["ابی", "پوست شیر"], ["گوگوش", "پل"], ["داریوش", "چشم من"], ["محسن چاوشی", "سنگ صبور"],
    ["سیروان خسروی", "قاب عکس خالی"], ["همایون شجریان", "چرا رفتی"], ["محمدرضا شجریان", "مرغ سحر"], ["هیچکس", "اختلاف"], ["آرون افشار", "شب رویایی"], ["ماکان بند", "هر بار این درو"], ["حامد همایون", "چتر خیس"],
    ["سیاوش قمیشی", "پرنده"], ["مهدی احمدوند", "بی تفاوت"], ["بابک جهانبخش", "زیبای بی تاب"], ["رضا صادقی", "وایسا دنیا"], ["آرش", "برو برو"]],
}[group];
const out = [];
// ---------- مرجع حقیقت: پیش‌نمایش ۳۰ ثانیه‌ایِ نسخهٔ رسمی در دیزر، با اثرانگشت کروماپرینت ----------
const glue = await import("rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.js");
const { instance } = await WebAssembly.instantiate(await readFile(join(root, "node_modules/rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.wasm")), { "./rusty_chromaprint_wasm_bg.js": glue });
glue.__wbg_set_wasm(instance.exports);
instance.exports.__wbindgen_start();
async function print(file, filter = []) {
  const { stdout } = await m.runFfmpeg(["-i", file, "-map", "0:a:0", ...filter, "-ac", "1", "-ar", "11025", "-f", "s16le", "-"], { timeoutMs: 60_000 });
  const samples = new Int16Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length - (stdout.length % 2)));
  const result = glue.fingerprintFromSamples(11025, 1, samples);
  return Uint32Array.from(result.raw);
}
const bits = (x) => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; };
/** کمترین نسبت بیت‌های متفاوت؛ نزدیک صفر یعنی همان ضبط، حدود ۰٫۴ به بالا یعنی ضبط دیگر */
function distance(part, whole) {
  let best = { error: 1, atSec: 0 };
  for (let at = 0; at + part.length <= whole.length; at++) {
    let wrong = 0;
    for (let i = 0; i < part.length; i++) wrong += bits(part[i] ^ whole[at + i]);
    const error = wrong / (32 * part.length);
    if (error < best.error) best = { error, atSec: Math.round(at * 0.1238) };
  }
  return best;
}
async function officialPreviews(artist, title) {
  const plain = (text) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "");
  const found = [];
  for (const q of [`artist:"${artist}" track:"${title}"`, `${artist} ${title}`]) {
    const { data = [] } = await fetch(`https://api.deezer.com/search?limit=50&q=${encodeURIComponent(q)}`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).catch(() => ({}));
    for (const t of data) {
      if (!t.preview || !plain(t.artist?.name ?? "").includes(plain(artist)) || !plain(t.title).startsWith(plain(title))) continue;
      if (/karaoke|remix|live|cover|instrumental|acoustic|sped|slowed|demo|mix\b/i.test(t.title)) continue;
      if (found.some((f) => Math.abs(f.duration - t.duration) <= 2) || found.length >= 3) continue;
      found.push(t);
    }
  }
  return Promise.all(found.map(async (t) => {
    const file = join(dir, `preview-${t.id}.mp3`);
    await writeFile(file, Buffer.from(await fetch(t.preview).then((r) => r.arrayBuffer())));
    return { file, sec: t.duration, title: `${t.artist.name} - ${t.title}` };
  }));
}
async function truth(previews, audio, fileSec) {
  const file = join(dir, "whole.bin");
  await writeFile(file, audio);
  const whole = await print(file);
  let best = null;
  for (const preview of previews) {
    const guess = preview.sec / fileSec;
    const speeds = new Set([1, guess, ...Array.from({ length: 13 }, (_, i) => 0.94 + i * 0.015)]);
    for (const speed of speeds) for (const pitch of speed === 1 ? ["same"] : ["moves", "kept"]) {
      const filter = speed === 1 ? [] : pitch === "moves" ? ["-af", `aresample=44100,asetrate=${Math.round(44100 * speed)}`] : ["-af", `atempo=${speed}`];
      const found = distance(await print(preview.file, filter), whole);
      if (!best || found.error < best.error) best = { ...found, speed: +speed.toFixed(3), pitch, of: `${preview.title} ${preview.sec}s` };
    }
  }
  return best && { ...best, error: +best.error.toFixed(3) };
}
const get = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error(`http ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
async function download(url) {
  const body = await get(url);
  if (!body.subarray(0, 7).toString().startsWith("#EXTM3U")) return body;
  const text = body.toString();
  const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(text)?.[1];
  const parts = [...(init ? [init] : []), ...text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))].map((l) => new URL(l, url).href);
  const buffers = [];
  for (let i = 0; i < parts.length; i += 8) buffers.push(...await Promise.all(parts.slice(i, i + 8).map(get)));
  return Buffer.concat(buffers);
}
for (const [artist, title, durationSec] of SONGS) {
  const query = `${artist} ${title.replace(/ ft\..*/, "")}`;
  const track = { artist, title, durationSec, identifiedBy: "youtube" };
  const target = m.buildSongTarget(track, query);
  const previews = await officialPreviews(...(LATIN[artist] ?? [artist, title.replace(/ ft\..*/, "")])).catch((e) => (console.log("deezer", String(e)), []));
  let hit = await m.searchSoundCloudMp3(track, query).catch((e) => (console.log(String(e)), null));
  for (let i = 0; hit && i < 4; i++) {
    const row = { query, track, previews: previews.map((p) => `${p.title} ${p.sec}s`), i, as: `${hit.artist} - ${hit.title}`, sec: hit.durationSec, match: `${hit.match.basis}${hit.match.confidence}` };
    try {
      const t0 = Date.now();
      const audio = await download(hit.mp3Url);
      row.downloadMs = Date.now() - t0;
      row.truth = await truth(previews, audio, hit.durationSec).catch((e) => ({ failed: String(e).slice(0, 150) }));
      await pause(9_000);
      for (const mode of ["all"]) {
        answers = [];
        const t1 = Date.now();
        const heard = await m.listenToAudio(audio, { durationSec: hit.durationSec, timeoutMs: 15_000, ...(mode === "early" && { enough: (h) => m.judgeHeard(target, h).verdict === "same" }) });
        (row.passes ??= []).push({ http: answers.join(" "), ms: Date.now() - t1, verdict: m.judgeHeard(target, heard).verdict, heard: heard.sort((a, b) => a.atSec - b.atSec).map((h) => `${h.atSec}→${h.offsetSec?.toFixed(1)} ${h.artist} - ${h.title}`) });
      }
    } catch (error) { row.error = String(error).slice(0, 200); }
    console.log(JSON.stringify(row));
    out.push(row);
    hit = await hit.next?.().catch(() => null);
  }
}
await writeFile("probe.json", JSON.stringify(out));
await rm(dir, { recursive: true, force: true });
process.exit(0);
