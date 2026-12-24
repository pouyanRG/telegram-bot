/** موقت: برای هر نتیجهٔ پذیرفته‌شدهٔ ساندکلاد، شزم در سه تکه چه می‌شنود (با جای تکه در ضبط مرجع). */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  let hit = await m.searchSoundCloudMp3(track, query).catch((e) => (console.log(String(e)), null));
  for (let i = 0; hit && i < 4; i++) {
    const row = { query, i, as: `${hit.artist} - ${hit.title}`, sec: hit.durationSec, match: `${hit.match.basis}${hit.match.confidence}` };
    try {
      const t0 = Date.now();
      const audio = await download(hit.mp3Url);
      row.downloadMs = Date.now() - t0;
      await pause(7_000);
      for (const mode of ["all", "early"]) {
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
// آخر کار عمداً از سقف می‌گذرد تا معلوم شود شزم سقف را چطور اعلام می‌کند
{
  const file = join(dir, "noise.wav");
  await m.runFfmpeg(["-f", "lavfi", "-i", "anoisesrc=d=60:c=pink", file], { timeoutMs: 30_000 });
  const { readFile } = await import("node:fs/promises");
  const noise = await readFile(file);
  answers = [];
  for (let i = 0; i < 20; i++) await m.listenToAudio(noise, { durationSec: 60, timeoutMs: 15_000 });
  out.push({ query: "limit", i: 0, as: answers.join(" "), sec: 60, match: "" });
}
await writeFile("probe.json", JSON.stringify(out));
await rm(dir, { recursive: true, force: true });
process.exit(0);
