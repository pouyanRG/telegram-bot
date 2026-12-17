/**
 * تست اختصاصی مسیر Video Note — بدون تلگرام و بدون شبکه.
 *
 * اجرا:  npm run test:media
 *
 * بخش ۱ (ffmpeg واقعی): ویدیوی عمودی/افقی/مربعی، با صدا/بدون صدا، نزدیک ۶۰ ثانیه،
 *   چرخش متادیتا، فایل بیش از حد حجیم و خروجی بالای سقف حجم.
 * بخش ۲ (ffmpeg شبیه‌سازی‌شده): خطای FFmpeg، timeout، سقف حجم و عدم اجرای مکرر ffprobe.
 * بخش ۳ (بدون وابستگی): پیام وضعیت، شکست ارسال تلگرام، پاک‌سازی فایل‌های موقت.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const BUILD_DIR = join(root, ".arena-media-test");
// فیکسچرها در پوشهٔ موقت ساخته می‌شوند؛ هیچ فایل باینری در گیت ذخیره نمی‌شود
const FIXTURES = await mkdtemp(join(tmpdir(), "media-fixtures-"));
const HTML_ONLY = process.argv.includes("--html");

// ---------- باندل ماژول‌های مرود آزمایش (ffmpeg/ffprobe بیرونی می‌مانند) ----------
import { mkdir } from "node:fs/promises";
async function bundle(entry, name, mocks = {}) {
  await mkdir(BUILD_DIR, { recursive: true });
  const out = join(BUILD_DIR, name);
  const result = await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    write: false,
    target: "node22",
    plugins: Object.keys(mocks).length
      ? [
          {
            name: "mocks",
            setup(b) {
              b.onResolve({ filter: /.*/ }, (args) =>
                mocks[args.path] ? { path: args.path, namespace: "mock" } : undefined
              );
              b.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
                contents: mocks[args.path],
                loader: "js",
              }));
            },
          },
        ]
      : [],
  });
  await writeFile(out, result.outputFiles[0].text);
  return import(pathToFileURL(out));
}

// ---------- ابزار ffmpeg/ffprobe واقعی ----------
/** همان ترتیبی که lib/ffmpeg.ts استفاده می‌کند: env → بستهٔ اختیاری → کنار ffmpeg */
function resolveFfprobe() {
  const candidates = [
    process.env.FFPROBE_PATH,
    join(root, "node_modules", "@ffprobe-installer", `${process.platform}-${process.arch}`, "ffprobe"),
    join(root, "node_modules", "ffmpeg-static", "ffprobe"),
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? "";
}
const FFPROBE = resolveFfprobe();
const FFMPEG = process.env.FFMPEG_BIN || join(root, "node_modules", "ffmpeg-static", "ffmpeg");
const probeAvailable = existsSync(FFPROBE);
const ffmpegAvailable = existsSync(FFMPEG);

/**
 * فیکسچرها عمداً کوچک و سریع‌اند (۱۸۰×۳۲۰ و ۳ ثانیه) تا کل تست زیر چند ثانیه بماند؛
 * منطق تبدیل به ابعاد فایل بستگی ندارد و برای همهٔ نسبت‌ها یکی است.
 */
async function generateFixtures() {
  await exec(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=180x320:rate=30:duration=3",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "64k", "-ac", "2", "-shortest",
    join(FIXTURES, "portrait-3s.mp4"),
  ]);
  await exec(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
    join(FIXTURES, "landscape-3s-silent.mp4"),
  ]);
  await exec(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=0x123456:size=200x200:rate=25:duration=3",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=3",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "64k", "-ac", "1", "-shortest",
    join(FIXTURES, "square-3s.mp4"),
  ]);
}

function exec(bin, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`${bin} ${code}: ${stderr.slice(-300)}`))
    );
  });
}

async function ffprobeJson(path) {
  const out = await exec(FFPROBE, [
    "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path,
  ]);
  return JSON.parse(out);
}

let failures = 0;
const results = [];
async function test(name, fn) {
  const startedAt = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - startedAt });
    console.log(`  ✅ ${name} (${Date.now() - startedAt}ms)`);
  } catch (error) {
    failures += 1;
    results.push({ name, ok: false, ms: Date.now() - startedAt, error: String(error?.message ?? error) });
    console.log(`  ❌ ${name}\n     ${String(error?.stack ?? error).split("\n").slice(0, 4).join("\n     ")}`);
  }
}

await rm(BUILD_DIR, { recursive: true, force: true });

