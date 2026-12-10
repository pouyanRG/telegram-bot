/**
 * مقایسهٔ سرعت نسخهٔ قبلی و جدید روی همان فایل‌های آزمایشی.
 * هر دو حالت در یک پروسه و با pin شدن روی یک هستهٔ CPU اجرا می‌شوند،
 * بنابراین اعداد قابل مقایسه‌اند (هر دو معادل «یک vCPU»).
 *
 *   npm run bench:media                # ۳ تکرار، median (روی یک هسته)
 *   node scripts/bench-media.mjs --runs 5
 *   BENCH_CPU=0 node scripts/bench-media.mjs
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const CPU = process.env.BENCH_CPU ?? "0";
const UNPINNED = process.argv.includes("--unpinned");

// برای مقایسهٔ منصفانه، کل این پروسه (و در نتیجه همهٔ فرزندان ffmpeg) روی یک هسته قفل می‌شود
if (!UNPINNED && process.env.MEDIA_BENCH_PINNED !== "1") {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(
    "taskset",
    ["-c", CPU, process.execPath, ...process.argv.slice(1)],
    { stdio: "inherit", env: { ...process.env, MEDIA_BENCH_PINNED: "1" } }
  );
  process.exit(result.status ?? 1);
}
const RUNS = Number(process.argv[process.argv.indexOf("--runs") + 1]) || 3;
const FFMPEG = join(root, "node_modules", "@ffmpeg-installer", "linux-x64", "ffmpeg");
const FFPROBE = join(root, "node_modules", "@ffprobe-installer", "linux-x64", "ffprobe");
process.env.FFPROBE_PATH = FFPROBE;

const files = [
  "portrait-audio.mp4",
  "landscape-silent.mp4",
  "square-audio.mp4",
  "near60-audio.mp4",
  "rotated-meta.mp4",
];

const WORK = await mkdtemp(join(tmpdir(), "media-bench-"));
// باندل داخل ریشهٔ پروژه ساخته می‌شود تا پکیج‌های خارجی (FFmpeg installer) پیدا شوند
const BUILD = join(root, ".arena-media-bench");
await mkdir(BUILD, { recursive: true });
const SAMPLES = join(WORK, "samples");
await mkdir(SAMPLES, { recursive: true });

/** ساخت فایل‌های آزمایشی (یکسان برای هر دو نسخه) */
async function generateSamples() {
  const gen = (name, args) => runFfmpegCli(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args, join(SAMPLES, name)], false);
  await gen("portrait-audio.mp4", [
    "-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30:duration=20",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=20",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-shortest",
  ]);
  await gen("landscape-silent.mp4", [
    "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=20",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p",
  ]);
  await gen("square-audio.mp4", [
    "-f", "lavfi", "-i", "testsrc2=size=720x720:rate=25:duration=12",
    "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=12",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", "-ac", "1", "-shortest",
  ]);
  await gen("near60-audio.mp4", [
    "-f", "lavfi", "-i", "testsrc2=size=854x480:rate=30:duration=59",
    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100:duration=59",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "96k", "-ac", "2", "-shortest",
  ]);
  await gen("rotated-meta.mp4", [
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=10",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p",
  ]);
}

// ---------- نسخهٔ قبلی (همان آرگومان‌های HEAD) ----------
const OLD_ARGS = (input, output) => [
  "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
  "-i", input,
  "-t", "60",
  "-vf", "scale=640:640:force_original_aspect_ratio=increase,crop=640:640,setsar=1,fps=30",
  "-an",
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
  "-pix_fmt", "yuv420p", "-movflags", "+faststart",
  "-threads", "1", "-f", "mp4",
  output,
];

