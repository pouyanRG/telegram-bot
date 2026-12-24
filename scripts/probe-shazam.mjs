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
  "محسن چاوشی": ["Mohsen Chavoshi", "Kojaei"], "مهستی": ["Mahasti", "Nameh"], "اندی": ["Andy", "Khoshgela"], "منصور": ["Mansour", "Divooneh"], "امید": ["Omid", "Saghare Hasti"], "بهنام بانی": ["Behnam Bani", "Ghorse Ghamar"],
  "محمد علیزاده": ["Mohammad Alizadeh", "Joz To"], "فرزاد فرزین": ["Farzad Farzin", "Shock"], "یاس": ["Yas", "Sefareshi"], "سیروان خسروی": ["Sirvan Khosravi", "Ghabe Akse Khali"], "ابی": ["Ebi", "Pooste Shir"],
  "داریوش": ["Dariush", "Cheshme Man"], "ستار": ["Sattar", "Shazdeh Khanoom"], "عارف": ["Aref", "Soltane Ghalbha"], "احسان خواجه امیری": ["Ehsan Khajehamiri", "Salame Akhar"], "روزبه بمانی": ["Roozbeh Bemani", "Koja Bayad Beram"],
};
const SONGS = {
  disputed: [["Queen", "Bohemian Rhapsody", 355], ["Arctic Monkeys", "Do I Wanna Know?", 272], ["Taylor Swift", "Shake It Off", 219], ["Billie Eilish", "bad guy", 194], ["Imagine Dragons", "Believer", 204],
    ["Metallica", "Nothing Else Matters", 388], ["Hozier", "Take Me To Church", 242], ["Dua Lipa", "Levitating", 204], ["Michael Jackson", "Billie Jean", 294], ["Eminem", "Lose Yourself", 326],
    ["Ed Sheeran", "Shape of You", 234], ["Bruno Mars", "Just The Way You Are", 221], ["Linkin Park", "Numb", 187], ["Nirvana", "Smells Like Teen Spirit", 301]],
  a: [["Eagles", "Hotel California", 391], ["Radiohead", "Creep", 239], ["Oasis", "Wonderwall", 259], ["Linkin Park", "In The End", 217], ["Eminem", "Without Me", 290], ["Rihanna", "Umbrella", 276],
    ["Lady Gaga", "Bad Romance", 295], ["Katy Perry", "Firework", 228], ["Maroon 5", "Sugar", 235], ["OneRepublic", "Counting Stars", 257], ["Passenger", "Let Her Go", 253], ["Lewis Capaldi", "Someone You Loved", 182],
    ["John Legend", "All of Me", 270], ["The Weeknd", "Starboy", 230], ["Harry Styles", "As It Was", 167], ["Miley Cyrus", "Flowers", 200]],
  b: [["Avicii", "Wake Me Up", 247], ["Coldplay", "Yellow", 267], ["Adele", "Rolling in the Deep", 228], ["Adele", "Someone Like You", 285], ["ABBA", "Dancing Queen", 231], ["Toto", "Africa", 295],
    ["a-ha", "Take On Me", 225], ["Bee Gees", "Stayin Alive", 285], ["Evanescence", "Bring Me To Life", 235], ["Red Hot Chili Peppers", "Californication", 329], ["The Cranberries", "Zombie", 306],
    ["Stromae", "Alors on danse", 208], ["Modern Talking", "Cheri Cheri Lady", 225], ["Sam Smith", "Stay With Me", 172], ["Scorpions", "Wind of Change", 312], ["Bon Jovi", "It's My Life", 224]],
  iranian: [["محسن چاوشی", "کجایی"], ["مهستی", "نامه"], ["اندی", "خوشگلا باید برقصن"], ["منصور", "دیوونه"], ["امید", "ساغر هستی"], ["علی یاسینی", "دیوار"], ["گرشا رضایی", "دریا دریا"], ["بهنام بانی", "قرص قمر"],
    ["محمد علیزاده", "جز تو"], ["فرزاد فرزین", "شوک"], ["علیرضا طلیسچی", "دوست دارم"], ["زانیار خسروی", "پرواز"], ["یاس", "سفارشی"], ["سیروان خسروی", "قاب عکس خالی"], ["ابی", "پوست شیر"], ["داریوش", "چشم من"],
    ["ستار", "شازده خانوم"], ["عارف", "سلطان قلبها"], ["احسان خواجه امیری", "سلام آخر"], ["روزبه بمانی", "کجا باید برم"]],
}[group];
const out = [];
// ---------- مرجع حقیقت: پیش‌نمایش ۳۰ ثانیه‌ایِ نسخهٔ رسمی در دیزر، با اثرانگشت کروماپرینت ----------
const get = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error(`http ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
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
  const { results = [] } = await fetch(`https://itunes.apple.com/search?entity=song&limit=50&country=US&term=${encodeURIComponent(`${artist} ${title}`)}`, { signal: AbortSignal.timeout(15_000) }).then((r) => r.json()).catch(() => ({}));
  let apple = 0;
  for (const t of results) {
    if (!t.previewUrl || !plain(t.artistName ?? "").includes(plain(artist)) || !plain(t.trackName ?? "").startsWith(plain(title)) || apple >= 2) continue;
    if (/karaoke|remix|live|cover|instrumental|acoustic|sped|slowed|demo|mix\b/i.test(`${t.trackName} ${t.collectionName}`)) continue;
    apple++;
    found.push({ id: `apple${t.trackId}`, preview: t.previewUrl, duration: Math.round(t.trackTimeMillis / 1000), title: `${t.trackName} (apple)`, artist: { name: t.artistName } });
  }
  const files = await Promise.all(found.map(async (t) => {
    const file = join(dir, `preview-${t.id}.bin`);
    const body = await get(t.preview).catch(() => null);
    if (!body?.length) return null;
    await writeFile(file, body);
    return { file, sec: t.duration, title: `${t.artist.name} - ${t.title}` };
  }));
  return files.filter(Boolean);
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
      const fingerprint = await print(preview.file, filter).catch(() => null);
      if (!fingerprint || fingerprint.length < 100) continue;
      // تکه‌های حدود ۱۰ ثانیه‌ای هم، برای وقتی که اول یا وسط آهنگ در فایل بریده شده
      const size = Math.floor(fingerprint.length / 3);
      for (const [name, part] of [["30s", fingerprint], ...[0, 1, 2].map((k) => [`10s#${k}`, fingerprint.slice(k * size, (k + 1) * size)])]) {
        const found = distance(part, whole);
        const target = name === "30s" ? "full" : "piece";
        if (!best?.[target] || found.error < best[target].error) best = { ...best, [target]: { ...found, error: +found.error.toFixed(3), speed: +speed.toFixed(3), pitch, of: `${preview.title} ${preview.sec}s` } };
      }
    }
  }
  return best;
}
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
      await pause(8_000);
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