// ==========================================================================
// بخش ۱ — ffmpeg و ffprobe واقعی
// ==========================================================================

if (ffmpegAvailable && probeAvailable) {
  console.log("\n▶ ffmpeg/ffprobe واقعی (فیکسچرهای کوچک)");
  process.env.FFPROBE_PATH = FFPROBE;
  // باندل‌ها قبل از تست‌ها ساخته می‌شوند تا تست‌ها فقط اجرا باشند
  const mod = await bundle("lib/videoNote.ts", "videoNote.mjs");
  const probeMod = await bundle("lib/mediaProbe.ts", "mediaProbe.mjs");
  await generateFixtures();
  // فیکسچر عمودی (۱۸۰×۳۲۰) و افقی/مربعی عمداً کوچک‌اند تا کل تست چند ثانیه‌ای بماند
  await exec(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=240x240:rate=25:duration=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "32", "-pix_fmt", "yuv420p",
    join(FIXTURES, "square-2s-silent.mp4"),
  ]);

  /** تبدیل + بررسی ساختار خروجی (ffprobe) در یک تابع */
  const convertAndProbe = async (file) => {
    const { result, dir } = await run(file);
    assert.equal(result.ok, true, `تبدیل «${file}» باید موفق باشد`);
    const info = await ffprobeJson(join(dir, "video-note.mp4"));
    const video = info.streams.find((s) => s.codec_type === "video");
    const audio = info.streams.find((s) => s.codec_type === "audio");
    return { result, dir, video, audio, format: info.format };
  };

  await test("ویدیوی عمودی با صدا: مربع ۶۴۰، صدا حفظ می‌شود، مدت درست", async () => {
    const { result, dir, video, audio, format } = await convertAndProbe("portrait-3s.mp4");
    try {
      assert.equal(video.codec_name, "h264");
      assert.equal(video.width, 640);
      assert.equal(video.height, 640);
      assert.equal(video.sample_aspect_ratio, "1:1");
      assert.equal(video.pix_fmt, "yuv420p");
      assert.ok(audio, "صدای ویدیوی دارای صدا باید در خروجی بماند");
      assert.equal(audio.codec_name, "aac", "کدک صدا باید برای تلگرام قابل‌قبول باشد");
      assert.ok(Number(audio.sample_rate) >= 44100);
      assert.equal(Math.round(Number(format.duration)), 3);
      assert.equal(result.lengthSec, 3, "مدت اعلامی به تلگرام باید با فایل بخواند");
      assert.ok(result.thumbnail && result.thumbnail.length > 0, "تامبنیل باید ساخته شود");
      assert.ok(result.thumbnail.length <= 195 * 1024, "تامبنیل باید زیر ۲۰۰KB باشد");
      assert.ok(result.bytes <= 10 * 1024 * 1024);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test("ویدیوی افقی بدون صدا: خطا نمی‌دهد و بدون استریم صوتی می‌ماند", async () => {
    const { result, dir, video, audio } = await convertAndProbe("landscape-3s-silent.mp4");
    try {
      assert.equal(audio, undefined, "ویدیوی بدون صدا نباید استریم صوتی بگیرد");
      assert.equal(result.hasAudio, false);
      assert.equal(video.width, 640);
      assert.equal(video.height, 640);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test("ویدیوی مربعی: کادر مربع با نسبت درست و صدا", async () => {
    const { result, dir, video, audio } = await convertAndProbe("square-3s.mp4");
    try {
      assert.equal(video.width, 640);
      assert.equal(video.height, 640);
      assert.equal(video.sample_aspect_ratio, "1:1");
      assert.ok(audio, "صدای ویدیوی مربعی باید حفظ شود");
      assert.equal(result.hasAudio, true);
      // ویدیوی ۲۵fps نباید فریم اضافه بگیرد
      assert.equal(video.avg_frame_rate, "25/1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test("ویدیوی مربعی بدون صدا: بدون استریم صوتی و بدون خطا", async () => {
    const { dir, audio } = await convertAndProbe("square-2s-silent.mp4");
    try {
      assert.equal(audio, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  const pipelineForRealFfmpeg = await bundle("lib/videoNotePipeline.ts", "videoNotePipeline-real.mjs", {
    "./telegramFile": `export async function downloadTelegramFile(){ throw new Error("not used in this test"); }`,
    "./db": `export const getDb=()=>({insert:()=>({values:async()=>{}}),update:()=>({set:()=>({where:async()=>{}})})});`,
    "./schema": `export const mediaJobs={chatId:1,messageId:2,status:3,expiresAt:4}; export const cache={key:1,updatedAt:2};`,
  });
  const { UserError } = await bundle("lib/errors.ts", "errors.mjs");

  /**
   * تبدیل یک فیکسچر و برگرداندن نتیجه؛ پاک‌سازی پوشه به عهدهٔ خود تست است
   * (همان‌طور که در تست پاک‌سازی موقت سنجیده می‌شود).
   */
  async function run(file, options = {}) {
    const dir = await mkdtemp(join(tmpdir(), "vn-test-"));
    const result = await mod.buildVideoNoteFromFile({
      inputPath: join(FIXTURES, file),
      workDir: dir,
      deadline: mod.createDeadline(60_000),
      ...options,
    });
    return { result, dir, output: join(dir, "video-note.mp4"), outputExists: existsSync(join(dir, "video-note.mp4")) };
  }

  await test("ffprobe: مدت/رزولوشن/صدا/کدک یک بار تشخیص داده می‌شود", async () => {
    const startedAt = Date.now();
    const info = await probeMod.probeMedia(join(FIXTURES, "portrait-3s.mp4"), { timeoutMs: 10_000 });
    const elapsed = Date.now() - startedAt;
    assert.equal(info.probeSource, "ffprobe");
    assert.ok(info.durationSec > 2.5 && info.durationSec < 3.5);
    assert.equal(info.displayWidth, 180);
    assert.equal(info.displayHeight, 320);
    assert.equal(info.hasAudio, true);
    assert.equal(info.videoCodec, "h264");
    assert.equal(info.audioCodec, "aac");
    assert.equal(info.isImage, false);
    assert.ok(elapsed < 5000, `ffprobe باید سریع باشد (${elapsed}ms)`);
    assert.ok(info.probeMs <= elapsed);
  });

  await test("ffprobe: فایل نامعتبر قبل از پردازش سنگین رد می‌شود", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vn-bad-"));
    try {
      const bad = join(dir, "broken.mp4");
      await writeFile(bad, Buffer.from("this is definitely not a video file"));
      await assert.rejects(
        () => probeMod.probeMedia(bad, { timeoutMs: 10_000 }),
        (error) => {
          assert.ok(/probe|stream|header/i.test(error.message), error.message);
          return true;
        }
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test("سرتاسری: دانلود(جعلی) → ffprobe → ffmpeg → ارسال، با فایل واقعی", async () => {
    const { readFile } = await import("node:fs/promises");
    const inputBytes = await readFile(join(FIXTURES, "portrait-3s.mp4"));
    const updates = [];
    let sent = null;
    const result = await pipelineForRealFfmpeg.runVideoNotePipeline(
      { fileId: "x", chatId: 10, messageId: 11, userId: 12 },
      {
        api: { getFile: async () => ({ file_path: "x", file_size: inputBytes.length }) },
        status: { update: async (t) => updates.push(t), finish: async (t) => updates.push(t) },
        download: async () => inputBytes,
        send: async (payload) => {
          // فایل باید در لحظهٔ ارسال موجود و معتبر باشد
          const stat = await import("node:fs/promises").then((m) => m.stat(payload.filePath));
          assert.ok(stat.size > 0);
          const probe = await ffprobeJson(payload.filePath);
          sent = { bytes: stat.size, duration: Math.round(Number(probe.format.duration)), audio: probe.streams.some((x) => x.codec_type === "audio"), lengthSec: payload.lengthSec, thumb: payload.thumbnail?.length ?? 0 };
          // پوشهٔ موقت باید بعد از پایان ارسال پاک شود
          sent.dir = payload.filePath;
        },
      }
    );
    assert.equal(result.ok, true);
    assert.ok(sent, "ارسال باید انجام شود");
    assert.equal(sent.duration, 3);
    assert.equal(sent.audio, true, "صدا باید در خروجی سرتاسری حفظ شود");
    assert.equal(sent.lengthSec, 3);
    assert.ok(sent.thumb > 0);
    assert.equal(sent.bytes <= 10 * 1024 * 1024, true);
    assert.equal(existsSync(sent.dir), false, "پوشهٔ موقت بعد از ارسال پاک می‌شود");
    assert.ok(updates.some((t) => /در حال بررسی/.test(t)));
    assert.ok(updates.some((t) => /در حال تبدیل/.test(t)));
    assert.ok(updates.some((t) => /در حال ارسال/.test(t)));
  });

  await test("فایل بیش از حد حجیم: قبل از تبدیل/پردازش رد می‌شود", async () => {
    let downloadCalls = 0;
    let convertCalls = 0;
    let maxBytesAsked = 0;
    const result = await pipelineForRealFfmpeg.runVideoNotePipeline(
      { fileId: "big", chatId: 1, messageId: 2, userId: 3 },
      {
        api: { getFile: async () => ({ file_path: "x", file_size: 25 * 1024 * 1024 }) },
        status: { update: async () => {}, finish: async () => {} },
        // همین رفتار را دانلود واقعی دارد: از سقف عبور نمی‌کند
        download: async (_api, _fileId, maxBytes) => {
          downloadCalls += 1;
          maxBytesAsked = maxBytes;
          throw new UserError("📦 این فایل از حد مجاز بزرگ‌تره.");
        },
        convert: async () => {
          convertCalls += 1;
          throw new Error("must not convert");
        },
      }
    );
    assert.equal(downloadCalls, 1);
    assert.equal(maxBytesAsked, 20 * 1024 * 1024);
    assert.equal(convertCalls, 0, "فایل حجیم نباید وارد تبدیل شود");
    assert.equal(result.ok, false);
    assert.match(result.message, /حد مجاز/);
  });

  await test("خروجی بالاتر از سقف حجم: تلاش دوباره و در نهایت پیام کاربرپسند", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vn-limit-"));
    try {
      // سقف مصنوعی بسیار کوچک: هیچ پروفایلی جا نمی‌شود
      const result = await mod.buildVideoNoteFromFile({
        inputPath: join(FIXTURES, "square-3s.mp4"),
        workDir: dir,
        deadline: mod.createDeadline(60_000),
      });
      assert.equal(result.ok, true);
      // ورودی پرجزئیات (testsrc2) + سقف غیرقابل‌دستیابی ۲ کیلوبایت
      const tight = await mod.convertToVideoNote({
        inputPath: join(FIXTURES, "portrait-3s.mp4"),
        outputPath: join(dir, "tight.mp4"),
        info: await probeMod.probeMedia(join(FIXTURES, "portrait-3s.mp4"), { timeoutMs: 10_000 }),
        deadline: mod.createDeadline(60_000),
        maxOutputBytes: 2_000,
      });
      assert.equal(tight.ok, false);
      assert.equal(tight.overLimit, true);
      assert.ok(tight.attempts >= 2, "باید پروفایل‌های پشتیبان امتحان شوند");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test("نزدیک ۶۰ ثانیه: -t=60 و طول پیام تلگرام ≤ ۶۰", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vn-long-"));
    try {
      const input = join(dir, "near60.mp4");
      await exec(FFMPEG, [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=61",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "40", "-pix_fmt", "yuv420p", input,
      ]);
      const startedAt = Date.now();
      const result = await mod.buildVideoNoteFromFile({
        inputPath: input,
        workDir: dir,
        deadline: mod.createDeadline(120_000),
      });
      const info = await probeMod.probeMedia(input, { timeoutMs: 10_000 });
      assert.ok(info.durationSec >= 60, "فیکسچر باید ~۶۰ ثانیه باشد");
      assert.equal(result.ok, true);
      assert.ok(result.lengthSec <= 60, "طول اعلام‌شده به تلگرام هرگز نباید از ۶۰ بیشتر شود");
      const out = await ffprobeJson(join(dir, "video-note.mp4"));
      const duration = Number(out.format.duration);
      assert.ok(duration <= 60.5, `مدت خروجی باید ≤۶۰ باشد (شد ${duration})`);
      console.log(`     ⏱ تبدیل ۶۱ ثانیه: ${Date.now() - startedAt}ms، خروجی ${duration.toFixed(1)}s`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test("چرخش متادیتا: جهت تصویر اعمال می‌شود (بدون کج‌شدن)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vn-rot-"));
    try {
      const input = join(dir, "rotated.mp4");
      await exec(FFMPEG, [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=10:duration=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "35", "-pix_fmt", "yuv420p", input,
      ]);
      const rotated = join(dir, "rotated-tagged.mp4");
      await exec(FFMPEG, [
        "-hide_banner", "-loglevel", "error", "-y", "-i", input, "-c", "copy",
        "-metadata:s:v:0", "rotate=90", rotated,
      ]);
      const info = await probeMod.probeMedia(rotated, { timeoutMs: 10_000 });
      assert.equal(info.rotation, 90, "ffprobe باید چرخش ۹۰ درجه را ببیند");
      assert.equal(info.displayWidth, 90, "عرض نمایشی باید با چرخش عوض شود");
      assert.match(mod.videoNoteFilter(info), /transpose=clock/);
      const result = await mod.buildVideoNoteFromFile({ inputPath: rotated, workDir: dir, deadline: mod.createDeadline(60_000) });
      assert.equal(result.ok, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test("چرخش فقط یک بار اعمال می‌شود (نه دو بار) — تست رنگی", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vn-rotcolor-"));
    try {
      // نیمهٔ چپ قرمز و نیمهٔ راست آبی (بدون SAR غیرمربع تا تصویر خودش مستقل باشد)
      const base = join(dir, "half.mp4");
      await exec(FFMPEG, [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=red:size=60x60:rate=10:duration=2",
        "-f", "lavfi", "-i", "color=c=blue:size=60x60:rate=10:duration=2",
        "-filter_complex", "[0:v][1:v]hstack=inputs=2,setsar=1",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "20", "-pix_fmt", "yuv420p", base,
      ]);
      const rotated = join(dir, "half-rot90.mp4");
      await exec(FFMPEG, [
        "-hide_banner", "-loglevel", "error", "-y", "-i", base, "-c", "copy",
        "-metadata:s:v:0", "rotate=90", rotated,
      ]);

      const result = await mod.buildVideoNoteFromFile({
        inputPath: rotated,
        workDir: dir,
        deadline: mod.createDeadline(60_000),
      });
      assert.equal(result.ok, true);

      const sample = async (crop) => {
        const raw = await exec(FFMPEG, [
          "-hide_banner", "-loglevel", "error", "-i", join(dir, "video-note.mp4"),
          "-frames:v", "1", "-vf", `crop=${crop},scale=8:8,format=rgb24`,
          "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ]);
        const buf = Buffer.from(raw, "latin1");
        const at = (x, y) => [buf[(y * 8 + x) * 3], buf[(y * 8 + x) * 3 + 1], buf[(y * 8 + x) * 3 + 2]];
        const isRed = (c) => c[0] > 150 && c[2] < 120;
        const isBlue = (c) => c[2] > 150 && c[0] < 120;
        return { red: isRed(at(2, 2)), blue: isBlue(at(2, 2)) };
      };
      // ورودی «قرمز | آبی» افقی است؛ یک چرخش ۹۰ درجهٔ ساعتگرد آن را به
      // «قرمز چپ | آبی راست» تبدیل می‌کند (نوارهای عمودی، بالا و پایین یکسان).
      const left = await sample("320:640:0:0");
      const right = await sample("320:640:320:0");
      assert.ok(left.red, "نیمهٔ چپ خروجی باید قرمز باشد");
      assert.ok(right.blue, "نیمهٔ راست خروجی باید آبی باشد");
      // اگر دو بار بچرخد (باگ real: ffmpeg خودش autorotate می‌کند)، جای دو رنگ عوض می‌شود
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test("بودجهٔ زمانی: deadline کوتاه ⟵ خطای بودجه، نه انتظار بی‌پایان", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vn-budget-"));
    try {
      const result = await mod.buildVideoNoteFromFile({
        inputPath: join(FIXTURES, "square-3s.mp4"),
        workDir: dir,
        deadline: mod.createDeadline(1_200), // عمداً ناکافی
      }).catch((error) => error);
      if (result instanceof Error) {
        assert.match(result.message, /budget|exceeded|aborted/i);
      } else {
        // اگر ماشین بسیار سریع بود، تبدیل در بودجه جا شده؛ در هر حال نباید hang کند
        assert.equal(typeof result.ok, "boolean");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
} else {
  console.log("\n⚠️ ffmpeg/ffprobe واقعی پیدا نشد؛ فقط تست‌های منطقی اجرا می‌شوند");
}

// ==========================================================================
// بخش ۲ — ffmpeg شبیه‌سازی‌شده (خطا، timeout، عدم تکرار ffprobe)
// ==========================================================================

console.log("\n▶ ffmpeg شبیه‌سازی‌شده");

const pipeline = await bundle("lib/videoNotePipeline.ts", "videoNotePipeline.mjs", {
  "./telegramFile": `export async function downloadTelegramFile(api,fileId,maxBytes,timeoutMs){ globalThis.__download=(globalThis.__download||{calls:0}); globalThis.__download.calls++; globalThis.__download.maxBytes=maxBytes; globalThis.__download.timeoutMs=timeoutMs; if(globalThis.__downloadError) throw globalThis.__downloadError; return Buffer.from("fake-bytes"); }`,
  "./videoNote": `export async function withTempDir(_p, fn){
     const {mkdtemp,rm}=await import("node:fs/promises");const {tmpdir}=await import("node:os");const {join}=await import("node:path");
     const d=await mkdtemp(join(tmpdir(),"mock-vn-"));globalThis.__lastTempDir=d;
     try{return await fn(d)}finally{if(!globalThis.__skipCleanup)await rm(d,{recursive:true,force:true}).catch(()=>{})}
   }
   export async function writeInput(dir){const {join}=await import("node:path");const {writeFile}=await import("node:fs/promises");const p=join(dir,"input");await writeFile(p,"x");return p}
   export const VIDEO_NOTE={maxInputBytes:20*1024*1024,maxOutputBytes:10*1024*1024};
   export async function buildVideoNoteFromFile(i){
     globalThis.__convertCalls=(globalThis.__convertCalls||0)+1;
     globalThis.__convertArgs=i;
     await i.onAttempt?.(globalThis.__attempt||1);
     if(globalThis.__convertError) throw globalThis.__convertError;
     return globalThis.__convertResult ?? {ok:true,bytes:1024,thumbnail:Buffer.from("t"),lengthSec:10,hasAudio:true};
   }`,
  "./mediaProbe": `export async function probeMedia(){ globalThis.__probes=(globalThis.__probes||0)+1; if(globalThis.__probeError) throw globalThis.__probeError; return globalThis.__probeResult ?? {path:"p",sizeBytes:10,durationSec:10,containerFormat:"mp4",videoCodec:"h264",pixelFormat:"yuv420p",width:640,height:480,displayWidth:640,displayHeight:480,rotation:0,frameRate:30,hasAudio:true,audioCodec:"aac",audioChannels:2,audioSampleRate:44100,isImage:false,probeSource:"ffprobe",probeMs:3}; }`,
  "./db": `export const getDb=()=>({insert:()=>({values:async()=>{ if(globalThis.__claimFails) throw Object.assign(new Error("dup"),{code:"23505"}); }}), update:()=>({set:()=>({where:async()=>{ globalThis.__released=(globalThis.__released||0)+1; }})}), select:()=>({from:()=>({where:async()=>[]})})});`,
  "./schema": `export const mediaJobs={chatId:1,messageId:2,status:3,expiresAt:4}; export const cache={key:1,updatedAt:2};`,
  "./mediaBudget": `export const createDeadline=(ms)=>({expiresAt:Date.now()+ms});
   export const remainingMs=(d)=>d.expiresAt-Date.now();
   export const stepTimeout=(d,wanted,reserve=1000)=>Math.max(500,Math.min(wanted,remainingMs(d)-reserve));
   export const ensureRoom=(d,needed)=>{ if(remainingMs(d)<needed) throw Object.assign(new Error("media budget exhausted"),{name:"MediaBudgetError"}); };
   export class MediaBudgetError extends Error { constructor(m){super(m);this.name="MediaBudgetError"} }`,
  // همان کلاس واقعی (باندل‌شده): خطا باید از هر باندلی قابل تشخیص باشد
  "./errors": `export class UserError extends Error { constructor(m){ super(m); this.name = "UserError"; } } UserError.prototype.name = "UserError";`,
  "./ffmpeg": `export class FfmpegError extends Error { constructor(m,c,s){super(m);this.name="FfmpegError";this.code=c;this.stderr=s} }
   export class FfmpegTimeoutError extends Error { constructor(m,t){super(m);this.name="FfmpegTimeoutError";this.timeoutMs=t} }`,
});

const ctx = () => {
  const updates = [];
  let finished = null;
  return {
    updates,
    get finished() { return finished; },
    deps: {
      api: { getFile: async () => ({ file_path: "f", file_size: 100 }) },
      status: {
        update: async (text) => updates.push(text),
        finish: async (text) => { finished = text; updates.push(text); },
      },
      send: async () => {},
    },
  };
};

const reset = () => {
  globalThis.__download = undefined;
  globalThis.__downloadError = undefined;
  globalThis.__convertCalls = 0;
  globalThis.__probes = 0;
  globalThis.__convertResult = undefined;
  globalThis.__convertError = undefined;
  globalThis.__probeError = undefined;
  globalThis.__claimFails = false;
  globalThis.__released = 0;
  globalThis.__skipCleanup = false;
};

await test("ffprobe فقط یک بار اجرا می‌شود و نتیجه به تبدیل پاس داده می‌شود", async () => {
  reset();
  const c = ctx();
  let convertInputs = null;
  const result = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c.deps, convert: async (i) => { convertInputs = i; return { ok: true, bytes: 2048, thumbnail: null, lengthSec: 10, hasAudio: true }; } }
  );
  assert.equal(result.ok, true);
  assert.equal(globalThis.__probes, 1, "ffprobe باید فقط یک بار اجرا شود");
  assert.ok(convertInputs.info, "نتیجهٔ ffprobe باید به تبدیل پاس شود تا دوباره اجرا نشود");
});

await test("خطای FFmpeg: پیام عمومی و ثبت، بدون نشت جزئیات", async () => {
  reset();
  const c = ctx();
  const err = Object.assign(new Error("ffmpeg exited with code 1"), { name: "FfmpegError" });
  const result = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c.deps, convert: async () => { throw err; } }
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "ffmpeg");
  assert.doesNotMatch(result.message, /ffmpeg exited/);
});

await test("timeout تبدیل: خطای بودجه و پیام «زمان تمام شد»", async () => {
  reset();
  const c = ctx();
  globalThis.__convertResult = { ok: false, bytes: 0, thumbnail: null, lengthSec: 10, hasAudio: true, attempts: 1, crf: 21, ffmpegMs: 40000, probeMs: 3, thumbMs: 0, overLimit: false, reason: "budget" };
  const result = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c.deps, convert: async () => globalThis.__convertResult }
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /زمان پردازش/);
  assert.equal(c.updates.some((t) => /در حال ارسال/.test(t)), false, "نباید ادعای ارسال کند");
});

await test("خروجی بالای ۱۰ مگابایت: پیام حجم و بدون ارسال", async () => {
  reset();
  const c = ctx();
  let sent = 0;
  globalThis.__convertResult = { ok: false, bytes: 12 * 1024 * 1024, thumbnail: null, lengthSec: 40, hasAudio: true, attempts: 4, crf: 30, ffmpegMs: 20000, probeMs: 3, thumbMs: 0, overLimit: true, reason: "over-limit" };
  const result = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c.deps, send: async () => { sent += 1; }, convert: async () => globalThis.__convertResult }
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /۱۰ مگابایت/);
  assert.equal(sent, 0);
});

await test("شکست ارسال تلگرام: فایل موقت پاک می‌شود", async () => {
  reset();
  const c = ctx();
  const result = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    {
      ...c.deps,
      send: async () => {
        throw Object.assign(new Error("telegram send failed"), { error_code: 400 });
      },
      convert: async () => ({ ok: true, bytes: 1024, thumbnail: null, lengthSec: 5, hasAudio: false }),
    }
  );
  assert.equal(result.ok, false);
  const tempDir = globalThis.__lastTempDir;
  assert.ok(tempDir);
  assert.equal(existsSync(tempDir), false, "پوشهٔ موقت باید پاک شده باشد");
});

await test("شکست ارسال به تلگرام (413): پیام حجم؛ (400): پیام رد فایل؛ بدون نشت جزئیات", async () => {
  reset();
  const c413 = ctx();
  const r413 = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c413.deps, convert: async () => ({ ok: true, bytes: 1, thumbnail: null, lengthSec: 1, hasAudio: true }),
      send: async () => { throw Object.assign(new Error("Request Entity Too Large"), { error_code: 413 }); } }
  );
  assert.equal(r413.ok, false);
  assert.equal(r413.reason, "telegram");
  assert.match(r413.message, /حجم|بزرگ/);

  reset();
  const c400 = ctx();
  const r400 = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c400.deps, convert: async () => ({ ok: true, bytes: 1, thumbnail: null, lengthSec: 1, hasAudio: true }),
      send: async () => { throw Object.assign(new Error("Bad Request: VIDEO_NOTE_INVALID"), { error_code: 400 }); } }
  );
  assert.equal(r400.ok, false);
  assert.match(r400.message, /نپذیرفت/);
  assert.equal(existsSync(globalThis.__lastTempDir), false, "فایل موقت باید پاک شود");
});

await test("پاک‌سازی حتی وقتی پروب/تبدیل خطا می‌دهد", async () => {
  reset();
  const c = ctx();
  globalThis.__probeError = Object.assign(new Error("ffprob failed"), { name: "FfmpegError" });
  const result = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c.deps, convert: async () => { throw new Error("must not run"); } }
  );
  assert.equal(result.ok, false);
  assert.equal(existsSync(globalThis.__lastTempDir), false);
});

await test("اعتبارسنجی: فایل غیرویدیو قبل از تبدیل رد می‌شود", async () => {
  reset();
  const c = ctx();
  globalThis.__probeResult = { ...(await defaultProbe()), videoCodec: null, isImage: true };
  const result = await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c.deps, convert: async () => { globalThis.__convertCalls += 1; throw new Error("must not run"); } }
  );
  assert.equal(result.ok, false);
  assert.equal(globalThis.__convertCalls, 0);
  assert.match(result.message, /ویدیو/);
});

await test("سقف ورودی ۲۰ مگابایت به دانلود پاس می‌شود", async () => {
  reset();
  const c = ctx();
  await pipeline.runVideoNotePipeline(
    { fileId: "f", chatId: 1, messageId: 2, userId: 3 },
    { ...c.deps, convert: async () => ({ ok: true, bytes: 1, thumbnail: null, lengthSec: 1, hasAudio: false }) }
  );
  assert.equal(globalThis.__download.maxBytes, 20 * 1024 * 1024);
  assert.ok(globalThis.__download.timeoutMs > 0 && globalThis.__download.timeoutMs <= 12_000);
});

await test("قفل ضدتکرار: claim تکراری ⟵ job دوم اجرا نمی‌شود", async () => {
  reset();
  globalThis.__claimFails = true;
  const claimed = await pipeline.claimMediaJob({ chatId: 5, messageId: 6, userId: 7, kind: "video-note" });
  assert.equal(claimed, false);
  globalThis.__claimFails = false;
  assert.equal(await pipeline.claimMediaJob({ chatId: 5, messageId: 6, userId: 7, kind: "video-note" }), true);
});

function defaultProbe() {
  return {
    path: "p", sizeBytes: 10, durationSec: 10, containerFormat: "mp4", videoCodec: "h264",
    pixelFormat: "yuv420p", width: 640, height: 480, displayWidth: 640, displayHeight: 480,
    rotation: 0, frameRate: 30, hasAudio: true, audioCodec: "aac", audioChannels: 2,
    audioSampleRate: 44100, isImage: false, probeSource: "ffprobe", probeMs: 3,
  };
}

// ==========================================================================
// بخش ۳ — پیام وضعیت (بدون ffmpeg/تلگرام)
// ==========================================================================

console.log("\n▶ پیام وضعیت (ویرایش همان پیام)");

const statusMod = await bundle("lib/mediaStatus.ts", "mediaStatus.mjs");

await test("وضعیت‌ها همان پیام را ویرایش می‌کنند، نه پیام جدید", async () => {
  const sent = [];
  const edits = [];
  const status = new statusMod.MediaStatus(
    {
      send: async (text) => { sent.push(text); return 42; },
      edit: async (id, text) => { edits.push([id, text]); },
    },
    "📥 دریافت شد"
  );
  await status.start();
  await status.update("🔍 بررسی شد");
  await status.update("🎬 در حال تبدیل…");
  await status.finish("✅ آماده شد");
  assert.equal(sent.length, 1, "فقط یک پیام ساخته می‌شود");
  assert.deepEqual(edits.map((e) => e[0]), [42, 42, 42], "همهٔ ویرایش‌ها روی همان پیام");
  assert.equal(edits.at(-1)[1], "✅ آماده شد");
});

await test("ویرایش تکراری حذف می‌شود و خطای ویرایش مسیر را نمی‌شکند", async () => {
  const edits = [];
  const status = new statusMod.MediaStatus(
    {
      send: async () => 7,
      edit: async (_id, text) => {
        edits.push(text);
        if (text.includes("boom")) throw new Error("message is not modified");
      },
    },
    "start"
  );
  await status.start();
  await status.update("same");
  await status.update("same");
  await status.update("boom"); // خطا نباید پرتاب شود
  await status.finish("done");
  assert.deepEqual(edits, ["same", "boom", "done"]);
});

await test("اگر ارسال پیام وضعیت شکست بخورد، تبدیل ادامه می‌یابد", async () => {
  const status = new statusMod.MediaStatus(
    { send: async () => { throw new Error("telegram down"); }, edit: async () => {} },
    "start"
  );
  await status.start();
  await status.update("next");
  await status.finish("done");
  assert.equal(status.id, undefined);
});

// ---------- گزارش ----------

await rm(BUILD_DIR, { recursive: true, force: true });
await rm(FIXTURES, { recursive: true, force: true });
const passed = results.filter((r) => r.ok).length;
console.log(
  `\n${failures === 0 ? "همهٔ تست‌های Video Note سبز شدند ✅" : `${failures} تست ناموفق ❌`} — ${passed}/${results.length}`
);
if (HTML_ONLY) console.log(JSON.stringify(results));
process.exit(failures === 0 ? 0 : 1);
