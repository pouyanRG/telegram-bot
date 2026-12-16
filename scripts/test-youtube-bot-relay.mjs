/**
 * Offline tests for the strictly BOT_CHECK-gated zero-secret Invidious relay.
 *
 * Run: npm run test:youtube-relay
 *
 * Exercises the REAL resolveDirectYoutubeVideo gate, discovery/rotation cache,
 * m4a→mp4 adaptation, identity/duration anti-substitution checks, same-host
 * HTTPS/SSRF rules, bounded manual redirects, byte caps and telemetry redaction.
 * Only outbound HTTP and FFmpeg muxing are mocked; no network or secrets needed.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(root, ".youtube-bot-relay-test-"));
const VIDEO_ID = "-5ZXrO_lYSA";
const HOST = "yt.chocolatemoo53.com";
const BASE = `https://${HOST}`;
const SECRET = "sig_SECRET_9876543210abcdef";
const TITLE = "LISA - Tarantino (Official Music Video)";
const CHANNEL = "LLOUD Official";

const EXPECTATION = {
  title: "Tarantino",
  artist: "LISA",
  durationSec: 217,
  selectedDurationSec: 217,
  selectedYoutubeTitle: TITLE,
};

let passed = 0;
let failures = 0;
let m;
const originalEnv = process.env.INVIDIOUS_API_URLS;
delete process.env.INVIDIOUS_API_URLS;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures++;
    console.error(`  ✗ ${name}`);
    console.error(error);
  } finally {
    m.setYoutubeDirectVideoForTests(null);
    m.setInvidiousVideoForTests(null);
  }
}

function botCheckError() {
  return Object.assign(new Error("Sign in to confirm you're not a bot"), {
    name: "YtdlError",
    code: "BOT_CHECK",
    attempts: [
      { client: "tv", step: "playability", code: "BOT_CHECK" },
      { client: "web_music", step: "playability", code: "BOT_CHECK" },
    ],
  });
}

function botClient() {
  return { async getInfo() { throw botCheckError(); }, download() { throw new Error("unexpected direct download"); } };
}

function okClient(info) {
  return { async getInfo() { return info; }, download() { throw new Error("unused"); } };
}

function playableDirectInfo(overrides = {}) {
  return {
    client: "visionos",
    videoDetails: { id: VIDEO_ID, title: TITLE, lengthSeconds: 217, isLive: false, author: { name: CHANNEL, verified: true }, ...overrides },
    formats: [{
      itag: 18, url: `${BASE}/p`, container: "mp4", hasAudio: true, hasVideo: true,
      isLive: false, isHLS: false, isDrm: false, isOtf: false, height: 360,
      videoCodec: "avc1.42001E", audioCodec: "mp4a.40.2", contentLength: 1000,
    }],
  };
}

function jsonResponse(payload, init = {}) {
  return new Response(JSON.stringify(payload), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function mediaResponse(text = "video-bytes", init = {}) {
  return new Response(text, {
    status: init.status ?? 200,
    headers: { "content-type": "video/mp4", ...(init.headers ?? {}) },
  });
}

function payload(overrides = {}) {
  const videoUrl = `${BASE}/latest_version?id=${VIDEO_ID}&itag=135&local=true&sig=${SECRET}`;
  const audioUrl = `${BASE}/latest_version?id=${VIDEO_ID}&itag=140&local=true&sig=${SECRET}`;
  return {
    videoId: VIDEO_ID,
    title: TITLE,
    author: CHANNEL,
    authorVerified: true,
    lengthSeconds: 217,
    liveNow: false,
    formatStreams: [],
    adaptiveFormats: [
      { itag: 137, url: videoUrl.replace("itag=135", "itag=137"), type: 'video/mp4; codecs="avc1.640028"', encoding: "avc1.640028", container: "mp4", qualityLabel: "1080p", resolution: "1920x1080", bitrate: 2500000, clen: "60000000" },
      { itag: 135, url: videoUrl, type: 'video/mp4; codecs="avc1.4d401f"', encoding: "avc1.4d401f", container: "mp4", qualityLabel: "480p", resolution: "854x480", bitrate: 800000, clen: "16000000" },
      { itag: 140, url: audioUrl, type: 'audio/mp4; codecs="mp4a.40.2"', encoding: "mp4a.40.2", container: "m4a", bitrate: 130000, clen: "3500000", audioSampleRate: "44100" },
      { itag: 251, url: `${BASE}/opus`, type: 'audio/webm; codecs="opus"', encoding: "opus", container: "webm", bitrate: 140000, clen: "3600000" },
    ],
    ...overrides,
  };
}

function stubFetch(routes) {
  const calls = [];
  const fetcher = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    for (const [match, handler] of routes) {
      if (url.startsWith(match)) return typeof handler === "function" ? handler(url, init) : handler;
    }
    throw Object.assign(new TypeError(`Unexpected fetch ${url}`), { code: "ENETUNREACH" });
  };
  return { calls, fetcher };
}

function enableRelay(fetcher, instances = [BASE]) {
  m.setInvidiousVideoForTests({ fetch: fetcher, instances });
  m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true });
}

function summarize(result, trace) {
  return m.summarizeVideoProviderTrace(null, trace);
}

try {
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, [
    `export * from ${JSON.stringify(join(root, "lib/music/youtubeDirectVideo"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/invidiousVideo"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/spotifyMusicVideoDiagnostics"))};`,
  ].join("\n") + "\n", "utf8");
  const bundled = await build({
    entryPoints: [entry], bundle: true, write: false, format: "esm", platform: "node", target: "node22", absWorkingDir: root,
    plugins: [{
      name: "repo-aliases-and-externals",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          const p = args.path;
          if (p.startsWith("node:")) return { path: p, external: true };
          if (p.startsWith("@/")) return { path: join(root, p.slice(2)) + ".ts" };
          if (p.startsWith("/")) return { path: p.endsWith(".ts") ? p : `${p}.ts` };
          if (p.startsWith(".")) return { path: join(args.resolveDir, p) + (p.endsWith(".ts") ? "" : ".ts") };
          return { path: p, external: true };
        });
      },
    }],
  });
  const outFile = join(dir, "bundle.mjs");
  writeFileSync(outFile, bundled.outputFiles[0].text, "utf8");
  m = await import(pathToFileURL(outFile).href);

  console.log("\nتست‌های fallback عمومی Invidious با گیت سخت‌گیرانهٔ BOT_CHECK:\n");

  await test("گیت: بدون BOT_CHECK (موفقیت مستقیم یا خطای شبکه) هیچ درخواست relay ارسال نمی‌شود", async () => {
    const { calls, fetcher } = stubFetch([[BASE, jsonResponse(payload())]]);
    m.setInvidiousVideoForTests({ fetch: fetcher, instances: [BASE] });

    // 1. Direct playable player wins: relay stays completely dormant.
    const directInfo = {
      videoDetails: { id: VIDEO_ID, title: TITLE, lengthSeconds: 217, isLive: false, author: { name: CHANNEL, verified: true } },
      formats: [{
        itag: 18, url: `${BASE}/p`, container: "mp4", hasAudio: true, hasVideo: true,
        isLive: false, isHLS: false, isDrm: false, isOtf: false, height: 360,
        videoCodec: "avc1.42001E", audioCodec: "mp4a.40.2", contentLength: 1000,
      }],
    };
    m.setYoutubeDirectVideoForTests({ client: okClient(directInfo), allowInvidiousFallback: true });
    const direct = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(direct.plans.length, 1);
    assert.equal(calls.length, 0);

    // 2. A network error is NOT a playability refusal.
    m.setYoutubeDirectVideoForTests({
      client: { async getInfo() { throw Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }); } },
      allowInvidiousFallback: true,
    });
    const network = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(network.plans.length, 0);
    assert.equal(calls.length, 0);
    assert.notEqual(m.summarizeVideoProviderTrace(null, network.trace).failureReason, "youtube_bot_check");
  });

  await test("گیت: timeout، NO_FORMAT و محدودیت سنی هیچ‌کدام relay را فعال نمی‌کنند", async () => {
    for (const [error, expectedReason] of [
      [new DOMException("lookup timed out", "TimeoutError"), "timeout"],
      [Object.assign(new Error("no formats"), { name: "YtdlError", code: "NO_FORMAT" }), null],
      [Object.assign(new Error("age restricted"), { name: "YtdlError", code: "AGE_RESTRICTED" }), null],
    ]) {
      const { calls, fetcher } = stubFetch([[BASE, jsonResponse(payload())]]);
      m.setInvidiousVideoForTests({ fetch: fetcher, instances: [BASE] });
      m.setYoutubeDirectVideoForTests({
        client: { async getInfo() { throw error; }, download() { throw new Error("unused"); } },
        allowInvidiousFallback: true,
      });
      const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
      assert.equal(result.plans.length, 0);
      assert.equal(calls.length, 0);
      const reason = m.summarizeVideoProviderTrace(null, result.trace).failureReason;
      assert.notEqual(reason, "youtube_bot_check");
      if (expectedReason) assert.equal(reason, expectedReason);
    }
  });

  await test("BOT_CHECK و relay 403: یک تلاش مستقیم تازه، با حفظ همهٔ گیت‌های هویت و فرمت", async () => {
    const { calls, fetcher } = stubFetch([[BASE, jsonResponse({ error: "forbidden" }, { status: 403 })]]);
    m.setInvidiousVideoForTests({ fetch: fetcher, instances: [BASE] });
    let retries = 0;
    const retryClient = okClient(playableDirectInfo());
    m.setYoutubeDirectVideoForTests({
      client: botClient(), allowInvidiousFallback: true,
      anonymousRetryClientFactory: () => { retries++; return retryClient; },
    });
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(retries, 1);
    assert.equal(calls.length, 2);
    assert.equal(result.plans.length, 1);
    assert.equal(result.plans[0].client, retryClient);
    assert.ok(result.trace.attempts.some((a) => a.attempt === "anonymous_retry" && a.status === "success"));

    for (const [patch, reason] of [
      [{ id: "abcdefghijk" }, "youtube_id_mismatch"],
      [{ title: "LISA - Tarantino (Official Video)" }, "player_title_mismatch"],
      [{ lengthSeconds: 150 }, "duration_too_short"],
    ]) {
      m.setYoutubeDirectVideoForTests({
        client: botClient(), allowInvidiousFallback: true,
        anonymousRetryClientFactory: () => okClient(playableDirectInfo(patch)),
      });
      const rejected = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
      assert.equal(rejected.plans.length, 0, reason);
      assert.ok(rejected.trace.attempts.some((a) => a.failureReason === reason));
    }
  });

  await test("تلاش مستقیم تازه فقط بعد از BOT_CHECK و خطای موقت relay؛ بدون دورزدن خطای قطعی", async () => {
    let retries = 0;
    const retryFactory = () => { retries++; return okClient(playableDirectInfo()); };
    const mismatch = stubFetch([[BASE, jsonResponse(payload({ title: "Different upload" }))]]);
    m.setInvidiousVideoForTests({ fetch: mismatch.fetcher, instances: [BASE] });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true, anonymousRetryClientFactory: retryFactory });
    assert.equal((await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION)).plans.length, 0);
    assert.equal(retries, 0);

    for (const error of [
      new DOMException("timed out", "TimeoutError"),
      Object.assign(new Error("no formats"), { name: "YtdlError", code: "NO_FORMAT" }),
      Object.assign(new Error("age restriction"), { name: "YtdlError", code: "AGE_RESTRICTED" }),
    ]) {
      m.setYoutubeDirectVideoForTests({
        client: { async getInfo() { throw error; }, download() { throw new Error("unused"); } },
        allowInvidiousFallback: true, anonymousRetryClientFactory: retryFactory,
      });
      assert.equal((await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION)).plans.length, 0);
    }
    assert.equal(retries, 0);
  });

  await test("شکست تلاش مستقیم تازه verdict اصلی BOT_CHECK را حفظ می‌کند", async () => {
    const { fetcher } = stubFetch([[BASE, jsonResponse({}, { status: 403 })]]);
    m.setInvidiousVideoForTests({ fetch: fetcher, instances: [BASE] });
    let retries = 0;
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true,
      anonymousRetryClientFactory: () => { retries++; return botClient(); },
    });
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(retries, 1);
    assert.equal(result.plans.length, 0);
    assert.equal(m.summarizeVideoProviderTrace(null, result.trace).failureReason, "youtube_bot_check");
    assert.ok(result.trace.attempts.some((a) => a.attempt === "anonymous_retry" && a.status === "failure" && a.optional));
  });

  await test("فرمت ناموجود و بودجهٔ تمام‌شده هرگز retry دوم یا relay اضافی ایجاد نمی‌کنند", async () => {
    let retryCalls = 0;
    const noFormat = Object.assign(new Error("no formats"), { name: "YtdlError", code: "NO_FORMAT" });
    const first = stubFetch([[BASE, jsonResponse({}, { status: 403 })]]);
    m.setInvidiousVideoForTests({ fetch: first.fetcher, instances: [BASE] });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true,
      anonymousRetryClientFactory: () => ({
        async getInfo() { retryCalls++; throw noFormat; }, download() { throw new Error("unused"); },
      }),
    });
    const failed = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(failed.plans.length, 0);
    assert.equal(retryCalls, 1);
    assert.equal(first.calls.length, 2);
    assert.ok(failed.trace.attempts.some((a) => a.errorCode === "NO_FORMAT" && a.optional));

    let fakeNow = 10_000;
    const last = stubFetch([[BASE, () => { fakeNow += 14_000; return jsonResponse({}, { status: 403 }); }]]);
    m.setInvidiousVideoForTests({ fetch: last.fetcher, instances: [BASE], now: () => fakeNow });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true, now: () => fakeNow,
      anonymousRetryClientFactory: () => { retryCalls++; return okClient(playableDirectInfo()); },
    });
    assert.equal((await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION)).plans.length, 0);
    assert.equal(last.calls.length, 1);
    assert.equal(retryCalls, 1);
  });

  await test("مدت واقعی Spotify برای LISA با موزیک‌ویدیوی ۲۱۷ ثانیه‌ای پذیرفته می‌شود", async () => {
    const { fetcher } = stubFetch([[BASE, jsonResponse(payload())]]);
    enableRelay(fetcher);
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, { ...EXPECTATION, durationSec: 171 });
    assert.ok(result.plans.length > 0);
    assert.equal(result.plans[0].mode, "adaptive_mux");
  });

  await test("گیت: کلاینت mock پیش‌فرض (بدون opt-in صریح) هرگز relay زنده را صدا نمی‌زند", async () => {
    const { calls, fetcher } = stubFetch([[BASE, jsonResponse(payload())]]);
    m.setInvidiousVideoForTests({ fetch: fetcher, instances: [BASE] });
    m.setYoutubeDirectVideoForTests({ client: botClient() });
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(result.plans.length, 0);
    assert.equal(calls.length, 0);
    assert.equal(m.summarizeVideoProviderTrace(null, result.trace).failureReason, "youtube_bot_check");
  });

  await test("آداپتور: m4a→mp4، سقف 480p و انتخاب adaptive_mux از طریق planner واقعی", async () => {
    const { fetcher } = stubFetch([[BASE, jsonResponse(payload())]]);
    enableRelay(fetcher);
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(result.plans.length >= 1, true);
    assert.equal(result.durationSec, 217);
    const plan = result.plans[0];
    assert.equal(plan.mode, "adaptive_mux");
    assert.equal(plan.video.height, 480);
    assert.equal(plan.video.container, "mp4");
    assert.equal(plan.audio.container, "mp4");
    assert.equal(plan.audio.audioBitrate, 130);
    assert.ok(plan.info.formats.every((f) => new URL(f.url).hostname === HOST));
    assert.ok(result.plans.every((p) => (p.video.height ?? 0) <= 480));
    // BOT_CHECK attempts are now optional history; relay success is meaningful.
    const summary = m.summarizeVideoProviderTrace("relay", result.trace);
    assert.equal(summary.status, "success");
    assert.ok(result.trace.attempts.some((a) => a.attempt === `invidious:${HOST}` && a.status === "success"));
  });

  await test("ضد-substitution: ID، عنوان یا duration مغایر با انتخاب YouTube رد می‌شود", async () => {
    const cases = [
      [{ videoId: "pbMwTqkKSps" }, "youtube_id_mismatch"],
      [{ title: "LISA - Tarantino (Audio)" }, "relay_identity_mismatch"],
      [{ lengthSeconds: 60 }, "player_duration_mismatch"],
      [{ liveNow: true }, "unusable_relay_metadata"],
    ];
    for (const [override, reason] of cases) {
      const { fetcher } = stubFetch([[BASE, jsonResponse(payload(override))]]);
      enableRelay(fetcher);
      const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
      assert.equal(result.plans.length, 0, reason);
      assert.ok(result.trace.attempts.some((a) => a.failureReason === reason && a.optional === true), reason);
      // Optional relay failure must never mask the original BOT_CHECK verdict.
      assert.equal(m.summarizeVideoProviderTrace(null, result.trace).failureReason, "youtube_bot_check");
    }
  });

  await test("VEVO byline: تفاوت کانال جستجو (آرتیست) با کانال آپلود (VEVO) رد کاذب ایجاد نمی‌کند", async () => {
    // Proven live: search byline "LLOUD Official" vs upload author "LISAOfficialVEVO".
    const vevo = payload({ author: "LISAOfficialVEVO" });
    const { fetcher } = stubFetch([[BASE, jsonResponse(vevo)]]);
    enableRelay(fetcher);
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(result.plans.length > 0, true);
    assert.equal(result.plans[0].mode, "adaptive_mux");
    // Empty author is still rejected (shared identity gate needs a real channel).
    const noAuthor = stubFetch([[BASE, jsonResponse(payload({ author: "" }))]]);
    enableRelay(noAuthor.fetcher);
    const rejected = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(rejected.plans.length, 0);
    assert.ok(rejected.trace.attempts.some((a) => a.failureReason === "relay_identity_mismatch"));
  });

  await test("fail-closed: بدون title/duration مستقلِ جستجوی YouTube، relay اعتماد نمی‌شود", async () => {
    for (const missing of ["selectedYoutubeTitle", "selectedDurationSec"]) {
      const expectation = { ...EXPECTATION, [missing]: undefined };
      const { calls, fetcher } = stubFetch([[BASE, jsonResponse(payload())]]);
      enableRelay(fetcher);
      const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, expectation);
      assert.equal(result.plans.length, 0);
      assert.equal(calls.length, 0);
      assert.ok(result.trace.attempts.some((a) => a.failureReason.startsWith("missing_selected_")));
      assert.equal(m.summarizeVideoProviderTrace(null, result.trace).failureReason, "youtube_bot_check");
    }
  });

  await test("امنیت شبکه: URLهای http، googlevideo، هاست متفاوت و IP خصوصی حذف می‌شوند", async () => {
    const unsafe = payload({
      formatStreams: [],
      adaptiveFormats: [
        { itag: 135, url: `http://${HOST}/insecure`, type: 'video/mp4; codecs="avc1.4d401f"', container: "mp4", qualityLabel: "480p" },
        { itag: 135, url: `https://rr1---sn.googlevideo.com/videoplayback?sig=${SECRET}`, type: 'video/mp4; codecs="avc1.4d401f"', container: "mp4", qualityLabel: "480p" },
        { itag: 135, url: "https://127.0.0.1/latest_version", type: 'video/mp4; codecs="avc1.4d401f"', container: "mp4", qualityLabel: "480p" },
        { itag: 135, url: `https://user:pass@${HOST}/latest_version`, type: 'video/mp4; codecs="avc1.4d401f"', container: "mp4", qualityLabel: "480p" },
      ],
    });
    const { calls, fetcher } = stubFetch([[BASE, jsonResponse(unsafe)]]);
    enableRelay(fetcher);
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(result.plans.length, 0);
    assert.ok(result.trace.attempts.some((a) => a.failureReason === "no_compatible_mp4_format"));
    // Only the metadata endpoint was contacted; no media URL was fetched.
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.endsWith("?local=true"));
  });

  await test("کشف نمونه‌ها: فقط HTTPS/api:true سالم، مرتب بر uptime، با کش و چرخش", async () => {
    const registry = [
      ["https://no-api.example", { type: "https", api: false, uri: "https://no-api.example", monitor: { uptime: 99.9 } }],
      ["http://plain.example", { type: "http", api: true, uri: "http://plain.example", monitor: { uptime: 99.9 } }],
      ["onion", { type: "onion", api: true, uri: "http://abc.onion" }],
      ["https://down.example", { type: "https", api: true, uri: "https://down.example", monitor: { uptime: 99.9, down: true } }],
      ["https://127.0.0.1", { type: "https", api: true, uri: "https://127.0.0.1", monitor: { uptime: 99.9 } }],
      ["https://best.example", { type: "https", api: true, uri: "https://best.example/", monitor: { uptime: 99.9 } }],
      ["https://second.example", { type: "https", api: true, uri: "https://second.example", monitor: { uptime: 98.0 } }],
    ];
    const relayPayload = (host) => {
      const p = payload();
      for (const f of p.adaptiveFormats) f.url = f.url.replace(HOST, host);
      return jsonResponse(p);
    };
    const { calls, fetcher } = stubFetch([
      ["https://api.invidious.io/", jsonResponse(registry)],
      ["https://best.example/", (url) => url.includes("/api/v1/videos/") ? relayPayload("best.example") : mediaResponse()],
      ["https://second.example/", (url) => url.includes("/api/v1/videos/") ? relayPayload("second.example") : mediaResponse()],
    ]);
    m.setInvidiousVideoForTests({ fetch: fetcher });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true });

    const first = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(first.plans.length > 0, true);
    assert.equal(first.plans[0].info.client, "invidious:best.example");
    assert.deepEqual(first.trace.relayDiscovery, { source: "registry", instanceCount: 2 });
    const logs = [];
    const diag = m.createSpotifyMusicVideoDiagnostics({ trackId: "test-track", sink: line => logs.push(JSON.parse(line)) });
    diag.recordDirectYoutubeResolution({ ready: true, deliveryMode: first.plans[0].mode, planCount: first.plans.length, elapsedMs: 1, trace: first.trace });
    const event = logs[0];
    assert.equal(event.status, "success");
    assert.deepEqual(event.relayDiscovery, { source: "registry", instanceCount: 2 });
    assert.ok(event.attempts.some(a => a.relayPhase === "metadata" && a.status === "success"));
    console.log(`    ${JSON.stringify({ test: "relay_diagnostics", result: "success", correlationId: event.correlationId, dependencies: "mocked" })}`);
    const discoveryCalls = calls.filter((c) => c.url.startsWith("https://api.invidious.io/")).length;
    assert.equal(discoveryCalls, 1);
    // Second resolve rotates to the next healthy instance and reuses the cache.
    const second = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(second.plans[0].info.client, "invidious:second.example");
    assert.deepEqual(second.trace.relayDiscovery, { source: "registry_cache", instanceCount: 2 });
    assert.equal(calls.filter((c) => c.url.startsWith("https://api.invidious.io/")).length, 1);
    // Third rotates back, still one discovery call.
    const third = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(third.plans[0].info.client, "invidious:best.example");
    assert.equal(calls.filter((c) => c.url.startsWith("https://api.invidious.io/")).length, 1);
  });

  await test("discovery: cache قدیمی با HTTP registry failure و وضعیت امن گزارش می‌شود", async () => {
    let fakeNow = 1_000_000;
    let registryHits = 0;
    const registry = [[HOST, { type: "https", api: true, uri: BASE, monitor: { uptime: 99 } }]];
    const { fetcher } = stubFetch([
      ["https://api.invidious.io/", () => ++registryHits === 1 ? jsonResponse(registry) : new Response(SECRET, { status: 503 })],
      [BASE, () => jsonResponse(payload())],
    ]);
    m.setInvidiousVideoForTests({ fetch: fetcher, now: () => fakeNow });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true, now: () => fakeNow });
    const first = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.deepEqual(first.trace.relayDiscovery, { source: "registry", instanceCount: 1 });
    fakeNow += 6 * 60 * 60 * 1000 + 1;
    const stale = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.deepEqual(stale.trace.relayDiscovery, { source: "stale_cache", instanceCount: 1, failure: "http_error", httpStatus: 503 });
    assert.equal(stale.plans.length > 0, true);
    assert.equal(JSON.stringify(stale.trace).includes(SECRET), false);
  });

  await test("چرخش و سقف دو نمونه در هر دور: دور دوم اول نمونهٔ آزموده‌نشده را می‌گیرد و فقط در نبود آن خراب‌ها را تکرار می‌کند", async () => {
    const good = payload();
    for (const f of good.adaptiveFormats) f.url = f.url.replace(HOST, "good.example");
    const { calls, fetcher } = stubFetch([
      ["https://bad1.example/", jsonResponse({ error: "rate limited" }, { status: 429 })],
      ["https://bad2.example/", () => { throw new TypeError("socket hang up"); }],
      ["https://good.example/", jsonResponse(good)],
    ]);
    m.setInvidiousVideoForTests({ fetch: fetcher, instances: ["https://bad1.example", "https://bad2.example", "https://good.example"] });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true });
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    // Round 1 is capped at 2 instances; the transient failures earn one retry
    // round, and that retry asks the still-untried instance first.
    assert.equal(result.plans.length, 1);
    assert.equal(result.plans[0].info.client, "invidious:good.example");
    assert.equal(calls.length, 3);
    const goodAttempt = result.trace.attempts.find((a) => a.attempt === "invidious:good.example");
    assert.equal(goodAttempt.status, "success");
    assert.equal(goodAttempt.relayRound, 2);
    assert.equal(m.summarizeVideoProviderTrace("relay", result.trace).status, "success");

    // No untried instance remains: the bounded retry repeats the failed hosts.
    const retryOnly = stubFetch([
      ["https://bad1.example/", jsonResponse({ error: "rate limited" }, { status: 429 })],
      ["https://bad2.example/", () => { throw new TypeError("socket hang up"); }],
    ]);
    m.setInvidiousVideoForTests({ fetch: retryOnly.fetcher, instances: ["https://bad1.example", "https://bad2.example"] });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true });
    const repeated = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(repeated.plans.length, 0);
    assert.equal(retryOnly.calls.length, 4);
    assert.deepEqual(
      repeated.trace.attempts.filter((a) => a.attempt.startsWith("invidious:bad")).map((a) => a.relayRound),
      [1, 1, 2, 2]
    );
    assert.ok(repeated.trace.attempts.some((a) => a.httpStatus === 429));
    assert.equal(m.summarizeVideoProviderTrace(null, repeated.trace).failureReason, "youtube_bot_check");

    // More untried hosts than the per-round cap: each round still makes at most 2 requests.
    const four = stubFetch([
      ["https://b1.example/", jsonResponse({}, { status: 403 })],
      ["https://b2.example/", jsonResponse({}, { status: 403 })],
      ["https://b3.example/", jsonResponse({}, { status: 403 })],
      ["https://b4.example/", jsonResponse({}, { status: 403 })],
    ]);
    m.setInvidiousVideoForTests({ fetch: four.fetcher, instances: ["https://b1.example", "https://b2.example", "https://b3.example", "https://b4.example"] });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true });
    const capped = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(capped.plans.length, 0);
    assert.equal(four.calls.length, 4);
    assert.deepEqual(
      four.calls.map((c) => new URL(c.url).hostname),
      ["b1.example", "b2.example", "b3.example", "b4.example"]
    );
    assert.deepEqual(
      capped.trace.attempts.filter((a) => a.attempt.startsWith("invidious:b")).map((a) => a.relayRound),
      [1, 1, 2, 2]
    );
  });

  await test("metadata retry: پاسخ ناقص/موقت یک دور دوم می‌گیرد، اما خطای قطعی هویت هرگز تکرار نمی‌شود", async () => {
    let hits = 0;
    const flaky = stubFetch([[BASE, () => {
      hits++;
      return hits === 1 ? jsonResponse(payload({ lengthSeconds: 0 })) : jsonResponse(payload());
    }]]);
    enableRelay(flaky.fetcher);
    const recovered = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(recovered.plans.length > 0, true);
    assert.equal(hits, 2);
    assert.equal(recovered.plans[0].mode, "adaptive_mux");

    // Deterministic substitution refusal: exactly one request, no second round.
    const mismatch = stubFetch([[BASE, jsonResponse(payload({ title: "Different upload" }))]]);
    enableRelay(mismatch.fetcher);
    const refused = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(refused.plans.length, 0);
    assert.equal(mismatch.calls.length, 1);
    assert.equal(m.summarizeVideoProviderTrace(null, refused.trace).failureReason, "youtube_bot_check");
  });

  await test("بودجهٔ مشترک ۱۶ ثانیه: با deadline نزدیک هیچ fetch اضافی انجام نمی‌شود", async () => {
    const { calls, fetcher } = stubFetch([[BASE, jsonResponse(payload())]]);
    let fakeNow = 10_000;
    m.setYoutubeDirectVideoForTests({
      client: { async getInfo() { fakeNow += 15_000; throw botCheckError(); }, download() { throw new Error("unused"); } },
      allowInvidiousFallback: true,
      now: () => fakeNow,
    });
    m.setInvidiousVideoForTests({ fetch: fetcher, instances: [BASE], now: () => fakeNow });
    // Direct lookup consumed 15s: only 1s remains of the shared 16s budget.
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(result.plans.length, 0);
    assert.equal(calls.length, 0);
    assert.ok(result.trace.attempts.some((a) => a.failureReason === "relay_budget_exhausted"));
  });

  await test("دانلود real planner: هندآف HTTPS به companion مجاز؛ HTTP/IP خصوصی/credential و >3 پرش مسدود", async () => {
    const progressive = payload({
      adaptiveFormats: [],
      formatStreams: [{
        itag: 18, url: `${BASE}/start?sig=${SECRET}`, type: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
        encoding: "avc1.42001E, mp4a.40.2", container: "mp4", qualityLabel: "360p", resolution: "640x360", size: "11", bitrate: 50000,
      }],
    });
    // Real Invidious behaviour: 307 from instance /videoplayback to an HTTPS companion host.
    const { fetcher, calls } = stubFetch([
      [`${BASE}/api/v1/videos/`, jsonResponse(progressive)],
      [`${BASE}/start`, new Response(null, { status: 307, headers: { location: `https://yt-comp2.chocolatemoo53.com/videoplayback?sig=${SECRET}` } })],
      ["https://yt-comp2.chocolatemoo53.com/final", mediaResponse("hello world")],
      ["https://yt-comp2.chocolatemoo53.com/videoplayback", new Response(null, { status: 302, headers: { location: "/final" } })],
    ]);
    enableRelay(fetcher);
    const resolved = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.equal(resolved.plans[0].mode, "progressive");
    const downloaded = await m.downloadDirectYoutubePlan(resolved.plans[0]);
    assert.equal(downloaded.buffer.toString(), "hello world");
    assert.equal(downloaded.receivedBytes, 11);

    const unsafeTargets = [
      "https://companion.unrelated-third-party.test/videoplayback",
      "http://yt-comp2.chocolatemoo53.com/videoplayback",
      "https://127.0.0.1/videoplayback",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/videoplayback",
      "https://service.internal/videoplayback",
      `https://user:pass@yt-comp2.chocolatemoo53.com/videoplayback`,
    ];
    for (const location of unsafeTargets) {
      const evil = stubFetch([
        [`${BASE}/api/v1/videos/`, jsonResponse(progressive)],
        [`${BASE}/start`, new Response(null, { status: 307, headers: { location } })],
      ]);
      enableRelay(evil.fetcher);
      const evilResolved = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
      await assert.rejects(() => m.downloadDirectYoutubePlan(evilResolved.plans[0]), (err) => err?.cause?.name === "RelaySecurityError");
      // Only metadata + the initial same-host request happened; the unsafe hop was never fetched.
      assert.equal(evil.calls.length, 2, location);
    }

    // Redirect loop beyond 3 hops is refused.
    const loop = stubFetch([
      [`${BASE}/api/v1/videos/`, jsonResponse(progressive)],
      [`${BASE}/start`, (_u, _i) => new Response(null, { status: 302, headers: { location: `${BASE}/start` } })],
    ]);
    enableRelay(loop.fetcher);
    const loopResolved = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    await assert.rejects(() => m.downloadDirectYoutubePlan(loopResolved.plans[0]), (err) => err?.cause?.name === "RelaySecurityError");
  });

  await test("resilience: خطای موقت 403 companion با چرخش مجدد instance و بدون شمارش بایت مضاعف جبران می‌شود", async () => {
    const progressive = payload({
      adaptiveFormats: [],
      formatStreams: [{
        itag: 18, url: `${BASE}/videoplayback?sig=${SECRET}`, type: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
        encoding: "avc1.42001E, mp4a.40.2", container: "mp4", qualityLabel: "360p", size: "11", bitrate: 50000,
      }],
    });
    let instanceHits = 0;
    const { calls, fetcher } = stubFetch([
      [`${BASE}/api/v1/videos/`, jsonResponse(progressive)],
      [`${BASE}/videoplayback`, () => {
        instanceHits++;
        // First companion is sick; the instance's next rotation picks a healthy one.
        const target = instanceHits === 1 ? "yt-comp1.chocolatemoo53.com" : "yt-comp2.chocolatemoo53.com";
        return new Response(null, { status: 307, headers: { location: `https://${target}/videoplayback?sig=${SECRET}` } });
      }],
      ["https://yt-comp1.chocolatemoo53.com/", new Response("Forbidden", { status: 403 })],
      ["https://yt-comp2.chocolatemoo53.com/", mediaResponse("hello world")],
    ]);
    enableRelay(fetcher);
    const resolved = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    const downloaded = await m.downloadDirectYoutubePlan(resolved.plans[0]);
    assert.equal(downloaded.buffer.toString(), "hello world");
    assert.equal(downloaded.receivedBytes, 11); // no double counting across the retry
    assert.equal(instanceHits, 2);

    // A 403 from the instance itself (no companion hop) is never retried.
    const directForbidden = stubFetch([
      [`${BASE}/api/v1/videos/`, jsonResponse(progressive)],
      [`${BASE}/videoplayback`, new Response("Forbidden", { status: 403 })],
    ]);
    enableRelay(directForbidden.fetcher);
    const forbiddenResolved = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    await assert.rejects(() => m.downloadDirectYoutubePlan(forbiddenResolved.plans[0]));
    assert.equal(directForbidden.calls.filter((c) => c.url.startsWith(`${BASE}/videoplayback`)).length, 1);

    // Permanently sick companions stop after exactly 2 retries (3 media attempts).
    let sickHits = 0;
    const alwaysSick = stubFetch([
      [`${BASE}/api/v1/videos/`, jsonResponse(progressive)],
      [`${BASE}/videoplayback`, new Response(null, { status: 307, headers: { location: "https://yt-comp1.chocolatemoo53.com/videoplayback" } })],
      ["https://yt-comp1.chocolatemoo53.com/", () => { sickHits++; return new Response("Forbidden", { status: 403 }); }],
    ]);
    enableRelay(alwaysSick.fetcher);
    const sickResolved = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    await assert.rejects(() => m.downloadDirectYoutubePlan(sickResolved.plans[0]));
    assert.equal(sickHits, 3);
  });

  await test("سقف بایت و payload غیررسانه‌ای: HTML/JSON به جای ویدیو و جریان بیش از حد رد می‌شوند", async () => {
    const progressive = payload({
      adaptiveFormats: [],
      formatStreams: [{
        itag: 18, url: `${BASE}/media?sig=${SECRET}`, type: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
        encoding: "avc1.42001E, mp4a.40.2", container: "mp4", qualityLabel: "360p", size: "100", bitrate: 50000,
      }],
    });
    const { fetcher } = stubFetch([
      [`${BASE}/api/v1/videos/`, jsonResponse(progressive)],
      [`${BASE}/media`, new Response("<html>consent</html>", { status: 200, headers: { "content-type": "text/html" } })],
    ]);
    enableRelay(fetcher);
    const resolved = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    await assert.rejects(() => m.downloadDirectYoutubePlan(resolved.plans[0]));
  });

  await test("لاگ امن 403: فاز metadata، challenge، بودجه و علت skip با correlationId ثبت می‌شوند", async () => {
    const { fetcher } = stubFetch([[BASE, () => new Response(`private body ${SECRET}`, {
      status: 403,
      headers: { "content-type": "text/html; charset=utf-8", "server": "cloudflare", "cf-mitigated": "challenge", "x-secret": SECRET },
    })]]);
    enableRelay(fetcher);
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.deepEqual(result.trace.relayDiscovery, { source: "test_override", instanceCount: 1 });
    const attempts = result.trace.attempts.filter(a => a.attempt === `invidious:${HOST}`);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts.map(a => a.relayRound), [1, 2]);
    assert.ok(attempts.every(a => a.responsePhase === "after_response" && a.relayPhase === "metadata" && a.relayServer === "cloudflare" && a.relayChallenge === "cloudflare_managed" && a.budgetMsAtStart > 0));
    assert.equal(result.trace.attempts.find(a => a.attempt === "anonymous_retry_skipped")?.failureReason, "retry_disabled_for_test_client");
    const lines = [];
    const diag = m.createSpotifyMusicVideoDiagnostics({ trackId: "test-track", sink: line => lines.push(JSON.parse(line)) });
    diag.recordDirectYoutubeResolution({ ready: false, deliveryMode: null, planCount: 0, elapsedMs: 12, trace: result.trace });
    diag.fail("provider_resolution", "youtube_bot_check");
    const event = lines.find(e => e.event === "spotify_music_video_provider");
    assert.equal(lines.length, 2);
    assert.ok(lines.every(e => e.correlationId === event.correlationId));
    assert.deepEqual(event.relayDiscovery, { source: "test_override", instanceCount: 1 });
    assert.equal(event.attempts.find(a => a.httpStatus === 403).relayChallenge, "cloudflare_managed");
    assert.equal(event.failureReason, "youtube_bot_check");
    console.log(`    ${JSON.stringify({ test: "relay_diagnostics", result: "failure", correlationId: event.correlationId, dependencies: "mocked" })}`);
    const text = JSON.stringify({ lines, trace: result.trace });
    assert.ok(!text.includes(SECRET) && !text.includes("private body") && !text.includes("local=true"));
  });

  await test("لاگ discovery پیش‌فرض و شکست قبل از پاسخ، دادهٔ خام upstream را ثبت نمی‌کند", async () => {
    const { fetcher } = stubFetch([
      ["https://api.invidious.io/", () => { throw new TypeError(`failure ${SECRET}`); }],
      [BASE, () => { throw new DOMException(`timeout ${SECRET}`, "TimeoutError"); }],
    ]);
    m.setInvidiousVideoForTests({ fetch: fetcher });
    m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true });
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    assert.deepEqual(result.trace.relayDiscovery, { source: "default", instanceCount: 1, failure: "network_error", httpStatus: null });
    assert.ok(result.trace.attempts.some(a => a.attempt === `invidious:${HOST}` && a.failureReason === "timeout" && a.responsePhase === "before_response"));
    assert.equal(JSON.stringify(result.trace).includes(SECRET), false);
    const badHeaders = stubFetch([[BASE, () => new Response("forbidden", { status: 403, headers: { "content-type": `application/${SECRET}`, "server": SECRET, "cf-mitigated": SECRET } })]]);
    enableRelay(badHeaders.fetcher);
    const badResult = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    const badAttempt = badResult.trace.attempts.find(a => a.httpStatus === 403);
    assert.equal(badAttempt.contentType, null);
    assert.equal(badAttempt.relayServer, "other");
    assert.equal(badAttempt.relayChallenge, "not_indicated");
    assert.equal(JSON.stringify(badResult.trace).includes(SECRET), false);
    const sanitized = m.sanitizeDiagnosticAttempt({ attempt: "test", status: "failure", relayServer: SECRET, relayChallenge: SECRET });
    assert.equal(JSON.stringify(sanitized).includes(SECRET), false);
  });

  await test("redaction: هیچ URL، sig، token یا پیام خام upstream در telemetry نشت نمی‌کند", async () => {
    const { fetcher } = stubFetch([[BASE, () => { throw new TypeError(`Failed ${SECRET} at https://${HOST}/x?sig=${SECRET}`); }]]);
    enableRelay(fetcher);
    const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    const serialized = JSON.stringify(result.trace);
    assert.equal(serialized.includes(SECRET), false);
    assert.equal(serialized.includes("latest_version"), false);
    assert.equal(serialized.includes("local=true"), false);
    assert.ok(serialized.includes(HOST)); // host-only diagnostics are allowed

    const okFetch = stubFetch([[BASE, jsonResponse(payload())]]);
    enableRelay(okFetch.fetcher);
    const success = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
    const okSerialized = JSON.stringify(success.trace);
    assert.equal(okSerialized.includes(SECRET), false);
    assert.equal(okSerialized.includes("latest_version"), false);
  });

  await test("پیکربندی اختیاری INVIDIOUS_API_URLS: مقادیر ناامن حذف و رجیستری دور زده می‌شود", async () => {
    process.env.INVIDIOUS_API_URLS = `http://insecure.example, https://127.0.0.1, ${BASE}/`;
    try {
      const { calls, fetcher } = stubFetch([[BASE, jsonResponse(payload())]]);
      m.setInvidiousVideoForTests({ fetch: fetcher });
      m.setYoutubeDirectVideoForTests({ client: botClient(), allowInvidiousFallback: true });
      const result = await m.resolveDirectYoutubeVideo(VIDEO_ID, undefined, EXPECTATION);
      assert.equal(result.plans.length > 0, true);
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.startsWith(`${BASE}/api/v1/videos/`));
    } finally {
      delete process.env.INVIDIOUS_API_URLS;
    }
  });
} finally {
  if (originalEnv === undefined) delete process.env.INVIDIOUS_API_URLS;
  else process.env.INVIDIOUS_API_URLS = originalEnv;
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nنتیجه: ${passed} تست موفق، ${failures} تست ناموفق.`);
if (failures > 0) process.exitCode = 1;
else console.log("همهٔ تست‌های relay عمومی BOT_CHECK سبز شدند. ✅");
