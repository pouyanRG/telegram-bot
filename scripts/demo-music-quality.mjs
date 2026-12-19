/**
 * دموی واقعی مسیر پردازش موزیک: فایل صوتی شبیه‌سازی‌شده از همان کد
 * واقعی lib/music/handler.ts عبور داده می‌شود، خروجی ffprobe واقعی گرفته می‌شود.
 * (دانلود آهنگ آنلاین در sandbox ممکن نیست — فقط github/npm/pypi باز است)
 */
import { build } from "esbuild";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = process.cwd();
const dir = mkdtempSync(join(root, ".demo-music-"));
const entry = join(dir, "entry.ts");

// باندل همان کد واقعی handler (transcode + ID3 tagging)
writeFileSync(
  entry,
  `export { transcodeWebmToM4a, applyId3v2ToMp3Buffer, setHandlerFfmpegForTests } from ${JSON.stringify(join(root, "lib/music/handler"))};
   export { setFfmpegBinariesForTests } from ${JSON.stringify(join(root, "lib/ffmpeg"))};`,
  "utf8"
);

const out = join(dir, "bundle.mjs");
await build({
  entryPoints: [entry],
  bundle: true,
  outfile: out,
  format: "esm",
  platform: "node",
  target: "node22",
  absWorkingDir: root,
  plugins: [
    {
      name: "external-deps",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          if (args.path.startsWith("@/")) {
            const resolved = join(root, args.path.slice(2)).replace(/\.ts$/, "");
            return { path: existsSync(resolved) ? resolved : `${resolved}.ts` };
          }
          if (args.path.startsWith("node:")) return;
          if (!args.path.startsWith(".") && !args.path.startsWith("/")) {
            return { path: args.path, external: true };
          }
        });
      },
    },
  ],
});

const m = await import(out);
const ffmpeg = require("@ffmpeg-installer/ffmpeg").path;
const ffprobe = require("@ffprobe-installer/ffprobe").path;
m.setFfmpegBinariesForTests({ ffmpeg, ffprobe });

const probe = (path) =>
  JSON.parse(
    execFileSync(
      ffprobe,
      ["-v", "error", "-show_entries",
       "format=format_name,bit_rate,duration:stream=codec_name,sample_rate,channels,bit_rate",
       "-of", "json", path],
      { encoding: "utf8" }
    )
  );

// ===== سناریو ۱: منبع webm/opus (شبیه Piped / YouTube-Music / SoundCloud HLS) =====
const src1 = join(dir, "source_ytmusic.webm");
execFileSync(ffmpeg, [
  "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=10",
  "-c:a", "libopus", "-b:a", "160k", "-ar", "48000", src1,
], { stdio: "pipe" });

console.log("=== 1) SOURCE (simulated Piped/YouTube-Music opus stream) ===");
console.log(JSON.stringify(probe(src1), null, 2));

const m4a = await m.transcodeWebmToM4a(require("node:fs").readFileSync(src1), "webm");
if (!m4a) throw new Error("transcode failed");
const out1 = join(dir, "delivered.m4a");
writeFileSync(out1, m4a);
console.log("=== 1) AFTER transcodeWebmToM4a (what the user receives) ===");
console.log(JSON.stringify(probe(out1), null, 2));

// ===== سناریو ۲: منبع mp3 128k (شبیه SoundCloud progressive / SaveTube 128) =====
const src2 = join(dir, "source_sc.mp3");
execFileSync(ffmpeg, [
  "-y", "-f", "lavfi", "-i", "sine=frequency=330:duration=10",
  "-c:a", "libmp3lame", "-b:a", "128k", "-ar", "44100", src2,
], { stdio: "pipe" });
console.log("=== 2) SOURCE (simulated SoundCloud progressive mp3) ===");
console.log(JSON.stringify(probe(src2), null, 2));

const tagged = m.applyId3v2ToMp3Buffer(require("node:fs").readFileSync(src2), {
  title: "Demo Track",
  artist: "Demo Artist",
});
const out2 = join(dir, "delivered.mp3");
writeFileSync(out2, tagged);
console.log("=== 2) AFTER applyId3v2ToMp3Buffer (ID3 tag only, no re-encode) ===");
console.log(JSON.stringify(probe(out2), null, 2));

// مقایسه هش استریم صوتی قبل/بعد تگ‌گذاری (آیا بیت‌ریت عوض شده؟)
const hashes = (p) =>
  JSON.parse(execFileSync(ffprobe, ["-v", "error", "-select_streams", "a:0",
    "-show_packets", "-show_data_hash", "sha256",
    "-show_entries", "packet=data_hash", "-of", "json", p], { encoding: "utf8" }))
    .packets.map((x) => x.data_hash);
const h1 = hashes(src2), h2 = hashes(out2);
console.log("=== 2) audio packet hashes identical after tagging?",
  h1.length === h2.length && h1.every((v, i) => v === h2[i]), "===");

rmSync(dir, { recursive: true, force: true });