function runFfmpegCli(args) {
  return new Promise((resolve, reject) => {
    const startedAt = process.hrtime.bigint();
    const child = spawn(FFMPEG, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    let peakKb = 0;
    const timer = setInterval(async () => {
      try {
        const status = await readFile(`/proc/${child.pid}/status`, "utf8");
        const m = /VmHWM:\s+(\d+) kB/.exec(status);
        if (m) peakKb = Math.max(peakKb, Number(m[1]));
      } catch {}
    }, 25);
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", (e) => {
      clearInterval(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearInterval(timer);
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      if (code === 0) resolve({ ms, peakKb });
      else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-200)}`));
    });
  });
}

/** حداکثر RSS فرزندان ffmpeg همین پروسه (برای مقایسهٔ مصرف RAM) */
function childPeakWatcher() {
  let peakKb = 0;
  const timer = setInterval(async () => {
    try {
      const { readdir } = await import("node:fs/promises");
      for (const entry of await readdir("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const status = await readFile(`/proc/${entry}/status`, "utf8");
          const ppid = /^PPid:\s+(\d+)$/m.exec(status)?.[1];
          if (Number(ppid) !== process.pid) continue;
          const hwm = /VmHWM:\s+(\d+) kB/.exec(status)?.[1];
          if (hwm) peakKb = Math.max(peakKb, Number(hwm));
        } catch {}
      }
    } catch {}
  }, 40);
  return {
    stop() {
      clearInterval(timer);
      return peakKb;
    },
  };
}

async function bundleModule(entry, name) {
  const out = join(BUILD, name);
  const result = await build({
    entryPoints: [join(root, entry)],
    bundle: true, platform: "node", format: "esm", packages: "external",
    write: false, target: "node22",
  });
  const { writeFile } = await import("node:fs/promises");
  await writeFile(out, result.outputFiles[0].text);
  return import(pathToFileURL(out));
}

function probe(path) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", path]);
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.on("close", () => (out ? resolve(JSON.parse(out)) : reject(new Error("no probe"))));
  });
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
console.log(`▶ حالت: ${UNPINNED ? "بدون قفل CPU (۲ vCPU)" : "قفل‌شده روی ۱ هستهٔ CPU"}`);
console.log(`▶ ساخت فایل‌های آزمایشی در ${SAMPLES}`);
await generateSamples();
const mod = await bundleModule("lib/videoNote.ts", ".bench-video-note.mjs");
const workdir = await mkdtemp(join(WORK, "cmp-"));
const rows = [];

for (const file of files) {
  const input = join(SAMPLES, file);
  const inputInfo = await probe(input);
  const oldTimes = [];
  const newTimes = [];
  let oldPeak = 0;
  let newPeak = 0;
  let oldBytes = 0;
  let newBytes = 0;
  let newDetail = null;

  for (let i = 0; i < RUNS; i += 1) {
    // نسخهٔ قبلی
    const oldOut = join(workdir, `old-${file}`);
    await rm(oldOut, { force: true });
    const oldRun = await runFfmpegCli(OLD_ARGS(input, oldOut));
    oldTimes.push(oldRun.ms);
    oldPeak = Math.max(oldPeak, oldRun.peakKb);
    oldBytes = (await stat(oldOut)).size;

    // نسخهٔ جدید (اندازه‌گیری RSS کل پروسه در حین اجرا)
    const dir = await mkdtemp(join(workdir, "new-"));
    const startedAt = Date.now();
    const watcher = childPeakWatcher();
    const result = await mod.buildVideoNoteFromFile({
      inputPath: input,
      workDir: dir,
      deadline: mod.createDeadline(180_000),
    });
    const peak = watcher.stop();
    newTimes.push(Date.now() - startedAt);
    newPeak = Math.max(newPeak, peak);
    newBytes = result.bytes;
    newDetail = result;
    await rm(dir, { recursive: true, force: true });
  }

  const oldMs = median(oldTimes);
  const newMs = median(newTimes);
  const row = {
    file,
    inMb: +(inputInfo.format.size / 1048576).toFixed(2),
    inSec: +Number(inputInfo.format.duration).toFixed(1),
    "old ms": Math.round(oldMs),
    "new ms": Math.round(newMs),
    "%": `${(((newMs - oldMs) / oldMs) * 100).toFixed(1)}%`.replace(/^/, newMs <= oldMs ? "" : "+"),
    "old MB": +(oldBytes / 1048576).toFixed(2),
    "new MB": +(newBytes / 1048576).toFixed(2),
    "old audio": "-",
    "new audio": newDetail?.hasAudio ? "aac" : "no",
    "probe ms": Math.round(newDetail?.probeMs ?? 0),
    "ffmpeg ms": Math.round(newDetail?.ffmpegMs ?? 0),
    attempts: newDetail?.attempts,
    "old ffmpeg peak MB": +(oldPeak / 1024).toFixed(1),
    "new ffmpeg peak MB": +(newPeak / 1024).toFixed(1),
  };
  rows.push(row);
  console.log(
    `${file.padEnd(22)} in=${row.inMb}MB/${row.inSec}s  old=${String(row["old ms"]).padStart(6)}ms  new=${String(row["new ms"]).padStart(6)}ms  (${row["%"].padStart(7)})  out ${row["old MB"]}→${row["new MB"]}MB  audio - → ${row["new audio"]}  rss ${row["old ffmpeg peak MB"]}→${row["new ffmpeg peak MB"]}MB`
  );
}

console.log("\n" + JSON.stringify(rows, null, 2));
await rm(WORK, { recursive: true, force: true });
await rm(BUILD, { recursive: true, force: true });
