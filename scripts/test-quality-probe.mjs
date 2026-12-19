/**
 * تست‌های واحد qualityProbe (فاز ۲، گام ۱) — بدون اینترنت بیرونی:
 *  - fixture واقعی با ffmpeg: mp3-128، aac-faststart، m4a با moov در انتها،
 *    opus بزرگ/کوچک، flac، HLS (TS و fMP4 با EXT-X-MAP)، فایل خراب
 *  - fetch تزریق‌شده روی https://fixtures.test/ با پشتیبانی Range/206 و ریدایرکت
 *  - زنجیره کامل: پرچم، اندازه‌گیری، تخمین، کش L1+Redis، تایم‌اوت، امنیت
 * اجرا: npm run test:quality
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, existsSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();

// ---------- حفاظ شبکه: هیچ fetch واقعی نباید انجام شود ----------
const __origFetch = globalThis.fetch;
let realFetchAttempts = 0;
globalThis.fetch = async (input) => {
  realFetchAttempts++;
  throw new Error("real network blocked in quality-probe tests: " + String(input));
};

const dir = mkdtempSync(join(tmpdir(), "quality-probe-test-"));
const entry = join(dir, "entry.ts");
writeFileSync(
  entry,
  [
    `export * from ${JSON.stringify(join(root, "lib/music/qualityProbe"))};`,
    `export { setRedisForTests } from ${JSON.stringify(join(root, "lib/rateLimit"))};`,
  ].join("\n") + "\n",
  "utf8"
);

const bundled = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "node22",
  absWorkingDir: root,
  plugins: [
    {
      name: "external-deps",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          const imp = args.path;
          if (imp.startsWith("node:")) return;
          if (!imp.startsWith(".") && !imp.startsWith("/") && !imp.startsWith("@/")) {
            return { path: imp, external: true };
          }
          if (imp.startsWith("@/")) {
            const resolved = join(root, imp.slice(2)).replace(/\.ts$/, "");
            return { path: existsSync(resolved) ? resolved : `${resolved}.ts` };
          }
          return undefined;
        });
      },
    },
  ],
});

const outFile = join(root, ".arena-quality-probe-bundle.mjs");
writeFileSync(outFile, bundled.outputFiles[0].text, "utf8");

let failures = 0;
let m;
async function test(name, fn) {
  try {
    // هر تست از حالت تمیز شروع می‌کند: کش L1 خالی، ریدیس خاموش، پرچم shadow.
    m.clearQualityProbeCacheForTests();
    m.setRedisForTests(null);
    delete process.env.MUSIC_QUALITY_PROBE_BYTES;
    delete process.env.MUSIC_QUALITY_PROBE_TIMEOUT_MS;
    delete process.env.MUSIC_QUALITY_EARLY_WIN_KBPS;
    delete process.env.MUSIC_YT_SOURCE_CEILING_KBPS;
    process.env.MUSIC_QUALITY_PROBE = "shadow";
    await fn();
    console.log("  ✅ " + name);
  } catch (err) {
    failures++;
    console.error("  ❌ " + name + "\n     " + (err?.stack || err?.message || err));
  }
}

try {
  m = await import("file://" + outFile);
  const require = createRequire(import.meta.url);
  const ffmpeg = require("@ffmpeg-installer/ffmpeg").path;
  const ffprobeStatic = require("ffprobe-static").path;
  assert.ok(existsSync(ffmpeg) && existsSync(ffprobeStatic), "real FFmpeg and FFprobe are required");

  // ---------- fixtureها ----------
  console.log("… تولید fixtureها با ffmpeg");
  const gen = (args, cwd) => execFileSync(ffmpeg, ["-v", "error", "-y", ...args], { cwd, stdio: "pipe" });
  const mp3_128 = join(dir, "mp3-128.mp3");
  const aac_fast = join(dir, "aac-fast.m4a");
  const m4a_end = join(dir, "m4a-end.m4a");
  const opus_big = join(dir, "opus-90.ogg");
  const opus_small = join(dir, "opus-small.ogg");
  const flac_big = join(dir, "flac-30.flac");
  const corrupt = join(dir, "corrupt.bin");
  const id3_garbage = join(dir, "id3-garbage.mp3");
  const hlsTsDir = join(dir, "hls-ts");
  const hlsFmp4Dir = join(dir, "hls-fmp4");
  mkdirSync(hlsTsDir, { recursive: true });
  mkdirSync(hlsFmp4Dir, { recursive: true });

  gen(["-f", "lavfi", "-i", "sine=frequency=440:duration=90", "-c:a", "libmp3lame", "-b:a", "128k", mp3_128]);
  gen(["-f", "lavfi", "-i", "sine=frequency=440:duration=90", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", aac_fast]);
  gen(["-f", "lavfi", "-i", "sine=frequency=440:duration=90", "-c:a", "aac", "-b:a", "192k", m4a_end]);
  gen(["-f", "lavfi", "-i", "sine=frequency=440:duration=90", "-c:a", "libopus", "-b:a", "96k", opus_big]);
  gen(["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:a", "libopus", "-b:a", "96k", opus_small]);
  gen(["-f", "lavfi", "-i", "anoisesrc=duration=30:seed=7", "-c:a", "flac", flac_big]);
  writeFileSync(corrupt, Buffer.alloc(2048, 0xab));
  writeFileSync(id3_garbage, Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(1024, 0x55)]));
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:a", "libmp3lame", "-b:a", "128k",
    "-f", "hls", "-hls_time", "6", "-hls_list_size", "0", "-hls_segment_filename", "seg%d.ts", "playlist.m3u8"], { cwd: hlsTsDir, stdio: "pipe" });
  execFileSync(ffmpeg, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:a", "aac", "-b:a", "128k",
    "-f", "hls", "-hls_segment_type", "fmp4", "-hls_time", "6", "-hls_list_size", "0",
    "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "seg%d.m4s", "playlist.m3u8"], { cwd: hlsFmp4Dir, stdio: "pipe" });

  // ground truth: ffprobe روی فایل کامل
  const truth = (file) => {
    const j = JSON.parse(execFileSync(ffprobeStatic, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], { encoding: "utf8" }));
    const s = (j.streams || []).find((x) => x.codec_type === "audio") || (j.streams || [])[0] || {};
    return {
      formatBit: Number(j.format?.bit_rate || 0),
      streamBit: Number(s.bit_rate || 0),
      codec: s.codec_name,
      sampleRate: Number(s.sample_rate || 0),
      duration: Number(j.format?.duration || 0),
      size: statSync(file).size,
    };
  };

  // ---------- fetch تزریق‌شده ----------
  const ctFor = (p) => p.endsWith(".m3u8") ? "application/vnd.apple.mpegurl"
    : p.endsWith(".mp3") ? "audio/mpeg"
    : p.endsWith(".m4a") || p.endsWith(".m4s") ? "audio/mp4"
    : p.endsWith(".ogg") ? "audio/ogg"
    : p.endsWith(".flac") ? "audio/flac"
    : p.endsWith(".ts") ? "video/mp2t"
    : "application/octet-stream";

  const routes = new Map(); // pathname -> file | handler(url, init)
  const registerDir = (prefix, localDir) => {
    for (const name of readdirSync(localDir)) routes.set(`${prefix}/${name}`, join(localDir, name));
  };
  routes.set("/mp3-128.mp3", mp3_128);
  routes.set("/aac-fast.m4a", aac_fast);
  routes.set("/m4a-end.m4a", m4a_end);
  routes.set("/opus-90.ogg", opus_big);
  routes.set("/opus-small.ogg", opus_small);
  routes.set("/flac-30.flac", flac_big);
  routes.set("/corrupt.bin", corrupt);
  routes.set("/id3-garbage.mp3", id3_garbage);
  registerDir("/hls-ts", hlsTsDir);
  registerDir("/hls-fmp4", hlsFmp4Dir);
  // پلی‌لیست روی URL بدون پسوند (تشخیص با content-type)
  routes.set("/plist", (url, init) => new Response(
    "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\n/hls-ts/seg0.ts\n",
    { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }
  ));
  routes.set("/redirect", () => new Response(null, { status: 302, headers: { location: "/mp3-128.mp3" } }));
  routes.set("/xredir", () => new Response(null, { status: 302, headers: { location: "https://other.test/mp3-128.mp3" } }));
  routes.set("/redirect-private", () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9/x.mp3" } }));
  routes.set("/loop", () => new Response(null, { status: 302, headers: { location: "/loop" } }));
  routes.set("/forbidden", () => new Response("no", { status: 403 }));
  routes.set("/page", () => new Response("<html>error</html>", { status: 200, headers: { "content-type": "text/html" } }));
  routes.set("/hang", (url, init) => new Promise((_, reject) => {
    const sig = init?.signal;
    if (sig?.aborted) return reject(new DOMException("aborted", "AbortError"));
    sig?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  }));
  // سروری که Range را نادیده می‌گیرد (200 با بدنه کامل)
  routes.set("/norange.mp3", () => new Response(readFileSync(mp3_128), {
    status: 200, headers: { "content-type": "audio/mpeg", "content-length": String(statSync(mp3_128).size) },
  }));

  const calls = [];
  const fixtureFetch = async (input, init = {}) => {
    const raw = String(input);
    const url = new URL(raw);
    calls.push({ url: raw, headers: { ...(init.headers || {}) } });
    const route = routes.get(url.pathname);
    if (!route) return new Response("not found", { status: 404 });
    if (typeof route === "function") return route(url, init);
    const buf = readFileSync(route);
    const range = init.headers?.Range ?? init.headers?.range;
    if (range) {
      const mm = /^bytes=(\d+)-(\d*)$/.exec(String(range));
      const start = mm ? Number(mm[1]) : 0;
      const end = mm && mm[2] !== "" ? Math.min(Number(mm[2]), buf.length - 1) : buf.length - 1;
      const slice = buf.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: { "content-range": `bytes ${start}-${end}/${buf.length}`, "content-type": ctFor(url.pathname) },
      });
    }
    return new Response(buf, { status: 200, headers: { "content-type": ctFor(url.pathname) } });
  };
  m.setQualityProbeFetchForTests(fixtureFetch);

  const captureEvents = async (fn) => {
    const lines = [];
    const orig = { info: console.info, warn: console.warn, error: console.error };
    const cap = (...args) => {
      if (typeof args[0] === "string" && args[0].startsWith("{")) {
        try {
          const parsed = JSON.parse(args[0]);
          if (parsed && typeof parsed.event === "string") lines.push(parsed);
        } catch { /* ignore */ }
      }
    };
    console.info = cap; console.warn = cap; console.error = cap;
    try { await fn(); } finally { Object.assign(console, orig); }
    return lines;
  };

  const cand = (over = {}) => ({
    mp3Url: "https://fixtures.test/mp3-128.mp3",
    source: "soundcloud",
    qualityLabel: "320kbps",
    durationSec: 90,
    ...over,
  });

  // ================= تست‌ها =================

  await test("پرچم: off پیش‌فرض است و حالت‌های معتبر/نامعتبر درست خوانده می‌شوند", async () => {
    delete process.env.MUSIC_QUALITY_PROBE;
    assert.equal(m.getQualityProbeMode(), "off");
    process.env.MUSIC_QUALITY_PROBE = "shadow";
    assert.equal(m.getQualityProbeMode(), "shadow");
    process.env.MUSIC_QUALITY_PROBE = "ON";
    assert.equal(m.getQualityProbeMode(), "on");
    process.env.MUSIC_QUALITY_PROBE = "banana";
    assert.equal(m.getQualityProbeMode(), "off");
  });

  await test("پرچم off: بدون fetch، بدون رویداد، بدون کش → null", async () => {
    process.env.MUSIC_QUALITY_PROBE = "off";
    const beforeCalls = calls.length;
    const beforeReal = realFetchAttempts;
    const lines = await captureEvents(async () => {
      const result = await m.probeCandidateQuality(cand());
      assert.equal(result, null);
    });
    assert.equal(calls.length, beforeCalls, "no injected fetch must happen when off");
    assert.equal(realFetchAttempts, beforeReal, "no real fetch must happen when off");
    assert.equal(lines.filter((l) => l.event === "music_quality_probe").length, 0, "no event when off");
  });

  await test("mp3-128 (سرِ فایل): اندازه‌گیری واقعی از stream bit_rate برابر ground truth", async () => {
    const t = truth(mp3_128);
    assert.ok(t.size > 262144, "fixture must exceed the 256KB probe cap");
    const result = await m.probeCandidateQuality(cand());
    assert.ok(result, "probe must succeed");
    assert.equal(result.source, "ffprobe");
    assert.equal(result.estimated, false);
    assert.equal(result.codec, "mp3");
    assert.equal(result.bitRateKbps, Math.round(t.streamBit / 1000), "must equal full-file stream bit_rate");
    assert.equal(result.bitRateKbps, 128, "CBR 128k must measure as 128");
    assert.equal(result.sampleRate, t.sampleRate);
    assert.equal(result.totalBytes, t.size);
    assert.equal(typeof result.probeMs, "number");
    assert.ok(result.probeMs >= 0);
    // هدر Range باید ارسال شده باشد
    const last = calls[calls.length - 1];
    assert.equal(last.headers.Range, "bytes=0-262143");
    assert.ok(last.headers["User-Agent"], "default UA must be sent");
  });

  await test("aac faststart (سرِ فایل): برابر ground truth فایل کامل", async () => {
    const t = truth(aac_fast);
    assert.ok(t.size > 262144);
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/aac-fast.m4a", durationSec: t.duration }));
    assert.ok(result);
    assert.equal(result.source, "ffprobe");
    assert.equal(result.estimated, false);
    assert.equal(result.codec, "aac");
    assert.equal(result.bitRateKbps, Math.round(t.streamBit / 1000), "esds bitrate must survive the head read");
    assert.equal(result.totalBytes, t.size);
  });

  await test("m4a با moov در انتها: ffprobe شکست می‌خورد → مسیر تخمین", async () => {
    const t = truth(m4a_end);
    assert.ok(t.size > 262144);
    const durationSec = t.duration;
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/m4a-end.m4a", durationSec }));
    assert.ok(result, "estimate path must keep the probe alive");
    assert.equal(result.source, "estimate");
    assert.equal(result.estimated, true);
    const expected = Math.round((t.size * 8) / durationSec / 1000);
    assert.equal(result.bitRateKbps, expected, "estimate = totalBytes*8/duration");
    assert.ok(Math.abs(expected - Math.round(t.formatBit / 1000)) <= Math.max(3, expected * 0.05), "estimate must be close to real format bit_rate");
    assert.equal(result.totalBytes, t.size);
    assert.equal(result.codec, "aac", "container fallback must still identify aac");
  });

  await test("m4a moov-in-end بدون durationSec: قابل تخمین نیست → null (fail-open)", async () => {
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/m4a-end.m4a", durationSec: undefined }));
    assert.equal(result, null);
  });

  await test("opus بزرگ (بدون stream bit_rate در سر): تخمین از اندازه/مدت", async () => {
    const t = truth(opus_big);
    assert.ok(t.size > 262144);
    const durationSec = t.duration;
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/opus-90.ogg", durationSec }));
    assert.ok(result);
    assert.equal(result.source, "estimate");
    assert.equal(result.estimated, true);
    assert.equal(result.codec, "opus");
    const expected = Math.round((t.size * 8) / durationSec / 1000);
    assert.equal(result.bitRateKbps, expected);
    assert.ok(Math.abs(expected - Math.round(t.formatBit / 1000)) <= Math.max(3, expected * 0.05));
  });

  await test("flac (سرِ فایل >256KB): تخمین، نه برچسب", async () => {
    const t = truth(flac_big);
    assert.ok(t.size > 262144, "flac fixture must be big enough to truncate");
    const durationSec = t.duration;
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/flac-30.flac", durationSec }));
    assert.ok(result);
    assert.equal(result.source, "estimate");
    assert.equal(result.estimated, true);
    assert.equal(result.codec, "flac");
    const expected = Math.round((t.size * 8) / durationSec / 1000);
    assert.equal(result.bitRateKbps, expected);
    assert.ok(expected > 500, "flac must measure in the lossless range, not 128/320");
  });

  await test("opus کوچک (کل فایل خوانده می‌شود): format bit_rate بدون تخمین", async () => {
    const t = truth(opus_small);
    assert.ok(t.size < 262144, "fixture must fit in one probe read");
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/opus-small.ogg", durationSec: t.duration }));
    assert.ok(result);
    assert.equal(result.source, "ffprobe");
    assert.equal(result.estimated, false);
    assert.equal(result.codec, "opus");
    assert.equal(result.bitRateKbps, Math.round(t.formatBit / 1000));
    assert.equal(result.totalBytes, t.size);
  });

  await test("فایل خراب بدون هیچ magic صوتی → null (probe_not_audio)", async () => {
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/corrupt.bin", qualityLabel: undefined }));
    assert.equal(result, null);
  });

  await test("فایل خراب با magic ID3 و بدون durationSec → null", async () => {
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/id3-garbage.mp3", durationSec: undefined }));
    assert.equal(result, null);
  });

  await test("پاسخ HTML به‌جای صوت → null", async () => {
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/page" }));
    assert.equal(result, null);
  });

  await test("HTTP 403 → null + رویداد شکست بدون نشت URL", async () => {
    const lines = await captureEvents(async () => {
      const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/forbidden" }));
      assert.equal(result, null);
    });
    const ev = lines.find((l) => l.event === "music_quality_probe" && l.status === "failure");
    assert.ok(ev, "failure event must be emitted");
    assert.equal(ev.failureReason, "probe_http_error");
    // جزئیات رویداد در خط لاگ با envelope ادغام (flatten) می‌شوند.
    assert.equal(ev.httpStatus, 403);
    assert.equal(ev.source, "soundcloud");
    assert.ok(!JSON.stringify(ev).includes("fixtures.test"), "URL must not leak into logs");
  });

  await test("تایم‌اوت fetch → null سریع (زیر ۲ ثانیه)", async () => {
    process.env.MUSIC_QUALITY_PROBE_TIMEOUT_MS = "250";
    // تایمر AbortSignal.timeout در Node unref است و به‌تنهایی event loop را
    // زنده نگه نمی‌دارد؛ در تستِ بدون handle دیگر باید loop را نگه داشت.
    const keepAlive = setInterval(() => {}, 50);
    try {
      const started = Date.now();
      const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/hang" }));
      const elapsed = Date.now() - started;
      assert.equal(result, null);
      assert.ok(elapsed < 2000, `probe must abort quickly, took ${elapsed}ms`);
    } finally {
      clearInterval(keepAlive);
    }
  });

  await test("ریدایرکت نسبی امن دنبال می‌شود", async () => {
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/redirect" }));
    assert.ok(result, "redirect must be followed");
    assert.equal(result.bitRateKbps, 128);
    assert.equal(calls.length, before + 2, "original + redirected fetch");
    assert.ok(calls[calls.length - 1].url.endsWith("/mp3-128.mp3"));
  });

  await test("ریدایرکت به host خصوصی: null و هرگز درخواست زده نمی‌شود", async () => {
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/redirect-private" }));
    assert.equal(result, null);
    // فقط URL اولیه fetch می‌شود؛ مقصد private پیش از درخواست مسدود می‌شود.
    assert.equal(calls.length, before + 1, "only the original URL must be fetched");
    assert.ok(!calls.slice(before).some((c) => c.url.includes("127.0.0.1")), "private target must never be fetched");
  });

  await test("حلقه ریدایرکت → null پس از سقف ۵ هِوپ", async () => {
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/loop" }));
    assert.equal(result, null);
    assert.ok(calls.length - before <= 6, "must stop after the hop limit");
  });

  await test("ریدایرکت cross-origin: Referer کاندیدا حذف، Range و UA حفظ می‌شوند", async () => {
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({
      mp3Url: "https://fixtures.test/xredir",
      requestHeaders: { Referer: "https://origin.test/page" },
    }));
    assert.ok(result, "cross-origin redirect must still work");
    const [first, second] = calls.slice(before);
    assert.equal(first.headers.Referer, "https://origin.test/page");
    assert.equal(second.headers.Referer, undefined, "Referer must be stripped cross-origin");
    assert.equal(second.headers.Range, "bytes=0-262143");
    assert.ok(second.headers["User-Agent"]);
    assert.ok(second.url.startsWith("https://other.test/"));
  });

  await test("هدرهای کاندیدا (Referer) و Range و UA همگی ارسال می‌شوند", async () => {
    const before = calls.length;
    await m.probeCandidateQuality(cand({ requestHeaders: { Referer: "https://origin.test/page" } }));
    const sent = calls[before].headers;
    assert.equal(sent.Referer, "https://origin.test/page");
    assert.equal(sent.Range, "bytes=0-262143");
    assert.ok(sent["User-Agent"]);
  });

  await test("MUSIC_QUALITY_PROBE_BYTES=4096 → هدر Range متناسب", async () => {
    process.env.MUSIC_QUALITY_PROBE_BYTES = "4096";
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand());
    assert.ok(result);
    assert.equal(calls[before].headers.Range, "bytes=0-4095");
    assert.equal(result.bitRateKbps, 128, "mp3 head is enough for stream bit_rate");
  });

  await test("سروری که Range را نادیده می‌گیرد (200 کامل): باز هم اندازه‌گیری می‌شود", async () => {
    const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/norange.mp3" }));
    assert.ok(result, "200-without-range must still probe via head read");
    assert.equal(result.bitRateKbps, 128);
    assert.equal(result.totalBytes, statSync(mp3_128).size, "content-length must be trusted as totalBytes");
  });

  await test("کش: hit در فراخوانی دوم، پارامتر volatile جا را عوض نمی‌کند، پارامتر پایدار عوض می‌کند", async () => {
    const before = calls.length;
    const c1 = cand({ mp3Url: "https://fixtures.test/mp3-128.mp3?sig=abc" });
    const r1 = await m.probeCandidateQuality(c1);
    assert.equal(r1.source, "ffprobe");
    assert.equal(calls.length, before + 1);

    const r2 = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/mp3-128.mp3?sig=abc" }));
    assert.equal(r2.source, "cache", "identical URL must hit cache");
    assert.equal(calls.length, before + 1, "no refetch on cache hit");

    const r3 = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/mp3-128.mp3?sig=rotated" }));
    assert.equal(r3.source, "cache", "volatile signature rotation must keep the cache hit");
    assert.equal(calls.length, before + 1);

    const r4 = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/mp3-128.mp3?sig=abc&id=other" }));
    assert.ok(r4);
    assert.notEqual(r4.source, "cache", "a stable param change must miss the cache");
    assert.equal(calls.length, before + 2);

    m.clearQualityProbeCacheForTests();
    const r5 = await m.probeCandidateQuality(c1);
    assert.ok(r5);
    assert.notEqual(r5.source, "cache", "clear must force a refetch");
    assert.equal(calls.length, before + 3);
  });

  await test("کش Redis (لایه دوم): پس از خالی‌کردن L1 همچنان hit", async () => {
    function mockRedis() {
      const store = new Map();
      return {
        store,
        async get(key) { return store.has(key) ? store.get(key) : null; },
        async set(key, value, options = {}) { store.set(key, value); return "OK"; },
      };
    }
    const redis = mockRedis();
    m.setRedisForTests(redis);
    const c = cand({ mp3Url: "https://fixtures.test/mp3-128.mp3?redis=1" });
    const before = calls.length;
    const r1 = await m.probeCandidateQuality(c);
    assert.equal(r1.source, "ffprobe");
    assert.equal(calls.length, before + 1);
    assert.ok(redis.store.size > 0, "probe result must be written to redis");
    m.clearQualityProbeCacheForTests(); // فقط L1
    const r2 = await m.probeCandidateQuality(c);
    assert.equal(r2.source, "cache", "L1 miss must fall back to redis");
    assert.equal(calls.length, before + 1, "no refetch on redis hit");
    m.setRedisForTests(null);
  });

  await test("کلید کش: پارامترهای امضا حذف، پارامترهای محتوایی و source نگه داشته می‌شوند", async () => {
    const k1 = m.qualityProbeCacheKey({ mp3Url: "https://cdn.test/videoplayback?id=AAA&itag=140&sig=S1&expire=111", source: "piped" });
    const k2 = m.qualityProbeCacheKey({ mp3Url: "https://cdn.test/videoplayback?id=AAA&itag=140&sig=S2&expire=222", source: "piped" });
    const k3 = m.qualityProbeCacheKey({ mp3Url: "https://cdn.test/videoplayback?id=BBB&itag=140&sig=S1", source: "piped" });
    const k4 = m.qualityProbeCacheKey({ mp3Url: "https://cdn.test/videoplayback?id=AAA&itag=140&sig=S1", source: "youtube-direct" });
    assert.equal(typeof k1, "string");
    assert.equal(k1, k2, "rotated sig/expire must not change the key");
    assert.notEqual(k1, k3, "a different video id must change the key");
    assert.notEqual(k1, k4, "source must be part of the key");
    assert.equal(m.qualityProbeCacheKey({ mp3Url: "not a url", source: "piped" }), null);
  });

  await test("امتیاز کیفیت (گام ۳): وزن codec، سقف yt، جریمهٔ claim دروغین، بدون probe = ۱۰۰", async () => {
    const mkResult = (over = {}) => ({
      codec: "mp3", bitRateKbps: 128, sampleRate: 44100, totalBytes: 40_000,
      durationSec: 10, estimated: false, probeMs: 1, source: "ffprobe", ...over,
    });
    const mkCand = (over = {}) => ({
      mp3Url: "https://cdn.test/a.mp3", source: "soundcloud", qualityLabel: undefined, ...over,
    });
    const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} != ${expected}`);

    assert.equal(m.qualityCompositeScore(mkCand(), null), 100, "unprobed must be neutral 100");
    assert.equal(m.qualityCompositeScore(mkCand(), mkResult()), 128);
    close(m.qualityCompositeScore(mkCand(), mkResult({ codec: "opus" })), 160); // 128×1.25
    close(m.qualityCompositeScore(mkCand(), mkResult({ codec: "aac" })), 147.2); // 128×1.15
    // flac همیشه بالاتر از هر lossy
    assert.ok(
      m.qualityCompositeScore(mkCand(), mkResult({ codec: "flac", bitRateKbps: 900 })) >
        m.qualityCompositeScore(mkCand(), mkResult({ codec: "opus", bitRateKbps: 510 }))
    );
    // سقف منابع yt-مشتق در برابر منابع اصلی
    assert.equal(m.qualityCompositeScore(mkCand({ source: "cnvmp3" }), mkResult({ bitRateKbps: 320 })), 160);
    assert.equal(m.qualityCompositeScore(mkCand({ source: "soundcloud" }), mkResult({ bitRateKbps: 320 })), 320);
    // جریمهٔ claim دروغین: ادعای 320 با اندازهٔ واقعی 128 → زیر 128 واقعی
    const fake = m.qualityCompositeScore(mkCand({ qualityLabel: "320kbps" }), mkResult({ bitRateKbps: 128 }));
    const real = m.qualityCompositeScore(mkCand(), mkResult({ bitRateKbps: 128 }));
    close(fake, 115.2); // 128×0.9
    assert.ok(fake < real, "a fake-320 claim must lose to a real-128 file");
    // ادعای صادقانه جریمه ندارد
    assert.equal(m.qualityCompositeScore(mkCand({ qualityLabel: "320kbps" }), mkResult({ bitRateKbps: 310 })), 310);
  });

  await test("آستانهٔ برد زودهنگام: پیش‌فرض ۲۵۶ و قابل تنظیم با env", async () => {
    delete process.env.MUSIC_QUALITY_EARLY_WIN_KBPS;
    assert.equal(m.getQualityEarlyWinKbps(), 256);
    process.env.MUSIC_QUALITY_EARLY_WIN_KBPS = "320";
    assert.equal(m.getQualityEarlyWinKbps(), 320);
    delete process.env.MUSIC_QUALITY_EARLY_WIN_KBPS;
    assert.equal(m.getQualityEarlyWinKbps(), 256, "invalid/absent env must fall back to default");
  });

  await test("HLS (پلی‌لیست m3u8 + سگمنت TS): پروب زنده می‌ماند", async () => {
    const seg = readdirSync(hlsTsDir).find((n) => n.endsWith(".ts"));
    const segTruth = truth(join(hlsTsDir, seg));
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({
      mp3Url: "https://fixtures.test/hls-ts/playlist.m3u8",
      qualityLabel: "320kbps",
      durationSec: 12,
    }));
    assert.ok(result, "HLS probe must return a result");
    const sent = calls.slice(before);
    assert.ok(sent[0].url.endsWith("/hls-ts/playlist.m3u8"));
    assert.equal(sent[0].headers.Range, undefined, "playlist fetch must not send Range");
    assert.ok(sent.some((c) => c.url.includes("/hls-ts/") && c.url.endsWith(".ts")), "segment must be fetched");
    assert.ok(result.bitRateKbps >= 100 && result.bitRateKbps <= 170, `128k-in-TS must measure near 128, got ${result.bitRateKbps}`);
    assert.ok(Math.abs(result.bitRateKbps - Math.round(segTruth.formatBit / 1000)) <= Math.max(5, result.bitRateKbps * 0.15), "must be close to segment ground truth");
    assert.ok(result.codec === "mp3" || result.codec === null, `codec must be mp3 or unknown, got ${result.codec}`);
  });

  await test("HLS fMP4 با EXT-X-MAP: init و سگمنت هر دو خوانده می‌شوند", async () => {
    // ground truth = ffprobe روی ادغام init+سگمنت (همان چیزی که پروب می‌بیند)
    const initName = readdirSync(hlsFmp4Dir).find((n) => n.endsWith(".mp4"));
    const segName = readdirSync(hlsFmp4Dir).find((n) => n.endsWith(".m4s"));
    const mergedTruthPath = join(dir, "truth-fmp4.mp4");
    writeFileSync(mergedTruthPath, Buffer.concat([
      readFileSync(join(hlsFmp4Dir, initName)),
      readFileSync(join(hlsFmp4Dir, segName)),
    ]));
    const t = truth(mergedTruthPath);
    const truthKbps = Math.round((t.formatBit || t.streamBit) / 1000);

    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({
      mp3Url: "https://fixtures.test/hls-fmp4/playlist.m3u8",
      qualityLabel: "128kbps",
      durationSec: 12,
    }));
    assert.ok(result, "fMP4 HLS probe must return a result");
    const sent = calls.slice(before);
    assert.ok(sent.some((c) => c.url.endsWith("init.mp4")), "EXT-X-MAP init must be fetched");
    assert.ok(sent.some((c) => c.url.endsWith(".m4s")), "fMP4 segment must be fetched");
    assert.ok(result.bitRateKbps >= 30 && result.bitRateKbps <= 300, `aac must measure sanely, got ${result.bitRateKbps}`);
    assert.ok(
      Math.abs(result.bitRateKbps - truthKbps) <= Math.max(5, truthKbps * 0.15),
      `probe ${result.bitRateKbps}kbps must be close to merged-file truth ${truthKbps}kbps`
    );
  });

  await test("HLS master (variant playlist): هِوپ variant دنبال می‌شود", async () => {
    routes.set("/hls-master.m3u8", () => new Response(
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\n/hls-ts/playlist.m3u8\n",
      { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }
    ));
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({
      mp3Url: "https://fixtures.test/hls-master.m3u8",
      durationSec: 12,
    }));
    assert.ok(result, "master → variant → segment chain must probe");
    const sent = calls.slice(before).map((c) => c.url);
    assert.ok(sent[0].endsWith("/hls-master.m3u8"));
    assert.ok(sent.some((u) => u.endsWith("/hls-ts/playlist.m3u8")), "variant playlist must be fetched");
    assert.ok(sent.some((u) => u.endsWith(".ts")), "segment must be fetched");
    assert.ok(result.bitRateKbps >= 100 && result.bitRateKbps <= 170);
  });

  await test("HLS با EXT-X-BYTERANGE: پشتیبانی نمی‌شود → null (fail-open)", async () => {
    routes.set("/hls-br.m3u8", () => new Response(
      "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\n#EXT-X-BYTERANGE:1000@0\n/hls-ts/seg0.ts\n",
      { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }
    ));
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({
      mp3Url: "https://fixtures.test/hls-br.m3u8",
      durationSec: 12,
    }));
    assert.equal(result, null, "byterange playlists must fail open to null");
    assert.equal(calls.length, before + 1, "no segment fetch for unsupported byterange");
  });

  await test("پلی‌لیست روی URL بدون پسوند (تشخیص با content-type mpegurl)", async () => {
    const result = await m.probeCandidateQuality(cand({
      mp3Url: "https://fixtures.test/plist",
      durationSec: 12,
    }));
    assert.ok(result, "content-type based playlist detection must work");
    assert.ok(result.bitRateKbps >= 100 && result.bitRateKbps <= 170);
  });

  await test("رویداد shadow: claim=320 در برابر measured=128، بدون نشت URL", async () => {
    const lines = await captureEvents(async () => {
      const result = await m.probeCandidateQuality(cand());
      assert.ok(result);
    });
    const ev = lines.find((l) => l.event === "music_quality_probe" && l.status === "success");
    assert.ok(ev, "success event must be emitted in shadow mode");
    assert.equal(ev.stage, "quality_probe");
    assert.equal(ev.claimKbps, 320, "claim from qualityLabel must be logged");
    assert.equal(ev.bitRateKbps, 128, "measured bitrate must be logged");
    assert.equal(ev.source, "soundcloud");
    assert.equal(ev.resultSource, "ffprobe");
    assert.equal(ev.estimated, false);
    assert.ok(!JSON.stringify(ev).includes("fixtures.test"), "URL must not leak");
    assert.ok(!JSON.stringify(ev).includes("mp3Url"));
  });

  await test("بدون هیچ تزریق fetch: خطای شبکه fail-open می‌شود (null)", async () => {
    m.setQualityProbeFetchForTests(null); // globalThis.fetch در این تست‌ها پرتاب می‌کند
    try {
      const result = await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/mp3-128.mp3?stray=1" }));
      assert.equal(result, null, "network failure must fail open to null");
    } finally {
      m.setQualityProbeFetchForTests(fixtureFetch);
    }
  });

  await test("تزریق دستور: URL با کاراکترهای shell هیچ اثری ندارد", async () => {
    const evil = "https://fixtures.test/mp3-128.mp3%3Btouch%20pwned%3Bid";
    const before = calls.length;
    const result = await m.probeCandidateQuality(cand({ mp3Url: evil }));
    // URL باید یا سرو شود یا 404 شود؛ در هر دو حالت نباید crash یا side-effect داشته باشیم
    assert.ok(calls.length > before, "probe must go through the injected fetch only");
    assert.ok(result === null || typeof result.bitRateKbps === "number");
    assert.ok(!existsSync(join(root, "pwned")), "no shell side effect in repo root");
    assert.ok(!existsSync(join(dir, "pwned")), "no shell side effect in temp dir");
  });

  await test("پاک‌سازی temp: هیچ پوشه music-quality-probe-* باقی نمی‌ماند", async () => {
    const leftovers = () => readdirSync(tmpdir()).filter((n) => n.startsWith("music-quality-probe-"));
    const before = leftovers().length;
    await m.probeCandidateQuality(cand());
    await m.probeCandidateQuality(cand({ mp3Url: "https://fixtures.test/m4a-end.m4a", durationSec: 90 }));
    assert.equal(leftovers().length, before, "probe temp dirs must be cleaned in finally");
  });

} finally {
  try { m?.setQualityProbeFetchForTests(null); m?.setRedisForTests(null); } catch { /* ignore */ }
  delete process.env.MUSIC_QUALITY_PROBE;
  delete process.env.MUSIC_QUALITY_PROBE_BYTES;
  delete process.env.MUSIC_QUALITY_PROBE_TIMEOUT_MS;
  globalThis.fetch = __origFetch;
  rmSync(dir, { recursive: true, force: true });
  rmSync(outFile, { force: true });
}
console.log(failures === 0 ? "\nهمهٔ تست‌های qualityProbe سبز شدند. ✅" : `\n${failures} تست ناموفق ❌`);
process.exit(failures === 0 ? 0 : 1);
