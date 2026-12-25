/**
 * Unit + integration tests for Spotify Music Video Diagnostic Logging.
 *
 * Run: npm run test:music-video-diagnostics
 *
 * Uses the real callback orchestration, Spotify metadata parser, YouTube
 * scorer, all four video resolvers, downloader, two-layer cache and Grammy
 * error type. Only outbound HTTP, YouTube search, Redis/DB and Telegram Context
 * are mocked; no external credentials or network access are required.
 */
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const dir = mkdtempSync(join(root, ".spotify-mv-diag-test-"));
const TRACK_ID = "4cOdK2wGLETKBW3PvgPWqT";
const TRACK_HASH = createHash("sha256").update(TRACK_ID).digest("hex");
const CACHE_KEY = `music:video:spotify:${TRACK_ID}`;
const YT_ID = "dQw4w9WgXcQ";
const YT_URL = `https://www.youtube.com/watch?v=${YT_ID}`;
const SECRET_TOKEN = "secret_bot_token_1234567890abcdef";
const SECRET_API_KEY = "AIzaSy_TEST_SECRET_KEY_1234567890";
const SECRET_SIGNATURE = "signed_secret_signature_987654321";
const HARDCODED_PROVIDER_KEY = "dfcb6d76f2f6a9894gjkege8a4ab232222";
const CACHED_FILE_ID = "BAAC_secret_cached_telegram_file_id_123456";
const NEW_FILE_ID = "BAAC_new_secret_telegram_file_id_987654";
const URLS = {
  progressive: `https://media.example.test/progressive.mp4?sig=${SECRET_SIGNATURE}&token=${SECRET_TOKEN}`,
  ocean: `https://media.example.test/ocean.mp4?X-Amz-Signature=${SECRET_SIGNATURE}`,
  savetube: `https://media.example.test/savetube.mp4?api_key=${SECRET_API_KEY}`,
  cobalt: `https://media.example.test/cobalt.mp4?signature=${SECRET_SIGNATURE}`,
  directVideo: `https://media.example.test/direct-video.mp4?sig=${SECRET_SIGNATURE}`,
  directAudio: `https://media.example.test/direct-audio.m4a?sig=${SECRET_SIGNATURE}`,
};
const FORBIDDEN_LOG_VALUES = [
  TRACK_ID,
  YT_ID,
  "aaaaaaaaaaa",
  "bbbbbbbbbbb",
  "ccccccccccc",
  "ddddddddddd",
  SECRET_TOKEN,
  SECRET_API_KEY,
  SECRET_SIGNATURE,
  HARDCODED_PROVIDER_KEY,
  CACHED_FILE_ID,
  NEW_FILE_ID,
  ...Object.values(URLS),
  "https://",
  "http://",
];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REQUIRED_FIELDS = ["event", "correlationId", "stage", "status", "timestamp", "elapsedMs", "failureReason"];

let failures = 0;
let passed = 0;
let m;
const originalFetch = globalThis.fetch;

function box(type, payload = Buffer.alloc(0)) {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 4, "ascii");
  payload.copy(out, 8);
  return out;
}

const MP4 = Buffer.concat([
  box("ftyp", Buffer.from("isom\0\0\x02\0isomiso2", "ascii")),
  box("moov"),
  box("mdat", Buffer.from([0, 0, 0, 1, 9, 16, 1, 2, 3, 4])),
]);
const ALT_MP4 = Buffer.concat([
  MP4.subarray(0, 24),
  box("moov"),
  box("mdat", Buffer.from([0, 0, 0, 1, 9, 16, 4, 3, 2, 1, 9, 8, 7])),
]);
const VERIFIED_CACHE = {
  youtubeId: YT_ID,
  youtubeDurationSec: 240,
  actualDurationSec: 240,
  expectedDurationSec: 240,
};
function verifiedCacheEntry(patch = {}) {
  return {
    version: 2,
    fileId: CACHED_FILE_ID,
    expiresAt: Date.now() + 60_000,
    ...VERIFIED_CACHE,
    ...patch,
  };
}
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 7)]);
const HTML = Buffer.from(`<!doctype html><html>token=${SECRET_TOKEN}</html>`);

function jsonRes(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function mediaRes(body, contentType = "video/mp4", status = 200, extraHeaders = {}) {
  const size = body?.byteLength ?? body?.length ?? 0;
  return new Response(body, {
    status,
    headers: { "content-type": contentType, "content-length": String(size), ...extraHeaders },
  });
}

function encryptSaveTube(value) {
  const iv = randomBytes(16);
  const key = Buffer.from("C5D58EF67A7584E4A29F6C35BBC4EB12", "hex");
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([iv, cipher.update(JSON.stringify(value), "utf8"), cipher.final()]).toString("base64");
}

const OFFICIAL_VIDEO = {
  id: YT_ID,
  title: "M83 - Midnight City (Official Music Video)",
  url: YT_URL,
  duration: 240_000,
  live: false,
  shorts: false,
  views: 900_000_000,
  channel: { name: "M83", verified: true },
  music: [{ title: "Midnight City", artist: "M83" }],
};
const DEFAULT_SEARCH_RESULTS = [
  OFFICIAL_VIDEO,
  {
    ...OFFICIAL_VIDEO,
    id: "aaaaaaaaaaa",
    title: "M83 - Midnight City",
    url: "https://www.youtube.com/watch?v=aaaaaaaaaaa",
  },
  {
    ...OFFICIAL_VIDEO,
    id: "bbbbbbbbbbb",
    title: "M83 - Midnight City (Official Audio)",
    channel: { name: "M83 - Topic", verified: false },
  },
  {
    ...OFFICIAL_VIDEO,
    id: "ccccccccccc",
    title: "Other Artist - Another Song (Official Music Video)",
    channel: { name: "Other Artist", verified: true },
    music: [{ title: "Another Song", artist: "Other Artist" }],
  },
  {
    ...OFFICIAL_VIDEO,
    id: "ddddddddddd",
    title: "M83 - Midnight City (Extended Live Version)",
    duration: 600_000,
  },
];

function spotifyEmbedHtml() {
  const data = {
    props: { pageProps: { state: { data: { entity: {
      name: "Midnight City",
      artists: [{ name: "M83" }],
      duration: 240_000,
    } } } } },
  };
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></html>`;
}

function createCache(options = {}) {
  const redisValues = new Map(options.redisValues ?? []);
  const dbValues = new Map(options.dbValues ?? []);
  const calls = { redisGet: 0, redisSet: 0, redisDel: 0, dbRead: 0, dbWrite: 0, dbDelete: 0 };
  const failure = (fallback) => Object.assign(new Error(`secret=${SECRET_TOKEN} url=${URLS.progressive}`), {
    code: "ECONNRESET",
    ...fallback,
  });
  const redis = options.noRedis ? null : {
    async get(key) {
      calls.redisGet++;
      if (options.redisGetError) throw failure({ name: "RedisError" });
      if (options.hangRedisGet) return new Promise(() => {});
      return redisValues.get(key) ?? null;
    },
    async set(key, value) {
      calls.redisSet++;
      if (options.redisSetError) throw failure({ name: "RedisError" });
      redisValues.set(key, value);
      return "OK";
    },
    async del(key) {
      calls.redisDel++;
      if (options.redisDelError) throw failure({ name: "RedisError" });
      redisValues.delete(key);
      return 1;
    },
  };
  const db = {
    select() {
      return {
        from() {
          return {
            where() {
              return {
                async limit() {
                  calls.dbRead++;
                  if (options.dbReadError) throw failure({ name: "DatabaseError", code: "XX000" });
                  if (options.hangDbRead) return new Promise(() => {});
                  const row = dbValues.get(CACHE_KEY);
                  return row ? [row] : [];
                },
              };
            },
          };
        },
      };
    },
    insert() {
      return {
        values(value) {
          return {
            async onConflictDoUpdate({ set }) {
              calls.dbWrite++;
              if (options.dbWriteError) throw failure({ name: "DatabaseError", code: "XX000" });
              dbValues.set(CACHE_KEY, { key: CACHE_KEY, data: set.data, updatedAt: set.updatedAt });
            },
          };
        },
      };
    },
    delete() {
      return {
        async where() {
          calls.dbDelete++;
          if (options.dbDeleteError) throw failure({ name: "DatabaseError", code: "XX000" });
          dbValues.delete(CACHE_KEY);
        },
      };
    },
  };
  m.setRedisForTests(redis);
  m.setDbForTests(db);
  return {
    calls,
    redisValues,
    dbValues,
    seedRedis(value) { redisValues.set(CACHE_KEY, value); },
    seedDb(data, updatedAt = new Date()) { dbValues.set(CACHE_KEY, { key: CACHE_KEY, data, updatedAt }); },
  };
}

function providerMode(config, fallbackUrl) {
  return config ?? { kind: "success", url: fallbackUrl };
}

function directFormat(patch = {}) {
  const hasAudio = patch.hasAudio ?? true;
  const hasVideo = patch.hasVideo ?? true;
  return {
    itag: 18,
    mimeType: hasVideo ? "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"" : "audio/mp4; codecs=\"mp4a.40.2\"",
    container: "mp4",
    codecs: hasVideo ? "avc1.42001E, mp4a.40.2" : "mp4a.40.2",
    videoCodec: hasVideo ? "avc1.42001E" : undefined,
    audioCodec: hasAudio ? "mp4a.40.2" : undefined,
    audioBitrate: hasAudio ? 128 : undefined,
    isDrc: false,
    hasAudio,
    hasVideo,
    isLive: false,
    isHLS: false,
    isDrm: false,
    isOtf: false,
    client: "visionos",
    bitrate: 500_000,
    averageBitrate: 500_000,
    width: hasVideo ? 640 : undefined,
    height: hasVideo ? 360 : undefined,
    qualityLabel: hasVideo ? "360p" : undefined,
    approxDurationMs: 240_000,
    url: URLS.progressive,
    ...patch,
  };
}

function directAdaptivePair({ sabr = false, videoBytes, audioBytes } = {}) {
  return [
    directFormat({
      itag: 135, hasAudio: false, hasVideo: true, audioCodec: undefined, audioBitrate: undefined,
      width: 854, height: 480, qualityLabel: "480p", bitrate: 900_000, averageBitrate: 900_000,
      contentLength: videoBytes, url: sabr ? undefined : URLS.directVideo,
    }),
    directFormat({
      itag: 140, hasAudio: true, hasVideo: false, videoCodec: undefined,
      width: undefined, height: undefined, qualityLabel: undefined,
      bitrate: 128_000, averageBitrate: 128_000,
      contentLength: audioBytes, url: sabr ? undefined : URLS.directAudio,
    }),
  ];
}

function directInfo(formats, client = "visionos", details = {}) {
  return {
    videoDetails: {
      id: YT_ID,
      lengthSeconds: 240,
      title: "M83 - Midnight City (Official Music Video)",
      isLive: false,
      ...details,
      author: { name: "M83", verified: true, ...(details.author ?? {}) },
    },
    relatedVideos: [],
    playerResponse: { playabilityStatus: { status: "OK" } },
    formats,
    captionTracks: [],
    client,
    expiresAt: Date.now() + 300_000,
    playableAt: 0,
    sabr: formats.some((format) => format.url === undefined)
      ? { url: `https://sabr.example.test/stream?sig=${SECRET_SIGNATURE}`, config: "safe-test-config" }
      : undefined,
  };
}

function ytdlLookupError(code, attempts = []) {
  return Object.assign(new Error(`private lookup failure ${SECRET_TOKEN} ${URLS.progressive}`), {
    name: "YtdlError",
    code,
    attempts,
  });
}

function botCheckLookupError() {
  return ytdlLookupError("BOT_CHECK", [
    { client: "visionos", signedIn: false, step: "playability", code: "BOT_CHECK" },
    { client: "web_embedded", signedIn: false, step: "playability", code: "BOT_CHECK" },
  ]);
}

function sessionMockClient({ clientName = "web_embedded", formats, details, getInfoError, onGetInfo } = {}) {
  const calls = { getInfo: 0, downloads: [], signals: [] };
  return {
    calls,
    async getInfo(videoId, { signal } = {}) {
      calls.getInfo++;
      calls.signals.push(signal);
      signal?.throwIfAborted();
      assert.equal(videoId, YT_ID);
      onGetInfo?.(signal);
      if (getInfoError) throw getInfoError;
      return directInfo(formats ?? [directFormat({ client: clientName })], clientName, details);
    },
    download(_info, { format, signal } = {}) {
      calls.downloads.push(format.itag);
      const stream = Readable.from((async function* () {
        signal?.throwIfAborted();
        yield MP4;
      })());
      return signal ? addAbortSignal(signal, stream) : stream;
    },
  };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return server.address().port;
}

function installDirectYoutube(options, calls) {
  const direct = options.direct ?? {};
  const formats = direct.formats ?? [directFormat()];
  calls.direct = { getInfo: 0, downloads: [], downloadSignals: [], mux: [], formats };
  const muxOutputs = [...(direct.muxOutputs ?? [])];
  const client = {
    async getInfo(videoId, { signal } = {}) {
      calls.direct.getInfo++;
      calls.providerStarts.push("youtube-direct");
      signal?.throwIfAborted();
      assert.equal(videoId, YT_ID);
      if (direct.getInfoError) throw direct.getInfoError;
      return directInfo(formats, direct.client ?? "visionos", direct.videoDetails);
    },
    download(_info, { format, signal } = {}) {
      calls.direct.downloads.push(format.itag);
      calls.direct.downloadSignals.push(signal);
      const mediaKey = format.url ?? `sabr:${format.itag}`;
      calls.downloads.push(mediaKey);
      const configured = Object.hasOwn(direct.payloads ?? {}, format.itag)
        ? direct.payloads[format.itag]
        : format.url && Object.hasOwn(options.downloads ?? {}, format.url)
          ? options.downloads[format.url]
          : format.hasVideo ? MP4 : Buffer.from("test-aac-audio");
      const attachSignal = (stream) => signal ? addAbortSignal(signal, stream) : stream;
      if (configured instanceof Readable) return attachSignal(configured);
      if (configured && typeof configured !== "string" && typeof configured[Symbol.asyncIterator] === "function") {
        return attachSignal(Readable.from(configured));
      }
      return attachSignal(Readable.from((async function* () {
        signal?.throwIfAborted();
        if (configured instanceof Error) throw configured;
        if (configured?.kind === "http") {
          throw Object.assign(new Error(`HTTP ${configured.status ?? 502} ${SECRET_TOKEN}`), {
            name: "YtdlError",
            code: "REQUEST_FAILED",
          });
        }
        if (configured?.kind === "empty") return;
        if (configured?.kind === "html") { yield HTML; return; }
        if (configured?.kind === "webm") { yield WEBM; return; }
        yield Buffer.isBuffer(configured) ? configured : MP4;
      })()));
    },
  };
  const mux = async ({ videoPath, audioPath, outputPath }) => {
    const video = readFileSync(videoPath);
    const audio = readFileSync(audioPath);
    assert.ok(video.length > 0 && audio.length > 0, "both local adaptive inputs must reach ffmpeg");
    calls.direct.mux.push({ directory: join(videoPath, ".."), videoBytes: video.length, audioBytes: audio.length });
    const output = muxOutputs.length > 0 ? muxOutputs.shift() : direct.muxOutput ?? MP4;
    if (output instanceof Error) throw output;
    writeFileSync(outputPath, output);
  };
  m.setYoutubeDirectVideoForTests({
    client,
    mux,
    ...(direct.session ? { session: direct.session } : {}),
    ...(direct.sessionClientFactory ? { sessionClientFactory: direct.sessionClientFactory } : {}),
    ...(direct.now ? { now: direct.now } : {}),
  });
  const mediaProbe = options.mediaProbe ?? direct.mediaProbe;
  m.setMusicVideoMediaProbeForTests(async (buffer) => {
    if (typeof mediaProbe === "function") return mediaProbe(buffer);
    if (mediaProbe instanceof Error) throw mediaProbe;
    return {
      durationSec: 240,
      durationIsEstimate: false,
      packetStreamVerified: true,
      videoDurationSec: 240,
      audioDurationSec: 240,
      videoCodec: "h264",
      hasAudio: true,
      audioCodec: "aac",
      width: 1280,
      height: 720,
      frameRate: 30,
      containerFormat: "mov,mp4,m4a,3gp,3g2,mj2",
      thumbnail: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      probeSource: "ffprobe",
      ...(mediaProbe && typeof mediaProbe === "object" ? mediaProbe : {}),
    };
  });
}

function installNetwork(options = {}) {
  const calls = { provider: [], cobalt: [], search: [], downloads: [], providerStarts: [] };
  const providers = options.providers ?? {};
  const progressive = providerMode(providers["youtube-progressive"], URLS.progressive);
  const ocean = providerMode(providers.oceansaver, URLS.ocean);
  const savetube = providerMode(providers.savetube, URLS.savetube);
  const cobalt = providerMode(providers.cobalt, URLS.cobalt);

  async function respondProvider(name, config, emptyResponse, invalidUrl, successUrl) {
    if (config.delayMs) await new Promise((resolve) => setTimeout(resolve, config.delayMs));
    switch (config.kind) {
      case "throw": {
        throw Object.assign(new TypeError(`fetch failed for ${URLS.progressive}`), { code: "ECONNRESET" });
      }
      case "timeout": {
        const error = new Error(`timeout ${SECRET_TOKEN}`);
        error.name = "TimeoutError";
        throw error;
      }
      case "http": return jsonRes({ error: SECRET_TOKEN, url: successUrl }, config.status ?? 503);
      case "invalid-json": return new Response(`{"token":"${SECRET_TOKEN}"`, { status: 200, headers: { "content-type": "application/json" } });
      case "empty": return emptyResponse();
      case "invalid": return invalidUrl();
      default: return successUrl(config.url);
    }
  }

  m.setProviderFetchForTests(async (url, init) => {
    calls.provider.push(url);
    if (url.startsWith("https://open.spotify.com/")) {
      const mode = options.metadata ?? "success";
      if (mode === "network") throw Object.assign(new TypeError(`connection ${URLS.progressive}`), { code: "ECONNREFUSED" });
      if (mode === "http") return jsonRes({ error: SECRET_TOKEN }, 503);
      if (url.startsWith("https://open.spotify.com/oembed")) {
        return mode === "empty" ? jsonRes({}) : jsonRes({ title: "Midnight City" });
      }
      return new Response(mode === "empty" ? "<html></html>" : spotifyEmbedHtml(), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (url === "https://www.youtube.com/youtubei/v1/player?prettyPrint=false") {
      calls.providerStarts.push("youtube-progressive");
      return respondProvider(
        "youtube-progressive",
        progressive,
        () => jsonRes({ streamingData: { formats: [] } }),
        () => jsonRes({ streamingData: { formats: [{ itag: 18, qualityLabel: "360p", mimeType: "video/mp4; codecs=\"avc1, mp4a\"", url: "http://127.0.0.1/private.mp4" }] } }),
        (mediaUrl) => jsonRes({ streamingData: { formats: [{ itag: 18, qualityLabel: "360p", mimeType: "video/mp4; codecs=\"avc1, mp4a\"", url: mediaUrl, bitrate: 500000 }] } })
      );
    }
    if (url.startsWith("https://p.oceansaver.in/ajax/download.php")) {
      calls.providerStarts.push("oceansaver");
      return respondProvider(
        "oceansaver",
        ocean,
        () => jsonRes({ success: true }),
        () => jsonRes({ success: true, id: "ocean_job" }),
        () => jsonRes({ success: true, id: "ocean_job" })
      );
    }
    if (url.startsWith("https://p.oceansaver.in/ajax/progress.php")) {
      if (ocean.kind === "invalid") return jsonRes({ success: 1, download_url: `http://127.0.0.1/ocean.mp4?sig=${SECRET_SIGNATURE}` });
      if (ocean.kind === "pending") return jsonRes({ success: 0, progress: 500 });
      return jsonRes({ success: 1, download_url: ocean.url ?? URLS.ocean });
    }
    if (url === "https://media.savetube.vip/api/random-cdn") {
      calls.providerStarts.push("savetube");
      if (savetube.kind === "throw" || savetube.kind === "timeout") {
        return respondProvider("savetube", savetube, jsonRes, jsonRes, jsonRes);
      }
      return jsonRes({ cdn: "cdn51.savetube.su" });
    }
    if (url === "https://cdn51.savetube.su/v2/info") {
      if (savetube.kind === "http" || savetube.kind === "invalid-json") {
        return respondProvider("savetube", savetube, jsonRes, jsonRes, jsonRes);
      }
      return jsonRes({ data: encryptSaveTube(savetube.kind === "empty" ? {} : { key: "video_key" }) });
    }
    if (url === "https://cdn51.savetube.su/download") {
      if (savetube.kind === "invalid") return jsonRes({ data: { downloadUrl: `http://127.0.0.1/save.mp4?token=${SECRET_TOKEN}` } });
      return jsonRes({ data: { downloadUrl: savetube.url ?? URLS.savetube } });
    }
    throw new Error(`Unexpected provider request: ${url} ${String(init?.method ?? "GET")}`);
  });

  m.setCobaltFetchForTests(async (_url, init) => {
    calls.cobalt.push(init);
    calls.providerStarts.push("cobalt");
    return respondProvider(
      "cobalt",
      cobalt,
      () => jsonRes({ status: "tunnel" }),
      () => jsonRes({ status: "tunnel", url: `http://127.0.0.1/cobalt.mp4?sig=${SECRET_SIGNATURE}` }),
      (mediaUrl) => jsonRes({ status: "tunnel", url: mediaUrl })
    );
  });

  m.setYoutubeSearchForTests(async (query, searchOptions) => {
    calls.search.push({ query, safeSearch: searchOptions?.safeSearch });
    if (typeof options.search === "function") return options.search(query);
    if (Array.isArray(options.search)) return options.search;
    return DEFAULT_SEARCH_RESULTS;
  });

  globalThis.fetch = async (url, init) => {
    const key = String(url);
    calls.downloads.push(key);
    const configured = options.downloads?.[key] ?? MP4;
    if (typeof configured === "function") return configured(init);
    if (configured && configured.kind === "http") {
      return mediaRes(Buffer.from("upstream error"), "text/plain", configured.status ?? 502, { "content-length": "123" });
    }
    if (configured && configured.kind === "html") return mediaRes(HTML, "text/html");
    if (configured && configured.kind === "webm") return mediaRes(WEBM, "video/webm");
    if (configured && configured.kind === "empty") return mediaRes(Buffer.alloc(0), "video/mp4");
    return mediaRes(configured, "video/mp4");
  };
  installDirectYoutube(options, calls);
  return calls;
}

function createTelegram(options = {}) {
  const calls = { replies: [], edits: [], deletes: 0, actions: [], videos: [] };
  let videoAttempt = 0;
  const ctx = {
    chat: { id: 42 },
    async reply(text) {
      calls.replies.push(text);
      if (options.replyError) throw options.replyError;
      return { message_id: 777 };
    },
    api: {
      async editMessageText(_chatId, _messageId, text) { calls.edits.push(text); return true; },
      async deleteMessage() { calls.deletes++; return true; },
    },
    async replyWithChatAction(action) { calls.actions.push(action); return true; },
    async replyWithVideo(file, extra) {
      videoAttempt++;
      calls.videos.push({ file, extra });
      if (options.onVideo) await options.onVideo(file, videoAttempt);
      return { message_id: 778, video: { ...(options.omitFileId ? {} : { file_id: NEW_FILE_ID }), file_size: MP4.length } };
    },
  };
  return { ctx, calls };
}

function grammyError(code, description) {
  return new m.GrammyError(
    `Telegram ${code}: ${description}; token=${SECRET_TOKEN}; track=${TRACK_ID}; url=${URLS.progressive}`,
    { ok: false, error_code: code, description },
    "sendVideo",
    { file: URLS.progressive }
  );
}

function collectDiagnostics() {
  const events = [];
  const lines = [];
  const sink = (line, level) => {
    lines.push(line);
    events.push({ ...JSON.parse(line), __level: level, __line: line });
  };
  return { events, lines, sink };
}

function byEvent(events, name) {
  return events.filter((event) => event.event === name);
}

function oneEvent(events, name) {
  const found = byEvent(events, name);
  assert.equal(found.length, 1, `expected exactly one ${name}, got ${found.length}`);
  return found[0];
}

function assertNoSensitiveValues(lines, extra = []) {
  const all = lines.join("\n");
  for (const value of [...FORBIDDEN_LOG_VALUES, ...extra]) {
    assert.ok(value && !all.includes(value), `sensitive value leaked to diagnostics: ${value.slice(0, 28)}…`);
  }
}

function assertEnvelope(events, { summary = true, correlationId, extraSecrets = [] } = {}) {
  assert.ok(events.length > 0, "expected diagnostic events");
  const id = correlationId ?? events[0].correlationId;
  assert.match(id, UUID_RE);
  for (const event of events) {
    for (const field of REQUIRED_FIELDS) assert.ok(Object.hasOwn(event, field), `${event.event} missing ${field}`);
    assert.equal(event.correlationId, id, `${event.event} changed correlationId`);
    assert.equal(event.trackHash, TRACK_HASH);
    assert.ok(Number.isInteger(event.elapsedMs) && event.elapsedMs >= 0);
    assert.equal(new Date(event.timestamp).toISOString(), event.timestamp);
    assert.ok(event.failureReason === null || /^[a-z][a-z0-9_.-]{0,95}$/.test(event.failureReason));
  }
  const summaries = byEvent(events, "spotify_music_video_summary");
  if (summary) {
    assert.equal(summaries.length, 1, "each request must emit exactly one summary");
    const final = summaries[0];
    assert.equal(final.stage, "summary");
    assert.equal(final.elapsedMs, final.totalElapsedMs);
    for (const field of ["finalStage", "finalFailureReason", "successfulProviders", "failedProviders", "telegramUpload", "cacheStatus"]) {
      assert.ok(Object.hasOwn(final, field), `summary missing ${field}`);
    }
  } else {
    assert.equal(summaries.length, 0);
  }
  assertNoSensitiveValues(events.map((event) => event.__line), extraSecrets);
  return id;
}

async function captureProviderDiagnostic(provider, invoke, extraSecrets = []) {
  const diagnostic = collectDiagnostics();
  const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
  let trace;
  const startedAt = Date.now();
  const value = await invoke((providerTrace) => { trace = providerTrace; });
  logger.recordProviderResolutions([{
    provider,
    result: value,
    elapsedMs: Date.now() - startedAt,
    trace,
    selectedForDownload: Boolean(value),
    candidateRank: value ? 0 : null,
    duplicateUrl: false,
  }]);
  assertEnvelope(diagnostic.events, { summary: false, extraSecrets });
  return {
    value,
    trace,
    ...diagnostic,
    event: oneEvent(diagnostic.events, "spotify_music_video_provider"),
  };
}

async function runFlow(options = {}) {
  const cache = options.cache ?? createCache(options.cacheOptions);
  const network = installNetwork(options.network);
  const telegram = createTelegram(options.telegram);
  const diagnostic = collectDiagnostics();
  const sink = options.throwingSink
    ? (line, level) => { diagnostic.sink(line, level); throw new Error(`sink failed ${SECRET_TOKEN}`); }
    : options.asyncRejectingSink
      ? async (line, level) => { diagnostic.sink(line, level); throw new Error(`async sink failed ${SECRET_TOKEN}`); }
      : diagnostic.sink;
  await m.runSpotifyMusicVideo(telegram.ctx, options.trackId ?? TRACK_ID, 101, { diagnosticSink: sink });
  if (options.asyncRejectingSink) await new Promise((resolve) => setImmediate(resolve));
  const correlationId = assertEnvelope(diagnostic.events);
  return { ...diagnostic, correlationId, cache, network, telegram, summary: oneEvent(diagnostic.events, "spotify_music_video_summary") };
}

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (error) {
    failures++;
    console.error(`  ❌ ${name}\n     ${error?.stack || error}`);
  } finally {
    m.setProviderFetchForTests(null);
    m.setCobaltFetchForTests(null);
    m.setYoutubeSearchForTests(null);
    m.setYoutubeDirectVideoForTests(null);
    m.setMusicVideoMediaProbeForTests(null);
    m.setRedisForTests(null);
    m.setDbForTests(null);
    globalThis.fetch = originalFetch;
  }
}

try {
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, [
    `export * from ${JSON.stringify(join(root, "lib/music/spotifyMusicVideoDiagnostics"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/spotifyMusicVideo"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/providers"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/cobalt"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/youtubeDirectVideo"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/youtubeSession"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/cache"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/musicVideoMedia"))};`,
    `export * from ${JSON.stringify(join(root, "lib/telegramVideoMetadata"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/musicVideoRules"))};`,
    `export * from ${JSON.stringify(join(root, "lib/downloader/pipeline"))};`,
    `export { setDbForTests } from ${JSON.stringify(join(root, "lib/db"))};`,
    `export { getRedis, setRedisForTests, REDIS_REQUEST_TIMEOUT_MS } from ${JSON.stringify(join(root, "lib/rateLimit"))};`,
    `export { UserError } from ${JSON.stringify(join(root, "lib/errors"))};`,
    `export { FfmpegError, FfmpegTimeoutError, FfprobeUnavailableError, ffmpegBinary, ffprobeBinary, runFfmpeg, runFfprobeJson, setFfmpegBinariesForTests, setFfmpegRunnerForTests, setFfprobeMaterializationIoForTests } from ${JSON.stringify(join(root, "lib/ffmpeg"))};`,
    `export { probeMedia } from ${JSON.stringify(join(root, "lib/mediaProbe"))};`,
    `export { GrammyError, InputFile } from "grammy";`,
  ].join("\n") + "\n", "utf8");

  const bundled = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
    absWorkingDir: root,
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
  m.setOceanSaverPollDelayForTests(0);

  console.log("\nتست‌های واحد و یکپارچگی Diagnostic Logging موزیک‌ویدیوی اسپاتیفای:\n");

  await test("واحد: hash، استخراج امن خطا و بازرسی ساختار MP4 بدون تغییر gate فعلی", () => {
    assert.equal(m.hashDiagnosticId(TRACK_ID), TRACK_HASH);
    assert.equal(m.hashDiagnosticId(TRACK_ID), m.hashDiagnosticId(TRACK_ID));
    assert.notEqual(m.hashDiagnosticId(TRACK_ID), m.hashDiagnosticId("4cOdK2wGLETKBW3PvgPWqU"));
    const timeout = m.extractSafeError(Object.assign(new Error(SECRET_TOKEN), { name: "TimeoutError", code: "ETIMEDOUT" }));
    assert.deepEqual([timeout.failureReason, timeout.errorType, timeout.errorCode], ["timeout", "timeout", "ETIMEDOUT"]);
    const wrappedTimeout = m.extractSafeError(new TypeError("fetch failed", { cause: new DOMException("slow", "TimeoutError") }));
    assert.deepEqual([wrappedTimeout.failureReason, wrappedTimeout.errorType], ["timeout", "timeout"]);
    assert.equal(m.extractSafeError({ status: 503 }).httpStatus, 503);
    const telegram = m.extractSafeError(grammyError(429, `Too Many Requests ${SECRET_TOKEN}`));
    assert.deepEqual([telegram.failureReason, telegram.telegramErrorCode, telegram.errorType], ["telegram_rate_limited", 429, "telegram_api"]);
    const network = m.extractSafeError(Object.assign(new TypeError(SECRET_API_KEY), { code: "ECONNREFUSED" }));
    assert.deepEqual([network.failureReason, network.errorType, network.errorCode], ["network_error", "network", "ECONNREFUSED"]);

    const valid = m.inspectMp4VideoBuffer(MP4);
    assert.equal(valid.valid, true);
    assert.equal(valid.structureValid, true);
    assert.equal(valid.structureResult, "mp4_structure_complete");
    assert.deepEqual(valid.topLevelBoxes, ["ftyp", "moov", "mdat"]);
    assert.equal(m.isMp4VideoBuffer(MP4), valid.valid);
    const ftypOnly = Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0", "ascii"))]);
    const legacyAccepted = m.inspectMp4VideoBuffer(ftypOnly);
    assert.equal(legacyAccepted.valid, true, "legacy 12-byte ftyp gate must remain authoritative");
    assert.equal(legacyAccepted.structureValid, false);
    assert.equal(legacyAccepted.structureResult, "missing_movie_box");
    assert.equal(m.inspectMp4VideoBuffer(WEBM).structureResult, "webm_container");
    assert.equal(m.inspectMp4VideoBuffer(HTML).structureResult, "html_payload");
    assert.equal(m.inspectMp4VideoBuffer(Buffer.from('{"error":"secret"}')).structureResult, "json_payload");
  });

  await test("Video metadata normalization: duration نامعتبر/تخمینی حذف می‌شود و فقط stream واقعی جایگزین است", () => {
    const base = {
      durationSec: 0,
      durationIsEstimate: false,
      videoDurationSec: null,
      audioDurationSec: null,
      displayWidth: 1280,
      displayHeight: 720,
      videoCodec: "h264",
      audioCodec: null,
      frameRate: 29.97,
      containerFormat: "mov,mp4,m4a,3gp,3g2,mj2",
    };
    const invalid = m.normalizeTelegramVideoMetadata(base);
    assert.equal(invalid.duration, undefined, "zero/invalid duration must not become Telegram 0:00 metadata");
    assert.equal(invalid.width, 1280);
    assert.equal(invalid.height, 720);
    assert.equal(invalid.videoCodec, "h264");
    assert.equal(invalid.audioCodec, null, "video-only media remains valid metadata");
    assert.equal(invalid.frameRate, 29.97);
    assert.equal(invalid.containerFormat, "mov,mp4,m4a,3gp,3g2,mj2");
    assert.equal(m.normalizeTelegramVideoMetadata({ ...base, videoDurationSec: 2.4 }).duration, 2);
    assert.equal(m.normalizeTelegramVideoMetadata({ ...base, durationSec: 3.8 }).duration, 4);
    assert.equal(m.normalizeTelegramVideoMetadata({ ...base, durationSec: 99, durationIsEstimate: true }).duration, undefined);
    assert.equal(m.normalizeTelegramVideoMetadata({ ...base, durationSec: 0.2 }).duration, 1);
  });

  await test("ffprobe: فایل MP4 کامل، fragmented و بدون صدا با همان بایت‌های ارسالی metadata معتبر می‌دهند", async () => {
    const fixtures = mkdtempSync(join(tmpdir(), "telegram-video-metadata-fixtures-"));
    const makeVideo = (name, audio, fragmented = false) => {
      const output = join(fixtures, name);
      const args = [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=24:duration=1.5",
        ...(audio ? ["-f", "lavfi", "-i", "sine=frequency=440:duration=1.5"] : []),
        ...(audio ? [] : ["-an"]),
        "-c:v", "libx264", "-pix_fmt", "yuv420p",
        ...(audio ? ["-c:a", "aac", "-shortest"] : []),
        "-movflags", fragmented ? "empty_moov+frag_keyframe+default_base_moof" : "+faststart",
        output,
      ];
      execFileSync(m.ffmpegBinary(), args, { stdio: "ignore" });
      return output;
    };
    try {
      const cases = [
        { name: "complete.mp4", audio: true, fragmented: false, expectedAudio: true },
        { name: "fragmented.mp4", audio: true, fragmented: true, expectedAudio: true },
        { name: "silent.mp4", audio: false, fragmented: false, expectedAudio: false },
        { name: "zero-movie-duration.mp4", audio: true, fragmented: false, expectedAudio: true, zeroMovieDuration: true },
      ];
      for (const sample of cases) {
        const path = makeVideo(sample.name, sample.audio, sample.fragmented);
        if (sample.zeroMovieDuration) {
          const bytes = readFileSync(path);
          const mvhd = bytes.indexOf(Buffer.from("mvhd", "ascii"));
          assert.ok(mvhd >= 4, "fixture must contain an mvhd box");
          const version = bytes[mvhd + 4];
          const durationOffset = mvhd + (version === 1 ? 28 : 20);
          bytes.fill(0, durationOffset, durationOffset + (version === 1 ? 8 : 4));
          writeFileSync(path, bytes);
        }
        const before = await m.probeMedia(path, { timeoutMs: 5_000 });
        const sourceBytes = readFileSync(path);
        const after = await m.prepareTelegramVideoMetadata(sourceBytes);
        assert.deepEqual(readFileSync(path), sourceBytes, `${sample.name}: metadata preparation must not alter source bytes`);
        assert.ok(before.probeSource === "ffprobe", `${sample.name}: source should be ffprobe`);
        assert.equal(before.durationIsEstimate, false, `${sample.name}: FFprobe-reported duration must be an actual stream/container value`);
        assert.equal(before.videoCodec, "h264");
        assert.equal(before.audioCodec === null, !sample.expectedAudio);
        assert.equal(after.width, 160);
        assert.equal(after.height, 120);
        assert.equal(after.duration, 2);
        assert.equal(after.videoCodec, before.videoCodec);
        assert.equal(after.audioCodec, before.audioCodec);
        assert.equal(after.frameRate, before.frameRate);
        assert.equal(after.containerFormat, before.containerFormat);
        assert.ok(after.thumbnail?.[0] === 0xff && after.thumbnail?.[1] === 0xd8, "thumbnail must be JPEG");
      }
    } finally {
      rmSync(fixtures, { recursive: true, force: true });
    }
  });

  await test("واحد: JSON shape فقط کلید/نوع امن و code ماشینی بدون مقدار حساس ثبت می‌کند", () => {
    const encryptedValue = `ENCRYPTED_${SECRET_TOKEN}_PAYLOAD`;
    const rawMessage = `private upstream message ${SECRET_TOKEN} ${URLS.progressive}`;
    const shape = m.inspectSafeJsonResponseShape({
      data: encryptedValue,
      error: { code: "error.api.rate_limit", message: rawMessage },
      count: 2,
      ok: false,
      nested: { secret: SECRET_API_KEY },
      list: [SECRET_TOKEN],
      nil: null,
      accessToken: SECRET_TOKEN,
      private_key: SECRET_API_KEY,
      [SECRET_API_KEY]: "key-shaped-secret",
      [URLS.savetube]: "url-shaped-key",
    });
    assert.equal(shape.rootType, "object");
    assert.equal(shape.keyCount, 11);
    assert.equal(shape.redactedKeyCount, 4);
    assert.deepEqual(Object.fromEntries(shape.keys.map((entry) => [entry.key, entry.type])), {
      data: "string",
      error: "object",
      count: "number",
      ok: "boolean",
      nested: "object",
      list: "array",
      nil: "null",
    });
    const sanitizedAttempt = m.sanitizeDiagnosticAttempt({
      attempt: "video_info",
      status: "empty",
      responseShape: {
        ...shape,
        keys: [...shape.keys, { key: SECRET_TOKEN, type: "string" }],
      },
    });
    assert.equal(sanitizedAttempt.responseShape.redactedKeyCount, 5);
    assertNoSensitiveValues([JSON.stringify(shape), JSON.stringify(sanitizedAttempt)], [encryptedValue, rawMessage]);

    assert.equal(m.sanitizePlayabilityStatus("login_required"), "LOGIN_REQUIRED");
    assert.equal(m.sanitizePlayabilityStatus("Video unavailable: " + SECRET_TOKEN), null);
    assert.equal(m.sanitizePlayabilityStatus(URLS.progressive), null);
    assert.equal(m.extractSafeProviderErrorCode({ error: { code: "error.api.turnstile", message: rawMessage } }), "error.api.turnstile");
    assert.equal(m.extractSafeProviderErrorCode({ code: "provider_limit" }), "provider_limit");
    assert.equal(m.extractSafeProviderErrorCode({ error: { code: SECRET_API_KEY, message: rawMessage } }), null);
    assert.equal(m.extractSafeProviderErrorCode({ message: rawMessage }), null);
  });

  await test("واحد: Format Planner مستقیم کیفیت Telegram-safe، H.264/AAC و Adaptive-only را انتخاب می‌کند", () => {
    const mb = 1024 * 1024;
    const [video480, audio] = directAdaptivePair({ videoBytes: 47 * mb, audioBytes: 4 * mb });
    const video360 = directFormat({
      ...video480,
      itag: 134, width: 640, height: 360, qualityLabel: "360p", contentLength: 10 * mb, url: URLS.directVideo,
    });
    const drcAudio = directFormat({ ...audio, isDrc: true });
    const formats = [
      directFormat({ itag: 22, height: 720, width: 1280, qualityLabel: "720p" }),
      directFormat({ ...video480, itag: 247, container: "webm", mimeType: "video/webm", videoCodec: "vp09" }),
      video480,
      video360,
      drcAudio,
      audio,
      directFormat({ itag: 18, contentLength: 8 * mb }),
    ];
    const plans = m.planDirectYoutubeFormats({}, directInfo(formats), 50 * mb);
    assert.equal(plans[0].mode, "progressive");
    assert.equal(plans[0].video.itag, 18);
    const adaptive = plans.find((plan) => plan.mode === "adaptive_mux");
    assert.equal(adaptive.video.itag, 134, "oversize 480p pair must fall back to 360p");
    assert.equal(adaptive.audio.isDrc, false, "normal audio must beat DRC");
    assert.ok(plans.every((plan) => plan.video.height <= 480 && plan.video.container === "mp4"));

    const adaptiveOnly = m.planDirectYoutubeFormats({}, directInfo([video480, video360, audio]), 50 * mb);
    assert.equal(adaptiveOnly[0].mode, "adaptive_mux");
    assert.equal(adaptiveOnly[0].video.itag, 134);
    const [sabrVideo, sabrAudio] = directAdaptivePair({ sabr: true });
    const sabrPlans = m.planDirectYoutubeFormats({}, directInfo([sabrVideo, sabrAudio]));
    assert.equal(sabrPlans[0].usesSabr, true, "URL-less SABR formats are valid local plans");
    const unusable = m.planDirectYoutubeFormats({}, directInfo([
      directFormat({ itag: 22, height: 720 }),
      directFormat({ itag: 18, isDrm: true }),
      directFormat({ itag: 17, isLive: true }),
    ]));
    assert.equal(unusable.length, 0);
  });

  await test("یکپارچه: مسیر کاملاً مستقیم با رد WebM، fallback به Adaptive+Mux و ذخیرهٔ کش", async () => {
    const formats = [
      directFormat({ itag: 18 }),
      directFormat({
        itag: 135, hasAudio: false, hasVideo: true, audioCodec: undefined, audioBitrate: undefined,
        width: 854, height: 480, qualityLabel: "480p", bitrate: 900_000, averageBitrate: 900_000, url: URLS.directVideo,
      }),
      directFormat({
        itag: 140, hasAudio: true, hasVideo: false, videoCodec: undefined,
        width: undefined, height: undefined, qualityLabel: undefined,
        bitrate: 128_000, averageBitrate: 128_000, url: URLS.directAudio,
      }),
    ];
    const result = await runFlow({
      network: { direct: { formats }, downloads: { [URLS.progressive]: { kind: "webm" } } },
    });
    assert.equal(result.summary.status, "success");
    assert.equal(result.summary.outcome, "delivered");
    assert.equal(result.summary.finalStage, "telegram_upload");
    assert.equal(result.summary.providersAttempted, 1);
    assert.equal(result.summary.successfulProviders, 1);
    assert.equal(result.summary.failedProviders, 0);
    assert.equal(result.summary.emptyProviders, 0);
    assert.equal(result.summary.winningProvider, "youtube-direct");
    assert.equal(result.summary.downloadAttempts, 2);
    assert.equal(result.summary.mp4ValidationAttempts, 2);
    assert.equal(result.summary.cacheStatus, "miss_saved");
    assert.deepEqual(result.summary.telegramUpload, { status: "success", attempts: 1, cachedFileIdRejected: false });
    assert.deepEqual(result.network.downloads, [URLS.progressive, URLS.directVideo, URLS.directAudio]);
    assert.deepEqual(result.network.providerStarts, ["youtube-direct"]);
    assert.equal(result.network.cobalt.length, 0, "Cobalt must never be called");
    assert.equal(result.network.provider.some((url) => /oceansaver|savetube|youtubei\/v1\/player/.test(url)), false);
    assert.equal(result.telegram.calls.videos.length, 1);
    assert.ok(result.telegram.calls.videos[0].file instanceof m.InputFile);
    assert.deepEqual(
      (({ duration, width, height, supports_streaming }) => ({ duration, width, height, supports_streaming }))(result.telegram.calls.videos[0].extra),
      { duration: 240, width: 1280, height: 720, supports_streaming: true },
      "sendVideo metadata must be sourced from the verified uploaded buffer"
    );
    assert.ok(result.telegram.calls.videos[0].extra.thumbnail instanceof m.InputFile);
    assert.equal(result.cache.calls.dbWrite, 1);

    const metadata = oneEvent(result.events, "spotify_music_video_metadata");
    assert.equal(metadata.status, "success");
    assert.equal(metadata.hasTitle, true);
    assert.equal(metadata.hasArtist, true);
    const search = oneEvent(result.events, "spotify_music_video_youtube_search");
    assert.equal(search.query, "M83 Midnight City official music video");
    assert.equal(search.resultCount, 5);
    assert.equal(search.selected, true);
    assert.equal(search.rejectedCount, 3);
    assert.equal(search.notSelectedCount, 1);
    assert.deepEqual(new Set(search.rejectedCandidates.map((c) => c.reason)), new Set(["lower_match_score", "audio_only_upload", "identity_mismatch", "variant_live"]));
    const provider = oneEvent(result.events, "spotify_music_video_provider");
    assert.equal(provider.provider, "youtube-direct");
    assert.equal(provider.urlStatus, "not_applicable");
    assert.equal(provider.planCount, 2);
    const downloads = byEvent(result.events, "spotify_music_video_download");
    assert.deepEqual(downloads.map((event) => [event.status, event.deliveryMode]), [["success", "progressive"], ["success", "adaptive_mux"]]);
    assert.equal(downloads[1].videoItag, 135);
    assert.equal(downloads[1].audioItag, 140);
    const validations = byEvent(result.events, "spotify_music_video_mp4_validation");
    assert.deepEqual(validations.map((v) => [v.status, v.structureResult]), [["failure", "webm_container"], ["success", "mp4_structure_complete"]]);
    assert.equal(validations[1].mediaVerified, true);
    assert.equal(validations[1].youtubeDurationSec, 240);
    assert.equal(validations[1].actualDurationSec, 240);
    assert.equal(validations[1].videoCodec, "h264");
    assert.equal(validations[1].audioCodec, "aac");
    const saved = result.cache.dbValues.get(CACHE_KEY)?.data;
    assert.equal(saved?.version, 2);
    assert.equal(saved?.youtubeDurationSec, 240);
    assert.equal(saved?.actualDurationSec, 240);
    assert.equal(saved?.expectedDurationSec, 240);
    const upload = oneEvent(result.events, "spotify_music_video_telegram_upload");
    assert.equal(upload.source, "buffer");
    assert.equal(upload.fileSizeBytes, MP4.length);
    assert.equal(upload.uploadedFileSizeBytes, MP4.length);
    const cacheEvents = byEvent(result.events, "spotify_music_video_cache");
    assert.deepEqual(cacheEvents.map((event) => [event.operation, event.status]), [["lookup", "miss"], ["save", "success"]]);
  });

  // These are independent mock-backed requests. A correlation ID follows one
  // request across stages; success of one stage never implies another succeeded.
  const stageCorrelationIds = new Set();
  function reportIndependentStage(stage, expected, result, event) {
    assert.match(result.correlationId, UUID_RE);
    assert.equal(stageCorrelationIds.has(result.correlationId), false, "each test request needs a fresh correlationId");
    stageCorrelationIds.add(result.correlationId);
    assert.equal(event.correlationId, result.correlationId);
    assert.equal(event.status, expected);
    console.log(`    ${JSON.stringify({ test: "independent_stage", stage, result: expected, correlationId: result.correlationId, dependencies: "mocked" })}`);
  }

  await test("مستقل: تأیید فایل و رد packet ناقص با correlationId جدا", async () => {
    const valid = await runFlow();
    const validation = oneEvent(valid.events, "spotify_music_video_mp4_validation");
    assert.equal(validation.mediaVerified, true);
    assert.equal(validation.videoCodec, "h264");
    assert.equal(validation.audioCodec, "aac");
    reportIndependentStage("file_verification", "success", valid, validation);

    const invalid = await runFlow({ network: { mediaProbe: { packetStreamVerified: false } } });
    const rejection = oneEvent(invalid.events, "spotify_music_video_mp4_validation");
    assert.equal(rejection.failureReason, "unverified_media_packet_stream");
    assert.equal(rejection.mediaVerified, false);
    assert.equal(invalid.telegram.calls.videos.length, 0);
    assert.equal(invalid.cache.calls.dbWrite, 0);
    assert.equal(invalid.cache.calls.redisSet, 0);
    assert.equal(invalid.summary.telegramUpload.status, "not_attempted");
    reportIndependentStage("file_verification", "failure", invalid, rejection);
  });

  await test("مستقل: ثبت cache نسخه ۲، شکست نوشتن و نبود file_id با correlationId جدا", async () => {
    const saved = await runFlow();
    const save = byEvent(saved.events, "spotify_music_video_cache").find((event) => event.operation === "save");
    const uploadIndex = saved.events.findIndex((event) => event.event === "spotify_music_video_telegram_upload");
    const saveIndex = saved.events.indexOf(save);
    assert.ok(uploadIndex >= 0 && saveIndex > uploadIndex, "cache is saved only after the Telegram response");
    const payload = saved.cache.dbValues.get(CACHE_KEY)?.data;
    assert.equal(payload?.version, 2);
    assert.equal(payload?.fileId, NEW_FILE_ID);
    assert.equal(payload?.youtubeId, YT_ID);
    assert.equal(payload?.actualDurationSec, 240);
    assert.equal(saved.summary.telegramUpload.status, "success");
    reportIndependentStage("cache_save", "success", saved, save);

    const failed = await runFlow({ cacheOptions: { redisSetError: true, dbWriteError: true } });
    const failedSave = byEvent(failed.events, "spotify_music_video_cache").find((event) => event.operation === "save");
    assert.equal(failed.summary.telegramUpload.status, "success", "cache failure must not erase a successful upload");
    assert.equal(failed.summary.cache.save, "failure");
    assert.equal(failed.cache.dbValues.has(CACHE_KEY), false);
    assert.equal(failed.cache.redisValues.has(CACHE_KEY), false);
    reportIndependentStage("cache_save", "failure", failed, failedSave);

    const noId = await runFlow({ telegram: { omitFileId: true } });
    const skipped = byEvent(noId.events, "spotify_music_video_cache").find((event) => event.operation === "save");
    assert.equal(noId.summary.telegramUpload.status, "success");
    assert.equal(noId.cache.calls.dbWrite, 0);
    assert.equal(noId.cache.calls.redisSet, 0);
    assert.equal(skipped.failureReason, "missing_telegram_file_id");
    reportIndependentStage("cache_save", "skipped", noId, skipped);
  });

  await test("مستقل: نتیجه ارسال Telegram و جلوگیری از cache پس از شکست با correlationId جدا", async () => {
    const sent = await runFlow();
    const upload = oneEvent(sent.events, "spotify_music_video_telegram_upload");
    assert.equal(upload.source, "buffer");
    assert.equal(sent.telegram.calls.videos.length, 1);
    assert.equal(sent.summary.telegramUpload.status, "success");
    reportIndependentStage("telegram_upload", "success", sent, upload);

    const failed = await runFlow({ telegram: { onVideo: () => { throw grammyError(429, "Too Many Requests"); } } });
    const rejection = oneEvent(failed.events, "spotify_music_video_telegram_upload");
    assert.equal(oneEvent(failed.events, "spotify_music_video_mp4_validation").status, "success");
    assert.equal(rejection.failureReason, "telegram_rate_limited");
    assert.equal(failed.summary.telegramUpload.status, "failure");
    assert.equal(failed.cache.calls.dbWrite, 0);
    assert.equal(failed.cache.calls.redisSet, 0);
    reportIndependentStage("telegram_upload", "failure", failed, rejection);
  });

  await test("یکپارچه: شکست Spotify metadata با HTTP status و زمان‌سنجی دقیق", async () => {
    const result = await runFlow({ network: { metadata: "http" } });
    const event = oneEvent(result.events, "spotify_music_video_metadata");
    assert.equal(event.status, "failure");
    assert.equal(event.failureReason, "metadata_http_error");
    assert.equal(event.httpStatus, 503);
    assert.ok(event.attempts.length >= 3);
    assert.ok(event.attempts.filter((attempt) => attempt.attempt !== "identity").every((attempt) => attempt.httpStatus === 503));
    assert.equal(result.summary.finalStage, "spotify_metadata");
    assert.equal(result.summary.finalFailureReason, "metadata_http_error");
    assert.equal(result.summary.providersAttempted, 0);
    assert.equal(result.summary.telegramUpload.status, "not_attempted");
    assert.equal(result.summary.cacheStatus, "not_attempted");
    assert.equal(result.network.search.length ?? 0, 0);
  });

  await test("یکپارچه: خطای شبکه/خالی بودن metadata علت متفاوت و دقیق ثبت می‌کند", async () => {
    const networkFailure = await runFlow({ network: { metadata: "network" } });
    const event = oneEvent(networkFailure.events, "spotify_music_video_metadata");
    assert.equal(event.failureReason, "network_error");
    assert.equal(event.errorCode, "ECONNREFUSED");
    assert.equal(networkFailure.summary.finalFailureReason, "network_error");

    const empty = await runFlow({ network: { metadata: "empty" } });
    const emptyEvent = oneEvent(empty.events, "spotify_music_video_metadata");
    assert.equal(emptyEvent.status, "empty");
    assert.equal(emptyEvent.failureReason, "metadata_missing_title");
    assert.equal(empty.summary.finalStage, "spotify_metadata");
  });

  await test("یکپارچه: صفر نتیجهٔ YouTube بدون ورود به providerها", async () => {
    const result = await runFlow({ network: { search: [] } });
    const event = oneEvent(result.events, "spotify_music_video_youtube_search");
    assert.equal(event.status, "empty");
    assert.equal(event.resultCount, 0);
    assert.equal(event.rejectedCount, 0);
    assert.equal(event.failureReason, "no_results");
    assert.equal(event.selectionReason, "no_results");
    assert.equal(result.summary.finalStage, "youtube_search");
    assert.equal(result.summary.finalFailureReason, "no_results");
    assert.equal(byEvent(result.events, "spotify_music_video_provider").length, 0);
    assert.equal(result.summary.cacheStatus, "miss");
  });

  await test("یکپارچه: رد شدن تمام کاندیداها با علت مستقل برای هر کاندید", async () => {
    const candidates = [DEFAULT_SEARCH_RESULTS[2], DEFAULT_SEARCH_RESULTS[3], DEFAULT_SEARCH_RESULTS[4]];
    const result = await runFlow({ network: { search: candidates } });
    const event = oneEvent(result.events, "spotify_music_video_youtube_search");
    assert.equal(event.status, "empty");
    assert.equal(event.resultCount, 3);
    assert.equal(event.rejectedCount, 3);
    assert.equal(event.selected, false);
    assert.equal(event.selectedVideoHash, null);
    assert.equal(event.selectionReason, "all_candidates_rejected");
    assert.deepEqual(event.rejectedCandidates.map((c) => c.reason), ["audio_only_upload", "identity_mismatch", "variant_live"]);
    assert.ok(event.rejectedCandidates.every((c) => /^[a-f0-9]{64}$/.test(c.candidateHash)));
    assert.equal(result.summary.finalStage, "youtube_search");
    assert.equal(result.summary.finalFailureReason, "all_candidates_rejected");
  });

  await test("یکپارچه: خطای جستجوی YouTube به‌جای null مبهم ثبت می‌شود", async () => {
    const result = await runFlow({
      network: {
        search: () => { throw Object.assign(new TypeError(`blocked ${URLS.progressive}`), { code: "ECONNRESET" }); },
      },
    });
    const event = oneEvent(result.events, "spotify_music_video_youtube_search");
    assert.equal(event.status, "failure");
    assert.equal(event.failureReason, "network_error");
    assert.equal(event.errorCode, "ECONNRESET");
    assert.equal(event.selectionReason, "search_request_failed");
    assert.equal(result.summary.finalFailureReason, "network_error");
  });

  const providerCalls = {
    "youtube-progressive": (observer) => m.fetchYoutubeProgressiveVideoUrl(YT_ID, observer),
    oceansaver: (observer) => m.fetchOceanSaverVideoUrl(YT_URL, observer),
    savetube: (observer) => m.fetchSaveTubeVideoUrl(YT_URL, observer),
    cobalt: (observer) => m.fetchCobaltVideoUrl(YT_URL, observer),
  };

  for (const [provider, invoke] of Object.entries(providerCalls)) {
    await test(`Provider ${provider}: failure، empty و unsafe URL با URL Validity مستقل`, async () => {
      for (const mode of ["http", "empty", "invalid"]) {
        createCache();
        installNetwork({ providers: { [provider]: { kind: mode } } });
        const diagnostic = collectDiagnostics();
        const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
        let trace;
        const startedAt = Date.now();
        const value = await invoke((valueTrace) => { trace = valueTrace; });
        assert.equal(value, null);
        logger.recordProviderResolutions([{
          provider,
          result: value,
          elapsedMs: Date.now() - startedAt,
          trace,
          selectedForDownload: false,
          candidateRank: null,
          duplicateUrl: false,
        }]);
        logger.fail("provider_resolution", mode === "empty" ? "provider_empty" : "provider_failed");
        assertEnvelope(diagnostic.events);
        const event = oneEvent(diagnostic.events, "spotify_music_video_provider");
        assert.equal(event.provider, provider);
        assert.equal(event.urlValid, false);
        assert.equal(event.selectedForDownload, false);
        assert.ok(event.elapsedMs >= 0);
        if (mode === "http") {
          assert.equal(event.status, "failure");
          assert.equal(event.failureReason, "http_error");
          assert.equal(event.httpStatus, 503);
          assert.equal(event.urlStatus, "missing");
        } else if (mode === "empty") {
          assert.equal(event.status, "empty");
          assert.equal(event.urlStatus, "missing");
          assert.ok(event.failureReason, "empty provider needs a precise reason");
        } else {
          assert.equal(event.status, "failure");
          assert.equal(event.failureReason, "invalid_output_url");
          assert.equal(event.urlStatus, "invalid");
        }
      }
    });
  }

  await test("YouTube Progressive: playability امن، شمارش formatها و علت دقیق نبود progressive stream", async () => {
    const rawReason = `Sign in to continue ${SECRET_TOKEN} ${URLS.progressive}`;
    const cases = [
      {
        name: "playability_restricted",
        payload: { playabilityStatus: { status: "LOGIN_REQUIRED", reason: rawReason } },
        status: "failure",
        reason: "playability_login_required",
        playabilityStatus: "LOGIN_REQUIRED",
        streamingDataPresent: false,
        adaptiveCount: 0,
      },
      {
        name: "adaptive_only",
        payload: { playabilityStatus: { status: "OK" }, streamingData: { formats: [], adaptiveFormats: [{}, {}, {}] } },
        status: "empty",
        reason: "adaptive_formats_only",
        playabilityStatus: "OK",
        streamingDataPresent: true,
        adaptiveCount: 3,
      },
      {
        name: "empty_format_lists",
        payload: { playabilityStatus: { status: "OK" }, streamingData: { formats: [], adaptiveFormats: [] } },
        status: "empty",
        reason: "empty_format_lists",
        playabilityStatus: "OK",
        streamingDataPresent: true,
        adaptiveCount: 0,
      },
      {
        name: "missing_streaming_data",
        payload: { playabilityStatus: { status: "OK" } },
        status: "empty",
        reason: "missing_streaming_data",
        playabilityStatus: "OK",
        streamingDataPresent: false,
        adaptiveCount: 0,
      },
    ];
    for (const item of cases) {
      let calls = 0;
      m.setProviderFetchForTests(async () => { calls++; return jsonRes(item.payload); });
      const result = await captureProviderDiagnostic(
        "youtube-progressive",
        (observer) => m.fetchYoutubeProgressiveVideoUrl(YT_ID, observer),
        [rawReason]
      );
      assert.equal(result.value, null, item.name);
      assert.equal(calls, 2, "both existing clients must still be attempted");
      assert.equal(result.event.status, item.status, item.name);
      assert.equal(result.event.failureReason, item.reason, item.name);
      assert.equal(result.event.attempts.length, 2);
      for (const attempt of result.event.attempts) {
        assert.equal(attempt.playabilityStatus, item.playabilityStatus);
        assert.equal(attempt.streamingDataPresent, item.streamingDataPresent);
        assert.equal(attempt.formatsCount, 0);
        assert.equal(attempt.adaptiveFormatsCount, item.adaptiveCount);
        assert.equal(attempt.failureReason, item.reason);
        assert.equal(attempt.playabilityReasonCode, null);
        assert.equal(Object.hasOwn(attempt, "reason"), false, "raw playability reason must not be copied");
      }
    }

    let successCalls = 0;
    m.setProviderFetchForTests(async () => {
      successCalls++;
      return jsonRes({
        playabilityStatus: { status: "OK" },
        streamingData: {
          formats: [{ itag: 18, qualityLabel: "360p", mimeType: "video/mp4; codecs=\"avc1, mp4a\"", url: URLS.progressive }],
          adaptiveFormats: [{}, {}],
        },
      });
    });
    const success = await captureProviderDiagnostic("youtube-progressive", (observer) => m.fetchYoutubeProgressiveVideoUrl(YT_ID, observer));
    assert.equal(success.value, URLS.progressive);
    assert.equal(successCalls, 1, "first successful client must still win");
    assert.equal(success.event.status, "success");
    assert.equal(success.event.attempts[0].playabilityStatus, "OK");
    assert.equal(success.event.attempts[0].formatsCount, 1);
    assert.equal(success.event.attempts[0].adaptiveFormatsCount, 2);
  });

  await test("Cobalt: استخراج امن error.code از HTTP 400 و ثبت presence flagهای تنظیمات", async () => {
    const saved = {
      COBALT_API_URL: process.env.COBALT_API_URL,
      COBALT_API_URLS: process.env.COBALT_API_URLS,
      COBALT_API_KEY: process.env.COBALT_API_KEY,
    };
    const rawMessage = `private cobalt error ${SECRET_TOKEN} ${URLS.cobalt}`;
    const customEndpoint = `https://cobalt-private-${SECRET_SIGNATURE}.example.test`;
    try {
      delete process.env.COBALT_API_URL;
      delete process.env.COBALT_API_URLS;
      delete process.env.COBALT_API_KEY;
      let defaultCalls = 0;
      m.setCobaltFetchForTests(async () => {
        defaultCalls++;
        return jsonRes({
          status: "error",
          error: { code: "error.api.auth.turnstile", message: rawMessage, url: URLS.cobalt },
        }, 400);
      });
      const unconfigured = await captureProviderDiagnostic(
        "cobalt",
        (observer) => m.fetchCobaltVideoUrl(YT_URL, observer),
        [rawMessage]
      );
      assert.equal(unconfigured.value, null);
      assert.equal(defaultCalls, 1);
      assert.deepEqual(unconfigured.event.configuration, {
        apiUrlConfigured: false,
        apiUrlsConfigured: false,
        apiKeyConfigured: false,
        customEndpointConfigured: false,
      });
      assert.equal(unconfigured.event.providerErrorCode, "error.api.auth.turnstile");
      assert.equal(unconfigured.event.attempts[0].http400Inspection, "json_code_found");
      assert.equal(unconfigured.event.attempts[0].endpointSource, "default");
      assert.equal(unconfigured.event.attempts[0].httpStatus, 400);

      process.env.COBALT_API_URL = customEndpoint;
      process.env.COBALT_API_KEY = SECRET_API_KEY;
      let authorizationSeen = false;
      m.setCobaltFetchForTests(async (_url, init) => {
        assert.equal(init.headers.Authorization, `Api-Key ${SECRET_API_KEY}`);
        authorizationSeen = true;
        return jsonRes({ error: { code: SECRET_API_KEY, message: rawMessage }, url: URLS.cobalt }, 400);
      });
      const configured = await captureProviderDiagnostic(
        "cobalt",
        (observer) => m.fetchCobaltVideoUrl(YT_URL, observer),
        [rawMessage, customEndpoint]
      );
      assert.equal(authorizationSeen, true);
      assert.deepEqual(configured.event.configuration, {
        apiUrlConfigured: true,
        apiUrlsConfigured: false,
        apiKeyConfigured: true,
        customEndpointConfigured: true,
      });
      assert.equal(configured.event.providerErrorCode ?? null, null, "credential-shaped provider code must be dropped");
      assert.equal(configured.event.attempts[0].providerErrorCode, null);
      assert.equal(configured.event.attempts[0].http400Inspection, "json_without_safe_code");
      assert.equal(configured.event.attempts[0].endpointSource, "configured");

      m.setCobaltFetchForTests(async () => new Response(`{"error":"${SECRET_TOKEN}"`, {
        status: 400,
        headers: { "content-type": "application/json" },
      }));
      const malformed = await captureProviderDiagnostic("cobalt", (observer) => m.fetchCobaltVideoUrl(YT_URL, observer));
      assert.equal(malformed.event.attempts[0].http400Inspection, "json_parse_failed");
      assert.equal(malformed.event.attempts[0].providerErrorCode, null);

      m.setCobaltFetchForTests(async () => new Response(rawMessage, {
        status: 400,
        headers: { "content-type": "text/plain" },
      }));
      const nonJson = await captureProviderDiagnostic(
        "cobalt",
        (observer) => m.fetchCobaltVideoUrl(YT_URL, observer),
        [rawMessage, customEndpoint]
      );
      assert.equal(nonJson.event.attempts[0].http400Inspection, "non_json_response");

      process.env.COBALT_API_URL = " https://api.cobalt.tools ";
      process.env.COBALT_API_URLS = customEndpoint;
      const requested = [];
      m.setCobaltFetchForTests(async (url) => {
        requested.push(url);
        if (requested.length < 3) {
          return jsonRes({ error: { code: "error.api.auth.turnstile", message: rawMessage } }, 400);
        }
        return jsonRes({ status: "tunnel", url: URLS.cobalt });
      });
      const fallback = await captureProviderDiagnostic(
        "cobalt",
        (observer) => m.fetchCobaltVideoUrl(YT_URL, observer),
        [rawMessage, customEndpoint]
      );
      assert.equal(fallback.value, URLS.cobalt, "existing endpoint fallback and winning URL must be unchanged");
      assert.deepEqual(requested, ["https://api.cobalt.tools", customEndpoint, "https://api.cobalt.tools/"]);
      assert.deepEqual(fallback.event.attempts.map((attempt) => attempt.endpointSource), ["configured", "configured", "default"]);
      assert.deepEqual(fallback.event.attempts.map((attempt) => attempt.status), ["failure", "failure", "success"]);
      assert.equal(fallback.event.status, "success");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  await test("SaveTube: ثبت کلید/نوع JSON و تفکیک دقیق missing_encrypted_info بدون تغییر CDN", async () => {
    const rawMessage = `savetube private ${SECRET_TOKEN} ${URLS.savetube}`;
    async function runPayload(payload, extraSecrets = [rawMessage]) {
      const requests = [];
      m.setProviderFetchForTests(async (url) => {
        requests.push(url);
        if (url === "https://media.savetube.vip/api/random-cdn") return jsonRes({ cdn: "cdn51.savetube.su" });
        if (url === "https://cdn51.savetube.su/v2/info") return jsonRes(payload);
        if (url === "https://cdn51.savetube.su/download") return jsonRes({ data: { downloadUrl: URLS.savetube } });
        throw new Error(`unexpected SaveTube request ${url}`);
      });
      const result = await captureProviderDiagnostic(
        "savetube",
        (observer) => m.fetchSaveTubeVideoUrl(YT_URL, observer),
        extraSecrets
      );
      assert.equal(requests.filter((url) => url.endsWith("/v2/info")).length, 1, "CDN selection/fallback must remain unchanged");
      return result;
    }

    const errorPayload = {
      success: false,
      error: { code: "quota_exceeded", message: rawMessage },
      callback: URLS.savetube,
      flag: true,
      count: 1,
      [SECRET_API_KEY]: SECRET_TOKEN,
    };
    const providerError = await runPayload(errorPayload);
    assert.equal(providerError.value, null);
    assert.equal(providerError.event.status, "failure");
    assert.equal(providerError.event.failureReason, "provider_error_response");
    assert.equal(providerError.event.providerErrorCode, "quota_exceeded");
    const errorShape = providerError.event.attempts[0].responseShape;
    assert.equal(errorShape.keyCount, 6);
    assert.equal(errorShape.redactedKeyCount, 1);
    assert.deepEqual(Object.fromEntries(errorShape.keys.map((entry) => [entry.key, entry.type])), {
      success: "boolean",
      error: "object",
      callback: "string",
      flag: "boolean",
      count: "number",
    });

    const cases = [
      { payload: { data: { ciphertext: SECRET_TOKEN }, status: "ok" }, reason: "invalid_encrypted_info_type", rootType: "object", dataType: "object" },
      { payload: { data: null }, reason: "null_encrypted_info", rootType: "object", dataType: "null" },
      { payload: { data: "" }, reason: "empty_encrypted_info", rootType: "object", dataType: "string" },
      { payload: {}, reason: "empty_video_info_object", rootType: "object" },
      { payload: { status: "ok" }, reason: "missing_data_field", rootType: "object" },
      { payload: null, reason: "null_video_info_response", rootType: "null" },
      { payload: [], reason: "array_video_info_response", rootType: "array" },
      { payload: SECRET_TOKEN, reason: "invalid_video_info_root", rootType: "string" },
    ];
    for (const item of cases) {
      const result = await runPayload(item.payload);
      assert.equal(result.value, null, item.reason);
      assert.equal(result.event.status, "empty", item.reason);
      assert.equal(result.event.failureReason, item.reason, item.reason);
      const shape = result.event.attempts[0].responseShape;
      assert.equal(shape.rootType, item.rootType);
      if (item.dataType) assert.equal(shape.keys.find((entry) => entry.key === "data")?.type, item.dataType);
    }

    const encrypted = encryptSaveTube({ key: "video_key" });
    const success = await runPayload({ data: encrypted, status: "ok" }, [rawMessage, encrypted]);
    assert.equal(success.value, URLS.savetube);
    const infoAttempt = success.event.attempts.find((attempt) => attempt.attempt === "video_info");
    assert.equal(infoAttempt.status, "success");
    assert.deepEqual(infoAttempt.responseShape.keys, [
      { key: "data", type: "string" },
      { key: "status", type: "string" },
    ]);
  });

  await test("OceanSaver: syscall/code/errorName، مدت شکست و فاز قبل/بعد از HTTP Response", async () => {
    m.setProviderFetchForTests(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      const cause = Object.assign(new Error(`busy ${SECRET_TOKEN} ${URLS.ocean}`), { code: "EBUSY", syscall: "connect" });
      throw new TypeError(`fetch failed ${SECRET_TOKEN}`, { cause });
    });
    const beforeResponse = await captureProviderDiagnostic("oceansaver", (observer) => m.fetchOceanSaverVideoUrl(YT_URL, observer));
    assert.equal(beforeResponse.value, null);
    assert.equal(beforeResponse.event.failureReason, "network_error");
    assert.equal(beforeResponse.event.responsePhase, "before_response");
    assert.equal(beforeResponse.event.errorType, "network");
    assert.equal(beforeResponse.event.syscall, "connect");
    const networkAttempt = beforeResponse.event.attempts[0];
    assert.equal(networkAttempt.attempt, "initialize");
    assert.equal(networkAttempt.errorName, "TypeError");
    assert.equal(networkAttempt.errorCode, "EBUSY");
    assert.equal(networkAttempt.syscall, "connect");
    assert.equal(networkAttempt.responsePhase, "before_response");
    assert.equal(networkAttempt.httpStatus, null);
    assert.ok(networkAttempt.elapsedMs >= 10, `expected measured failure duration, got ${networkAttempt.elapsedMs}`);
    assert.equal(beforeResponse.event.failedAttemptElapsedMs, networkAttempt.elapsedMs);
    assert.ok(beforeResponse.event.elapsedMs >= networkAttempt.elapsedMs);

    m.setProviderFetchForTests(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new DOMException(`timed out ${SECRET_TOKEN}`, "TimeoutError");
    });
    const timeout = await captureProviderDiagnostic("oceansaver", (observer) => m.fetchOceanSaverVideoUrl(YT_URL, observer));
    assert.equal(timeout.event.failureReason, "timeout");
    assert.equal(timeout.event.errorType, "timeout");
    assert.equal(timeout.event.responsePhase, "before_response");
    assert.equal(timeout.event.attempts[0].errorName, "TimeoutError");
    assert.ok(timeout.event.attempts[0].elapsedMs >= 0);

    m.setProviderFetchForTests(async () => jsonRes({ error: SECRET_TOKEN }, 503));
    const httpFailure = await captureProviderDiagnostic("oceansaver", (observer) => m.fetchOceanSaverVideoUrl(YT_URL, observer));
    assert.equal(httpFailure.event.attempts[0].responsePhase, "after_response");
    assert.equal(httpFailure.event.attempts[0].httpStatus, 503);
    assert.equal(httpFailure.event.attempts[0].failureReason, "http_error");
    assert.ok(Number.isInteger(httpFailure.event.attempts[0].elapsedMs));

    m.setProviderFetchForTests(async () => new Response(`{"id":"${SECRET_TOKEN}"`, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const parseFailure = await captureProviderDiagnostic("oceansaver", (observer) => m.fetchOceanSaverVideoUrl(YT_URL, observer));
    assert.equal(parseFailure.event.attempts[0].attempt, "initialize_json");
    assert.equal(parseFailure.event.attempts[0].responsePhase, "after_response");
    assert.equal(parseFailure.event.attempts[0].httpStatus, 200);
    assert.equal(parseFailure.event.attempts[0].failureReason, "json_parse_error");
    assert.equal(parseFailure.event.errorType, "parse");

    m.setProviderFetchForTests(async () => new Response(new ReadableStream({
      pull(controller) {
        const cause = Object.assign(new Error(`body reset ${SECRET_TOKEN}`), { code: "ECONNRESET", syscall: "read" });
        controller.error(new TypeError("body fetch failed", { cause }));
      },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const bodyFailure = await captureProviderDiagnostic("oceansaver", (observer) => m.fetchOceanSaverVideoUrl(YT_URL, observer));
    assert.equal(bodyFailure.event.responsePhase, "after_response");
    assert.equal(bodyFailure.event.errorType, "network");
    assert.equal(bodyFailure.event.attempts[0].httpStatus, 200);
    assert.equal(bodyFailure.event.attempts[0].errorCode, "ECONNRESET");
    assert.equal(bodyFailure.event.attempts[0].syscall, "read");

    m.setProviderFetchForTests(async (url) => {
      if (url.startsWith("https://p.oceansaver.in/ajax/download.php")) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return jsonRes({ success: true, id: "job_safe" });
      }
      const cause = Object.assign(new Error(`reset ${SECRET_TOKEN}`), { code: "ECONNRESET", syscall: "read" });
      throw new TypeError("fetch failed", { cause });
    });
    const progressFailure = await captureProviderDiagnostic("oceansaver", (observer) => m.fetchOceanSaverVideoUrl(YT_URL, observer));
    assert.equal(progressFailure.event.attempts.length, 2);
    assert.equal(progressFailure.event.attempts[0].status, "success");
    assert.equal(progressFailure.event.attempts[0].responsePhase, "after_response");
    assert.equal(progressFailure.event.attempts[1].attempt, "progress_1");
    assert.equal(progressFailure.event.attempts[1].responsePhase, "before_response");
    assert.equal(progressFailure.event.attempts[1].errorCode, "ECONNRESET");
    assert.equal(progressFailure.event.attempts[1].syscall, "read");
    assert.ok(progressFailure.event.attempts[0].elapsedMs >= 0);
  });

  await test("یکپارچه: SABR بدون URL با Mux محلی تحویل می‌شود و فایل‌های موقت پاک می‌شوند", async () => {
    const result = await runFlow({ network: { direct: { formats: directAdaptivePair({ sabr: true }), muxOutput: ALT_MP4 } } });
    assert.equal(result.summary.status, "success");
    assert.equal(result.summary.winningProvider, "youtube-direct");
    assert.deepEqual(result.network.downloads, ["sabr:135", "sabr:140"]);
    assert.equal(result.network.direct.mux.length, 1);
    assert.equal(existsSync(result.network.direct.mux[0].directory), false, "temporary mux directory must be removed");
    assert.equal(result.network.cobalt.length, 0);
    const provider = oneEvent(result.events, "spotify_music_video_provider");
    assert.equal(provider.deliveryMode, "adaptive_mux");
    assert.equal(provider.attempts[0].streamingDataPresent, true);
    const download = oneEvent(result.events, "spotify_music_video_download");
    assert.equal(download.deliveryMode, "adaptive_mux");
    assert.equal(download.usesSabr, true);
    assert.equal(download.fileSizeBytes, ALT_MP4.length);
    assertNoSensitiveValues(result.lines, [`https://sabr.example.test/stream?sig=${SECRET_SIGNATURE}`]);
  });

  await test("یکپارچه: خطای غیرساخت‌یافتهٔ حل Player مبهم نمی‌شود و جریان ادامه پیدا می‌کند", async () => {
    const result = await runFlow({ network: { direct: { getInfoError: new Error("worker missing internal token") } } });
    assert.equal(result.summary.status, "failure");
    assert.equal(result.summary.finalStage, "provider_resolution");
    assert.equal(result.summary.finalFailureReason, "direct_download_failed");
    const event = oneEvent(result.events, "spotify_music_video_provider");
    assert.equal(event.failureReason, "direct_download_failed");
    assert.equal(event.errorType, "provider");
    assert.equal(result.network.cobalt.length, 0);
  });

  await test("یکپارچه: مهلت مشترک بین همهٔ Planهای Fallback ریست نمی‌شود", async () => {
    createCache();
    // A real socket keeps Node alive. Mirror that handle in this standalone script;
    // AbortSignal.timeout itself is unref'd and cannot keep a mocked-only test alive.
    const stalledStream = () => {
      const stream = new Readable({ read() {} });
      const keepAlive = setInterval(() => {}, 1_000);
      stream.once("close", () => clearInterval(keepAlive));
      return stream;
    };
    const network = installNetwork({
      direct: {
        formats: [directFormat({ itag: 18, height: 360, contentLength: 10 }), directFormat({ itag: 22, height: 480, contentLength: 10 })],
        payloads: { 22: stalledStream() },
      },
    });
    const diagnostic = collectDiagnostics();
    const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
    const startedAt = Date.now();
    const buffer = await m.downloadYoutubeMusicVideo(YT_ID, YT_URL, logger);
    const elapsed = Date.now() - startedAt;
    assert.equal(buffer, null);
    assert.ok(elapsed >= 24_500 && elapsed < 29_000, `shared deadline should expire once around 25s, got ${elapsed}ms`);
    assert.deepEqual(network.direct.downloads, [22], "expired shared deadline must not start another network request");
    const failures = diagnostic.events.filter((event) => event.event === "spotify_music_video_download");
    assert.equal(failures.length, 2);
    assert.ok(failures.every((event) => event.failureReason === "timeout"), JSON.stringify(failures.map((event) => ({ reason: event.failureReason, type: event.errorType, name: event.errorName }))));
    assert.ok(network.direct.downloadSignals.every((signal) => signal?.aborted));
  });

  await test("یکپارچه: adaptive relay slow plan به کوچک‌ترین H.264/AAC fallback می‌رود", async () => {
    createCache();
    const mb = 1024 * 1024;
    const [highVideo, highAudio] = directAdaptivePair({ videoBytes: 20 * mb, audioBytes: 4 * mb });
    const audioBytes = Buffer.from("test-aac-audio");
    const highAudioBytes = Buffer.concat([audioBytes, Buffer.from("high")]);
    highAudio.contentLength = highAudioBytes.length;
    const lowVideo = directFormat({
      ...highVideo, itag: 134, width: 640, height: 360, qualityLabel: "360p",
      contentLength: MP4.length, url: URLS.directVideo.replace("direct-video", "low-video"),
    });
    const lowAudio = directFormat({
      ...highAudio, itag: 139, audioBitrate: 64, bitrate: 64_000, averageBitrate: 64_000,
      audioSampleRate: 22050, contentLength: audioBytes.length,
      url: URLS.directAudio.replace("direct-audio", "low-audio"),
    });
    const stalledStream = () => {
      const stream = new Readable({ read() {} });
      const keepAlive = setInterval(() => {}, 1_000);
      stream.once("close", () => clearInterval(keepAlive));
      return stream;
    };
    const delayedStream = (bytes) => Readable.from((async function* () {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      yield bytes;
    })());
    const network = installNetwork({
      direct: {
        client: "invidious:test",
        formats: [highVideo, lowVideo, highAudio, lowAudio],
        payloads: {
          135: stalledStream(),
          140: Readable.from([highAudioBytes]),
          134: delayedStream(MP4),
          139: delayedStream(audioBytes),
        },
        muxOutput: ALT_MP4,
      },
    });
    const diagnostic = collectDiagnostics();
    const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
    const startedAt = Date.now();
    const result = await m.downloadYoutubeMusicVideo(YT_ID, YT_URL, logger);
    const elapsed = Date.now() - startedAt;
    assert.ok(result, "the smaller adaptive plan must be verified and returned");
    assert.ok(elapsed < 12_000, `slow attempt should hand off promptly, got ${elapsed}ms`);
    assert.deepEqual(network.direct.downloads, [135, 140, 134, 139]);
    const downloads = diagnostic.events.filter((event) => event.event === "spotify_music_video_download");
    assert.equal(downloads.length, 2);
    assert.equal(downloads[0].status, "failure");
    assert.equal(downloads[0].failureReason, "timeout");
    assert.ok(downloads[0].elapsedMs < 8_000, "the stalled first attempt must yield budget promptly");
    assert.equal(downloads[0].receivedBytes, highAudioBytes.length);
    assert.equal(downloads[1].status, "success");
    assert.ok(downloads[1].elapsedMs >= 4_000, "the last plan must be allowed to use the remaining budget");
    assert.equal(downloads[1].videoItag, 134);
    assert.equal(downloads[1].audioItag, 139);
    const validations = diagnostic.events.filter((event) => event.event === "spotify_music_video_mp4_validation");
    assert.equal(validations.length, 1);
    assert.equal(validations[0].mediaVerified, true);
    assert.equal(validations[0].packetStreamVerified, true);
  });

  await test("یکپارچه: Direct Stream بایت‌های قبل از ECONNRESET و سقف حجم را دقیق حفظ می‌کند", async () => {
    const partialError = Object.assign(new TypeError(`socket ${SECRET_TOKEN} ${URLS.progressive}`), { code: "ECONNRESET" });
    const partialPayload = (async function* () {
      yield Buffer.from([1, 2, 3, 4, 5]);
      throw partialError;
    })();
    createCache();
    installNetwork({ direct: { payloads: { 18: partialPayload } } });
    const partialDiagnostic = collectDiagnostics();
    const partialLogger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: partialDiagnostic.sink });
    const partial = await m.downloadYoutubeMusicVideo(YT_ID, YT_URL, partialLogger);
    assert.equal(partial, null);
    const partialFailure = partialLogger.deriveDownloadFailure();
    partialLogger.fail(partialFailure.stage, partialFailure.reason);
    assertEnvelope(partialDiagnostic.events);
    const partialEvent = oneEvent(partialDiagnostic.events, "spotify_music_video_download");
    assert.equal(partialEvent.failureReason, "network_error");
    assert.equal(partialEvent.errorCode, "ECONNRESET");
    assert.equal(partialEvent.receivedBytes, 5);

    createCache();
    const oversizeNetwork = installNetwork({ direct: { formats: [directFormat({ contentLength: 60 * 1024 * 1024 })] } });
    const sizeDiagnostic = collectDiagnostics();
    const sizeLogger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: sizeDiagnostic.sink });
    await assert.rejects(m.downloadYoutubeMusicVideo(YT_ID, YT_URL, sizeLogger), /سقف تلگرام/);
    sizeLogger.fail("video_download", "file_too_large");
    assertEnvelope(sizeDiagnostic.events);
    assert.equal(oversizeNetwork.direct.downloads.length, 0, "known oversize media must not be downloaded");
    const sizeEvent = oneEvent(sizeDiagnostic.events, "spotify_music_video_download");
    assert.equal(sizeEvent.failureReason, "file_too_large");
    assert.equal(sizeEvent.errorType, "size_limit");
    assert.equal(sizeEvent.receivedBytes, 0);

    createCache();
    installNetwork({
      direct: {
        formats: [directFormat({ contentLength: undefined, bitrate: undefined, averageBitrate: undefined, approxDurationMs: undefined })],
      },
    });
    const resolved = await m.resolveDirectYoutubeVideo(YT_ID);
    assert.equal(resolved.plans[0].estimatedBytes, null);
    await assert.rejects(
      m.downloadDirectYoutubePlan(resolved.plans[0], 8),
      (error) => error?.failureReason === "file_too_large" && error.receivedBytes > 8
    );
  });

  await test("یکپارچه: شکست FFmpeg محلی بدون نشت stderr و با Cleanup گزارش می‌شود", async () => {
    const ffmpegError = new m.FfmpegError(`private mux ${SECRET_TOKEN}`, 1, `stderr ${URLS.directVideo}`);
    const result = await runFlow({ network: { direct: { formats: directAdaptivePair(), muxOutput: ffmpegError } } });
    assert.equal(result.summary.status, "failure");
    const event = oneEvent(result.events, "spotify_music_video_download");
    assert.equal(event.failureReason, "mux_failed");
    assert.equal(event.errorType, "provider");
    assert.equal(result.network.direct.mux.length, 1);
    assert.equal(existsSync(result.network.direct.mux[0].directory), false);
    assertNoSensitiveValues(result.lines, [ffmpegError.message, ffmpegError.stderr]);
  });

  await test("یکپارچه: شکست Clientهای مستقیم YouTube امن و بدون پیام خام ثبت می‌شود", async () => {
    const rawReason = `bot check private ${SECRET_TOKEN} ${URLS.progressive}`;
    const getInfoError = Object.assign(new Error(rawReason), {
      name: "YtdlError",
      code: "BOT_CHECK",
      attempts: [
        { client: "visionos", step: "playability", code: "BOT_CHECK", reason: rawReason },
        { client: "mweb", step: "po-token", code: "REQUEST_FAILED", reason: rawReason },
      ],
    });
    const result = await runFlow({ network: { direct: { getInfoError } } });
    const events = byEvent(result.events, "spotify_music_video_provider");
    assert.equal(events.length, 1);
    assert.equal(events[0].provider, "youtube-direct");
    assert.equal(events[0].status, "failure");
    assert.equal(events[0].failureReason, "youtube_bot_check");
    assert.equal(events[0].errorType, "provider");
    assert.deepEqual(events[0].attempts.map((attempt) => attempt.failureReason), ["playability_bot_check", "po_token_failed", "youtube_bot_check"]);
    assertNoSensitiveValues(result.lines, [rawReason]);
    assert.equal(result.summary.finalStage, "provider_resolution");
    assert.equal(result.summary.finalFailureReason, "youtube_bot_check");
    assert.equal(result.summary.successfulProviders, 0);
    assert.equal(result.summary.failedProviders, 1);
    assert.equal(result.summary.emptyProviders, 0);
    assert.equal(result.summary.downloadAttempts, 0);
  });

  const PROXY_PASSWORD = "proxy_secret_password_987654";
  const PROXY_URL = `http://proxyuser:${PROXY_PASSWORD}@127.0.0.1:8080`;
  const COOKIE_VALUE = "SAPISID=secret_sapisid_value_abcdef123456; __Secure-3PAPISID=secret_sapisid_value_abcdef123456";

  await test("Session اختیاری: BOT_CHECK به Proxy و Cookie escalate می‌شود و Plan همان Client را نگه می‌دارد", async () => {
    const steps = [];
    const proxyClient = sessionMockClient({ clientName: "visionos", getInfoError: botCheckLookupError() });
    const cookieClient = sessionMockClient({ clientName: "web_embedded" });
    const result = await runFlow({
      network: {
        direct: {
          getInfoError: botCheckLookupError(),
          session: { proxyUrl: PROXY_URL, cookie: COOKIE_VALUE },
          sessionClientFactory: (step, config) => {
            steps.push(step);
            assert.equal(config.proxyUrl, PROXY_URL);
            assert.equal(config.cookie, COOKIE_VALUE);
            return step.id === "proxy" ? proxyClient : cookieClient;
          },
        },
      },
    });
    assert.deepEqual(steps, [
      { id: "proxy", transport: "proxy", auth: "anonymous" },
      { id: "cookie", transport: "proxy", auth: "cookie" },
    ]);
    assert.equal(result.summary.status, "success");
    assert.equal(result.network.direct.getInfo, 1, "anonymous direct lookup must run exactly once");
    assert.equal(result.network.direct.downloads.length, 0, "media must not download through the refused identity");
    assert.deepEqual(cookieClient.calls.downloads, [18], "the winning cookie client must own the plan");
    assert.equal(proxyClient.calls.signals[0], cookieClient.calls.signals[0], "all escalations share one deadline signal");
    assert.equal(result.telegram.calls.videos.length, 1);
    assert.equal(result.cache.calls.dbWrite, 1, "cache v2 write path must stay intact");
    const provider = oneEvent(result.events, "spotify_music_video_provider");
    const finalAttempt = provider.attempts.at(-1);
    assert.equal(finalAttempt.status, "success");
    assert.equal(finalAttempt.youtubeTransport, "proxy");
    assert.equal(finalAttempt.youtubeAuth, "cookie");
    assertNoSensitiveValues(result.lines, [PROXY_URL, PROXY_PASSWORD, COOKIE_VALUE, "proxyuser"]);
  });

  await test("Session اختیاری: موفقیت ناشناس یا Proxy نیازی به مصرف Cookie ندارد", async () => {
    let factoryCalls = 0;
    createCache();
    installNetwork({
      direct: {
        session: { proxyUrl: PROXY_URL, cookie: COOKIE_VALUE },
        sessionClientFactory: () => { factoryCalls++; throw new Error("must not escalate a healthy lookup"); },
      },
    });
    const healthy = await m.resolveDirectYoutubeVideo(YT_ID);
    assert.equal(healthy.plans.length, 1);
    assert.equal(factoryCalls, 0);
    assert.equal(Object.hasOwn(healthy.trace.attempts.at(-1), "youtubeTransport"), false, "zero-config trace shape must not change");

    createCache();
    const proxyClient = sessionMockClient({ clientName: "tv" });
    const steps = [];
    installNetwork({
      direct: {
        getInfoError: botCheckLookupError(),
        session: { proxyUrl: PROXY_URL, cookie: COOKIE_VALUE },
        sessionClientFactory: (step) => { steps.push(step); return proxyClient; },
      },
    });
    const viaProxy = await m.resolveDirectYoutubeVideo(YT_ID);
    assert.deepEqual(steps, [{ id: "proxy", transport: "proxy", auth: "anonymous" }]);
    assert.equal(viaProxy.plans[0].client, proxyClient);
    assert.equal(viaProxy.trace.attempts.at(-1).youtubeAuth, "anonymous");
    assert.equal(viaProxy.trace.attempts.at(-1).youtubeTransport, "proxy");
  });

  await test("Session اختیاری: خطاهای دیگر و gate متادیتا هرگز دور زده نمی‌شوند", async () => {
    for (const { error, expected } of [
      { error: ytdlLookupError("REQUEST_FAILED"), expected: "network_error" },
      { error: ytdlLookupError("NO_FORMAT"), expected: "all_providers_empty" },
      { error: ytdlLookupError("PRIVATE"), expected: "youtube_private" },
      { error: ytdlLookupError("AUTH_FAILED"), expected: "youtube_auth_failed" },
      { error: ytdlLookupError("AGE_RESTRICTED"), expected: "youtube_age_restricted" },
    ]) {
      let calls = 0;
      const result = await runFlow({
        network: {
          direct: {
            getInfoError: error,
            // Proxy alone can never lift an age restriction or a network failure.
            session: { proxyUrl: PROXY_URL },
            sessionClientFactory: () => { calls++; return sessionMockClient(); },
          },
        },
      });
      assert.equal(calls, 0, `${error.code} must not escalate`);
      assert.equal(result.summary.finalFailureReason, expected, error.code);
    }

    const restrictedSteps = [];
    const cookieClient = sessionMockClient();
    createCache();
    installNetwork({
      direct: {
        getInfoError: ytdlLookupError("AGE_RESTRICTED"),
        session: { proxyUrl: PROXY_URL, cookie: COOKIE_VALUE },
        sessionClientFactory: (step) => { restrictedSteps.push(step); return cookieClient; },
      },
    });
    const ageResolved = await m.resolveDirectYoutubeVideo(YT_ID);
    assert.equal(ageResolved.plans.length, 1);
    assert.deepEqual(restrictedSteps, [{ id: "cookie", transport: "proxy", auth: "cookie" }]);

    const rejected = await runFlow({
      network: {
        direct: {
          getInfoError: botCheckLookupError(),
          session: { cookie: COOKIE_VALUE },
          sessionClientFactory: () => sessionMockClient({ details: { lengthSeconds: 120 } }),
        },
      },
    });
    assert.equal(rejected.summary.finalFailureReason, "duration_too_short");
    const metadataAttempt = oneEvent(rejected.events, "spotify_music_video_provider").attempts.at(-1);
    assert.equal(metadataAttempt.attempt, "player_metadata_validation");
    assert.equal(metadataAttempt.youtubeAuth, "cookie");
    assert.equal(rejected.network.direct.downloads.length, 0);
    assert.equal(rejected.telegram.calls.videos.length, 0);
    assert.equal(rejected.cache.calls.dbWrite, 0);

    const noFormats = await runFlow({
      network: {
        direct: {
          getInfoError: botCheckLookupError(),
          session: { cookie: COOKIE_VALUE },
          sessionClientFactory: () => sessionMockClient({ formats: [] }),
        },
      },
    });
    assert.equal(oneEvent(noFormats.events, "spotify_music_video_provider").status, "empty");
    assert.equal(noFormats.summary.finalFailureReason, "all_providers_empty");
  });

  await test("Session اختیاری: Cookie ردشده با AUTH_FAILED متوقف و بدون نشت گزارش می‌شود", async () => {
    const rejectedCookie = ytdlLookupError("AUTH_FAILED", [
      { client: "web_embedded", signedIn: false, step: "playability", code: "BOT_CHECK" },
      { client: "web_embedded", signedIn: true, step: "playability", code: "AUTH_FAILED" },
    ]);
    const result = await runFlow({
      network: {
        direct: {
          getInfoError: botCheckLookupError(),
          session: { cookie: COOKIE_VALUE },
          sessionClientFactory: () => sessionMockClient({ getInfoError: rejectedCookie }),
        },
      },
    });
    assert.equal(result.summary.finalStage, "provider_resolution");
    assert.equal(result.summary.finalFailureReason, "youtube_auth_failed");
    const attempts = oneEvent(result.events, "spotify_music_video_provider").attempts;
    const anonymousRung = attempts.find((attempt) => attempt.attempt === "web_embedded" && attempt.youtubeAuth === "anonymous");
    const signedRung = attempts.find((attempt) => attempt.attempt === "web_embedded" && attempt.youtubeAuth === "cookie");
    assert.equal(anonymousRung.failureReason, "playability_bot_check");
    assert.equal(signedRung.failureReason, "playability_auth_failed");
    assert.equal(attempts.at(-1).youtubeTransport, "direct");
    assertNoSensitiveValues(result.lines, [COOKIE_VALUE, "secret_sapisid_value_abcdef123456"]);
  });

  await test("Session اختیاری: خرابی شبکهٔ Proxy زنجیره را متوقف می‌کند", async () => {
    const steps = [];
    const result = await runFlow({
      network: {
        direct: {
          getInfoError: botCheckLookupError(),
          session: { proxyUrl: PROXY_URL, cookie: COOKIE_VALUE },
          sessionClientFactory: (step) => {
            steps.push(step.id);
            return sessionMockClient({ getInfoError: ytdlLookupError("REQUEST_FAILED") });
          },
        },
      },
    });
    assert.deepEqual(steps, ["proxy"], "a broken proxy must not trigger signed-in traffic through the same proxy");
    assert.equal(result.summary.finalFailureReason, "network_error");
    assert.equal(oneEvent(result.events, "spotify_music_video_provider").attempts.at(-1).youtubeTransport, "proxy");
    assertNoSensitiveValues(result.lines, [PROXY_URL, PROXY_PASSWORD, COOKIE_VALUE]);
  });

  await test("Session اختیاری: تنظیمات نامعتبر بدون شبکه و با کد امن گزارش می‌شوند", async () => {
    assert.deepEqual(m.readYoutubeSessionConfig({ YOUTUBE_COOKIE: `  ${COOKIE_VALUE}\n`, YOUTUBE_PROXY_URL: "   " }), {
      cookie: COOKIE_VALUE,
      proxyUrl: undefined,
    });
    assert.deepEqual(m.readYoutubeSessionConfig({}), { cookie: undefined, proxyUrl: undefined });
    for (const invalid of ["not-a-url", "ftp://127.0.0.1:21", "http://127.0.0.1:notaport", "socks5://127.0.0.1:1080"]) {
      assert.throws(() => m.createYoutubeProxyTransport(invalid), (error) => error?.failureReason === "invalid_youtube_proxy_url");
    }

    const badProxy = await runFlow({
      network: { direct: { getInfoError: botCheckLookupError(), session: { proxyUrl: "http://127.0.0.1:notaport" } } },
    });
    assert.equal(badProxy.summary.finalFailureReason, "invalid_youtube_proxy_url");
    assert.equal(oneEvent(badProxy.events, "spotify_music_video_provider").attempts.at(-1).attempt, "proxy_config");

    const badCookie = await runFlow({
      network: { direct: { getInfoError: botCheckLookupError(), session: { cookie: "foo=bar" } } },
    });
    assert.equal(badCookie.summary.finalFailureReason, "invalid_youtube_cookie");
    assert.equal(oneEvent(badCookie.events, "spotify_music_video_provider").attempts.at(-1).attempt, "cookie_config");
    assertNoSensitiveValues([...badProxy.lines, ...badCookie.lines], ["foo=bar"]);
  });

  await test("Session اختیاری: بودجهٔ مشترک Resolution سرریز نمی‌شود", async () => {
    let calls = 0;
    const result = await runFlow({
      network: {
        direct: {
          getInfoError: botCheckLookupError(),
          session: { proxyUrl: PROXY_URL, cookie: COOKIE_VALUE },
          sessionClientFactory: () => { calls++; return sessionMockClient(); },
          now: (() => {
            let tick = 0;
            return () => (++tick === 1 ? 1_000 : 15_500);
          })(),
        },
      },
    });
    assert.equal(calls, 0, "escalation must not start with <2s of the shared budget left");
    assert.equal(result.summary.finalFailureReason, "youtube_bot_check");
    const annotation = oneEvent(result.events, "spotify_music_video_provider").attempts
      .find((attempt) => attempt.failureReason === "session_budget_exhausted");
    assert.equal(annotation.optional, true);
    assert.equal(annotation.youtubeTransport, "proxy");
  });

  await test("Transport پروکسی: CONNECT، جداسازی اعتبارنامه، Headerها و Abort سالم کار می‌کنند", async () => {
    const sockets = new Set();
    const track = (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); };
    const originSeen = [];
    const origin = createServer((req, res) => {
      originSeen.push({ url: req.url, cookie: req.headers.cookie ?? null, test: req.headers["x-test"] ?? null, proxyAuth: req.headers["proxy-authorization"] ?? null });
      if (req.url === "/slow") return; // deliberately never answer; the caller must abort
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
    origin.on("connection", track);
    const tunnels = [];
    const proxy = createServer((req, res) => { res.writeHead(405); res.end(); });
    proxy.on("connection", track);
    proxy.on("connect", (req, clientSocket, head) => {
      track(clientSocket);
      tunnels.push({ authority: req.url, auth: req.headers["proxy-authorization"] ?? null });
      const [host, port] = req.url.split(":");
      const upstream = netConnect(Number(port), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      track(upstream);
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });

    let transport;
    try {
      const originPort = await listen(origin);
      const proxyPort = await listen(proxy);
      const proxyUrl = `http://proxyuser:${PROXY_PASSWORD}@127.0.0.1:${proxyPort}`;
      transport = m.createYoutubeProxyTransport(proxyUrl);
      // Same shape ytdl hands down after its timed(consented(...)) wrappers.
      const response = await transport.fetch(`http://127.0.0.1:${originPort}/echo`, {
        headers: new Headers({ Cookie: COOKIE_VALUE, "X-Test": "present" }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      assert.equal(tunnels.length, 1);
      assert.equal(tunnels[0].authority, `127.0.0.1:${originPort}`);
      assert.equal(tunnels[0].auth, `Basic ${Buffer.from(`proxyuser:${PROXY_PASSWORD}`).toString("base64")}`);
      assert.equal(originSeen[0].cookie, COOKIE_VALUE, "Headers instance must survive the undici boundary");
      assert.equal(originSeen[0].test, "present");
      assert.equal(originSeen[0].proxyAuth, null, "proxy credentials must never reach the origin server");

      await assert.rejects(
        transport.fetch(`http://127.0.0.1:${originPort}/slow`, { signal: AbortSignal.timeout(200) }),
        (error) => error?.name === "TimeoutError" || error?.cause?.name === "TimeoutError"
      );
      // Reuse through the production cache path: one pool per network identity.
      const first = m.createYoutubeSessionClient({ id: "proxy", transport: "proxy", auth: "anonymous" }, { proxyUrl }, 5_000);
      const second = m.createYoutubeSessionClient({ id: "proxy", transport: "proxy", auth: "anonymous" }, { proxyUrl }, 5_000);
      assert.equal(first, second);
    } finally {
      await m.closeYoutubeSessionsForTests();
      await transport?.agent.close().catch(() => {});
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => proxy.close(resolve));
      await new Promise((resolve) => origin.close(resolve));
    }
  });

  await test("یکپارچه: نبود Format مستقیم از failure قابل تمایز است", async () => {
    const result = await runFlow({ network: { direct: { formats: [] } } });
    const events = byEvent(result.events, "spotify_music_video_provider");
    assert.equal(events.length, 1);
    assert.equal(events[0].status, "empty");
    assert.equal(events[0].urlStatus, "not_applicable");
    assert.equal(events[0].failureReason, "no_compatible_mp4_format");
    assert.equal(result.summary.finalStage, "provider_resolution");
    assert.equal(result.summary.finalFailureReason, "all_providers_empty");
    assert.equal(result.summary.failedProviders, 0);
    assert.equal(result.summary.emptyProviders, 1);
    assert.equal(result.summary.unsuccessfulProviders, 1);
  });

  await test("یکپارچه: Player metadata دوباره ID، هویت، نسخه و مدت کاندیدای جستجو را تأیید می‌کند", async () => {
    const cases = [
      { patch: { id: "eeeeeeeeeee" }, reason: "youtube_id_mismatch" },
      { patch: { title: "Other Artist - Midnight City (Official Video)", author: { name: "Other Artist" } }, reason: "identity_mismatch" },
      { patch: { title: "M83 - Midnight City (Radio Edit)" }, reason: "variant_short_edit" },
      { patch: { title: "M83 - Midnight City (Official Audio)" }, reason: "audio_only_upload" },
      { patch: { title: "M83 - Midnight City (Official Video)" }, reason: "player_title_mismatch" },
      { patch: { lengthSeconds: 120 }, reason: "duration_too_short" },
    ];
    for (const item of cases) {
      const result = await runFlow({ network: { direct: { videoDetails: item.patch } } });
      assert.equal(result.summary.status, "failure", item.reason);
      assert.equal(result.summary.finalStage, "provider_resolution", item.reason);
      assert.equal(result.summary.finalFailureReason, item.reason);
      const provider = oneEvent(result.events, "spotify_music_video_provider");
      assert.equal(provider.attempts[0].attempt, "player_metadata_validation");
      assert.equal(result.network.direct.downloads.length, 0, `${item.reason} must fail before media download`);
      assert.equal(result.telegram.calls.videos.length, 0);
      assert.equal(result.cache.calls.dbWrite, 0);
    }

    for (const [playerDuration, expectedPlans] of [[237, 1], [236, 0], [244, 0]]) {
      createCache();
      installNetwork({ direct: { videoDetails: { lengthSeconds: playerDuration } } });
      const resolution = await m.resolveDirectYoutubeVideo(YT_ID, undefined, {
        title: "Midnight City",
        artist: "M83",
        // Deliberately no Spotify duration: search-to-player equality still applies.
        selectedDurationSec: 240,
      });
      assert.equal(resolution.plans.length, expectedPlans, `player duration ${playerDuration}`);
      if (!expectedPlans) {
        assert.equal(resolution.trace.attempts[0].failureReason, "player_duration_mismatch");
      }
    }
  });

  await test("یکپارچه: declared bytes ناقص Progressive/Adaptive رد می‌شود و Fallback سالم تحویل می‌شود", async () => {
    const audioBytes = Buffer.byteLength("test-aac-audio");
    const incompleteAdaptive = await runFlow({
      network: {
        direct: {
          formats: directAdaptivePair({ videoBytes: MP4.length + 7, audioBytes }),
        },
      },
    });
    const failedDownload = oneEvent(incompleteAdaptive.events, "spotify_music_video_download");
    assert.equal(failedDownload.failureReason, "incomplete_download");
    assert.equal(failedDownload.receivedBytes, MP4.length + audioBytes);
    assert.equal(incompleteAdaptive.summary.finalStage, "video_download");
    assert.equal(incompleteAdaptive.summary.finalFailureReason, "incomplete_download");
    assert.equal(incompleteAdaptive.network.direct.mux.length, 0, "incomplete streams must never reach FFmpeg");
    assert.equal(incompleteAdaptive.telegram.calls.videos.length, 0);
    assert.equal(incompleteAdaptive.cache.calls.dbWrite, 0);

    const recovered = await runFlow({
      network: {
        direct: {
          formats: [
            directFormat({ itag: 18, contentLength: MP4.length + 7 }),
            ...directAdaptivePair({ videoBytes: MP4.length, audioBytes }),
          ],
        },
      },
    });
    const attempts = byEvent(recovered.events, "spotify_music_video_download");
    assert.deepEqual(attempts.map((event) => [event.status, event.failureReason]), [
      ["failure", "incomplete_download"],
      ["success", null],
    ]);
    assert.equal(recovered.network.direct.mux.length, 1);
    assert.equal(recovered.summary.status, "success");
    assert.equal(recovered.summary.outcome, "delivered");
    assert.equal(recovered.telegram.calls.videos.length, 1);
    assert.equal(recovered.cache.dbValues.get(CACHE_KEY)?.data?.version, 2);
  });

  await test("رفتار مستقیم: اولویت Progressive حفظ می‌شود و هیچ سرویس جانبی صدا زده نمی‌شود", async () => {
    createCache();
    const formats = [
      directFormat({ itag: 18 }),
      directFormat({ itag: 135, hasAudio: false, hasVideo: true, audioCodec: undefined, url: URLS.directVideo }),
      directFormat({ itag: 140, hasAudio: true, hasVideo: false, videoCodec: undefined, height: undefined, url: URLS.directAudio }),
    ];
    const network = installNetwork({ direct: { formats }, downloads: { [URLS.progressive]: ALT_MP4 } });
    const diagnostic = collectDiagnostics();
    const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
    const output = await m.downloadYoutubeMusicVideo(YT_ID, YT_URL, logger);
    logger.succeed("delivered");
    assertEnvelope(diagnostic.events);
    assert.deepEqual(output.buffer, ALT_MP4);
    assert.equal(output.verification.valid, true);
    assert.equal(output.verification.actualDurationSec, 240);
    assert.deepEqual(network.providerStarts, ["youtube-direct"]);
    assert.deepEqual(network.direct.downloads, [18], "adaptive fallback must not run after valid progressive MP4");
    assert.deepEqual(network.downloads, [URLS.progressive]);
    assert.equal(network.cobalt.length, 0);
    assert.equal(network.provider.some((url) => /oceansaver|savetube|youtubei\/v1\/player/.test(url)), false);
    const providerEvents = byEvent(diagnostic.events, "spotify_music_video_provider");
    assert.deepEqual(providerEvents.map((event) => [event.provider, event.selectedForDownload, event.duplicateUrl]), [
      ["youtube-direct", true, false],
    ]);
  });

  await test("یکپارچه: شکست جریان مستقیم YouTube با نوع خطا و byte count", async () => {
    const result = await runFlow({
      network: { downloads: { [URLS.progressive]: { kind: "http", status: 502 } } },
    });
    const event = oneEvent(result.events, "spotify_music_video_download");
    assert.equal(event.status, "failure");
    assert.equal(event.failureReason, "network_error");
    assert.equal(event.errorType, "network");
    assert.equal(event.httpStatus, null, "ytdl-core owns low-level range responses");
    assert.equal(event.contentType, "video/mp4");
    assert.equal(event.declaredBytes, null);
    assert.equal(event.fileSizeBytes, 0);
    assert.equal(event.deliveryMode, "progressive");
    assert.equal(result.summary.finalStage, "video_download");
    assert.equal(result.summary.finalFailureReason, "all_downloads_network_error");
    assert.equal(byEvent(result.events, "spotify_music_video_mp4_validation").length, 0);
  });

  await test("دانلودر: timeout و stream failure بایت‌های دریافتی را حفظ می‌کنند و observer خطاگیر نیست", async () => {
    globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
      const signal = init.signal;
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    let timeoutTrace;
    const timeoutController = new AbortController();
    // Keep a referenced timer in this standalone script; AbortSignal.timeout's
    // internal timer is unref'ed and would otherwise let Node exit mid-await.
    const timeoutTimer = setTimeout(() => timeoutController.abort(new DOMException("timed out", "TimeoutError")), 5);
    try {
      await assert.rejects(
        m.downloadMediaItem({ type: "video", url: URLS.progressive }, timeoutController.signal, {
          onFailure(trace) { timeoutTrace = trace; throw new Error("observer must be ignored"); },
        }),
        /media fetch failed/
      );
    } finally {
      clearTimeout(timeoutTimer);
    }
    assert.equal(timeoutTrace.failureReason, "timeout");
    assert.equal(timeoutTrace.receivedBytes, 0);

    const partialError = Object.assign(new TypeError(`socket ${SECRET_TOKEN}`), { code: "ECONNRESET" });
    let partialStreamSent = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
      pull(controller) {
        if (!partialStreamSent) {
          partialStreamSent = true;
          controller.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
        } else {
          controller.error(partialError);
        }
      },
    }), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": "100" } });
    let streamTrace;
    await assert.rejects(
      m.downloadMediaItem({ type: "video", url: URLS.progressive }, undefined, {
        onResponse() { throw new Error("response observer ignored"); },
        onFailure(trace) { streamTrace = trace; },
      }),
      /socket/
    );
    assert.equal(streamTrace.failureReason, "stream_read_error");
    assert.equal(streamTrace.receivedBytes, 5);
    assert.equal(streamTrace.declaredBytes, 100);

    const diagnostic = collectDiagnostics();
    const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
    logger.recordVideoDownload({ provider: "youtube-progressive", attempt: 1, startedAt: Date.now(), trace: streamTrace });
    logger.fail("video_download", "stream_read_error");
    assertEnvelope(diagnostic.events);
    const event = oneEvent(diagnostic.events, "spotify_music_video_download");
    assert.equal(event.fileSizeBytes, 5);
    assert.equal(event.failureReason, "stream_read_error");
    assert.equal(event.errorType, "network");
    assert.equal(event.errorCode, "ECONNRESET");

    globalThis.fetch = async () => mediaRes(MP4);
    const success = await m.downloadMediaItem({ type: "video", url: URLS.progressive }, undefined, {
      async onResponse() { throw new Error("async observer must not break successful download"); },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(success.buffer, MP4);
    assert.equal(success.httpStatus, 200);
  });

  await test("یکپارچه: payload غیر MP4 در مرحلهٔ MP4 Validation رد و ساختارش ثبت می‌شود", async () => {
    const result = await runFlow({
      network: { downloads: { [URLS.progressive]: { kind: "webm" } } },
    });
    const download = oneEvent(result.events, "spotify_music_video_download");
    assert.equal(download.status, "success");
    assert.equal(download.fileSizeBytes, WEBM.length);
    const validation = oneEvent(result.events, "spotify_music_video_mp4_validation");
    assert.equal(validation.status, "failure");
    assert.equal(validation.valid, false);
    assert.equal(validation.structureValid, false);
    assert.equal(validation.structureResult, "webm_container");
    assert.equal(validation.failureReason, "webm_container");
    assert.equal(result.summary.finalStage, "mp4_validation");
    assert.equal(result.summary.finalFailureReason, "all_candidates_invalid_mp4");
  });

  await test("واحد: Media gate ساختار، codec، مدت واقعی و تخمینی را fail-closed بررسی می‌کند", async () => {
    const facts = {
      durationSec: 240,
      durationIsEstimate: false,
      packetStreamVerified: true,
      videoDurationSec: 240,
      audioDurationSec: 240,
      videoCodec: "h264",
      hasAudio: true,
      audioCodec: "aac",
      probeSource: "ffprobe",
    };
    const cases = [
      { name: "packet_mismatch", probe: { packetStreamVerified: false }, reason: "unverified_media_packet_stream" },
      { name: "short_container", probe: { durationSec: 120, videoDurationSec: 120, audioDurationSec: 120 }, reason: "incomplete_video_duration" },
      { name: "long_container", probe: { durationSec: 245, videoDurationSec: 245, audioDurationSec: 245 }, reason: "video_duration_mismatch" },
      { name: "short_video_stream", probe: { videoDurationSec: 120 }, reason: "incomplete_video_stream" },
      { name: "short_audio_stream", probe: { audioDurationSec: 120 }, reason: "incomplete_audio_stream" },
      { name: "estimated_duration", probe: { durationIsEstimate: true }, reason: "estimated_media_duration" },
      { name: "missing_duration", probe: { durationSec: null }, reason: "missing_media_duration" },
      { name: "wrong_video_codec", probe: { videoCodec: "hev1" }, reason: "unsupported_video_codec" },
      { name: "missing_audio", probe: { hasAudio: false, audioCodec: null }, reason: "missing_audio_stream" },
      { name: "wrong_audio_codec", probe: { audioCodec: "opus" }, reason: "unsupported_audio_codec" },
    ];
    for (const item of cases) {
      m.setMusicVideoMediaProbeForTests(async () => ({ ...facts, ...item.probe }));
      const verified = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240, expectedDurationSec: 180 });
      assert.equal(verified.valid, false, item.name);
      assert.equal(verified.failureReason, item.reason, item.name);
    }
    m.setMusicVideoMediaProbeForTests(async () => { throw new Error(`private ${SECRET_TOKEN}`); });
    const probeError = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
    assert.equal(probeError.failureReason, "media_probe_failed");
    assert.equal(probeError.probeFailure, "unknown");
    assert.ok(!JSON.stringify(probeError).includes(SECRET_TOKEN));
    m.setMusicVideoMediaProbeForTests(async () => { throw new m.FfprobeUnavailableError("package_load_failed"); });
    const unavailable = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
    assert.equal(unavailable.failureReason, "probe_unavailable");
    assert.equal(unavailable.probeFailure, "unavailable");
    assert.equal(unavailable.probeFailureDetail, "package_load_failed");
    const probeDeadline = new AbortController();
    probeDeadline.abort(new DOMException("deadline", "TimeoutError"));
    assert.equal((await m.verifyMusicVideoBuffer(MP4, {
      youtubeDurationSec: 240,
      signal: probeDeadline.signal,
    })).failureReason, "media_probe_timeout");

    let probeCalls = 0;
    m.setMusicVideoMediaProbeForTests(async () => { probeCalls++; return facts; });
    const headerOnly = await m.verifyMusicVideoBuffer(MP4.subarray(0, 24), { youtubeDurationSec: 240 });
    assert.equal(headerOnly.inspection.valid, true, "legacy signature and box structure are distinct facts");
    assert.equal(headerOnly.valid, false);
    assert.equal(headerOnly.failureReason, "missing_movie_box");
    assert.equal((await m.verifyMusicVideoBuffer(MP4.subarray(0, -2), { youtubeDurationSec: 240 })).failureReason, "truncated_or_malformed_boxes");
    assert.equal((await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 120, expectedDurationSec: 180 })).failureReason, "duration_too_short");
    assert.equal(probeCalls, 0, "invalid structure/declared duration must not invoke media probing");
    const complete = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240, expectedDurationSec: 180 });
    assert.equal(complete.valid, true);
    assert.equal(complete.actualDurationSec, 240);
  });

  await test("عدم retry برای Probe unavailable، timeout و خطای storage با Summary دقیق", async () => {
    const formats = [directFormat({ itag: 18 }), ...directAdaptivePair()];
    const cases = [
      { error: new m.FfprobeUnavailableError("package_load_failed"), reason: "probe_unavailable", category: "unavailable", detail: "package_load_failed" },
      { error: new m.FfmpegTimeoutError("timeout", 3_000), reason: "media_probe_timeout", category: "timeout", detail: null },
      { error: Object.assign(new Error("private disk error"), { code: "ENOSPC" }), reason: "media_probe_failed", category: "io", detail: null },
    ];
    for (const item of cases) {
      const result = await runFlow({ network: { direct: { formats }, mediaProbe: item.error } });
      const provider = oneEvent(result.events, "spotify_music_video_provider");
      const download = oneEvent(result.events, "spotify_music_video_download");
      const validation = oneEvent(result.events, "spotify_music_video_mp4_validation");
      assert.equal(provider.status, "success");
      assert.equal(provider.planCount, 2);
      assert.equal(download.status, "success");
      assert.equal(validation.status, "failure");
      assert.equal(validation.failureReason, item.reason);
      assert.equal(validation.probeFailure, item.category);
      assert.equal(validation.probeFailureDetail, item.detail);
      assert.equal(validation.mediaVerified, false);
      assert.equal(validation.packetStreamVerified, false);
      assert.equal(result.summary.finalStage, "mp4_validation");
      assert.equal(result.summary.finalFailureReason, item.reason);
      assert.equal(result.summary.successfulProviders, 1);
      assert.equal(result.summary.failedProviders, 0);
      assert.equal(result.summary.unsuccessfulProviders, 0);
      assert.equal(result.summary.winningProvider, null);
      assert.equal(result.summary.downloadAttempts, 1);
      assert.equal(result.summary.mp4ValidationAttempts, 1);
      assert.equal(result.summary.telegramUpload.status, "not_attempted");
      assert.equal(result.summary.cache.save, "not_attempted");
      assert.equal(result.telegram.calls.videos.length, 0);
      assert.equal(result.cache.calls.dbWrite, 0);
      assert.equal(result.cache.calls.redisSet, 0);
    }
    let probes = 0;
    const mixed = await runFlow({ network: { direct: { formats }, mediaProbe: async () => {
      if (++probes === 1) return { durationSec: 120, videoDurationSec: 120, audioDurationSec: 120, packetStreamVerified: true, videoCodec: "h264", hasAudio: true, audioCodec: "aac", probeSource: "ffprobe" };
      throw new m.FfprobeUnavailableError("binary_not_found");
    } } });
    assert.equal(mixed.summary.finalFailureReason, "probe_unavailable");
    assert.equal(mixed.summary.finalStage, "mp4_validation");
    assert.equal(mixed.summary.downloadAttempts, 2);
    assert.equal(mixed.summary.mp4ValidationAttempts, 2);
    assert.equal(mixed.telegram.calls.videos.length, 0);
    assert.equal(mixed.cache.calls.dbWrite, 0);
  });

  await test("یکپارچه: مدت کوتاه پس از دانلود هرگز به Telegram یا Cache نمی‌رسد", async () => {
    const rejected = await runFlow({
      network: {
        mediaProbe: { durationSec: 120, videoDurationSec: 120, audioDurationSec: 120 },
      },
    });
    const validation = oneEvent(rejected.events, "spotify_music_video_mp4_validation");
    assert.equal(validation.status, "failure");
    assert.equal(validation.mediaVerified, false);
    assert.equal(validation.youtubeDurationSec, 240);
    assert.equal(validation.actualDurationSec, 120);
    assert.equal(rejected.summary.finalStage, "mp4_validation");
    assert.equal(rejected.summary.finalFailureReason, "incomplete_video_duration");
    assert.equal(rejected.telegram.calls.videos.length, 0);
    assert.equal(rejected.cache.calls.dbWrite, 0);
    assert.equal(rejected.cache.calls.redisSet, 0);

    let probes = 0;
    const recovered = await runFlow({
      network: {
        direct: { formats: [directFormat({ itag: 18 }), ...directAdaptivePair()] },
        mediaProbe: async () => {
          probes++;
          const durationSec = probes === 1 ? 120 : 240;
          return {
            durationSec, videoDurationSec: durationSec, audioDurationSec: durationSec,
            packetStreamVerified: true,
            videoCodec: "h264", hasAudio: true, audioCodec: "aac", probeSource: "ffprobe",
          };
        },
      },
    });
    assert.equal(probes, 2);
    assert.deepEqual(byEvent(recovered.events, "spotify_music_video_mp4_validation").map((event) => event.failureReason), [
      "incomplete_video_duration", null,
    ]);
    assert.equal(recovered.summary.status, "success");
    assert.equal(recovered.telegram.calls.videos.length, 1);
    assert.equal(recovered.cache.dbValues.get(CACHE_KEY)?.data?.actualDurationSec, 240);
  });

  await test("Timeout سیگنال مشترک، فرآیند Probe واقعی را متوقف می‌کند", async () => {
    if (process.platform === "win32") return;
    const fakeProbe = join(dir, "blocking-probe");
    const pidPath = join(dir, "blocking-probe.pid");
    writeFileSync(fakeProbe, `#!/bin/sh\necho $$ > ${JSON.stringify(pidPath)}\nexec sleep 30\n`);
    chmodSync(fakeProbe, 0o700);
    m.setFfmpegBinariesForTests({ ffprobe: fakeProbe });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 400);
    try {
      await assert.rejects(m.runFfprobeJson("unused", { timeoutMs: 5_000, signal: controller.signal }), m.FfmpegTimeoutError);
      const pid = Number(readFileSync(pidPath, "utf8"));
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.throws(() => process.kill(pid, 0), (error) => error.code === "ESRCH");
    } finally {
      clearTimeout(timer);
      m.setFfmpegBinariesForTests(null);
    }
  });

  await test("Probe واقعی بدون باینری: شکست صریح و امن به‌جای اتکا به ساختار MP4", async () => {
    m.setMusicVideoMediaProbeForTests(null);
    m.setFfmpegBinariesForTests({ ffprobe: null, ffmpeg: null });
    try {
      const result = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
      assert.equal(result.inspection.structureValid, true);
      assert.equal(result.valid, false);
      assert.equal(result.failureReason, "probe_unavailable");
      assert.equal(result.probeFailure, "unavailable");
      assert.equal(result.probeFailureDetail, "binary_not_found");
      assert.equal(result.packetStreamVerified, false);
    } finally {
      m.setFfmpegBinariesForTests(null);
    }
    m.setFfmpegBinariesForTests({ ffprobe: join(dir, "nonexistent-probe"), ffmpeg: null });
    try {
      const result = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
      assert.equal(result.failureReason, "probe_unavailable");
      assert.equal(result.probeFailureDetail, "spawn_not_found");
      assert.equal(result.packetStreamVerified, false);
      assert.ok(!JSON.stringify(result).includes(dir));
    } finally {
      m.setFfmpegBinariesForTests(null);
    }
    if (process.platform !== "win32") {
      const badBinary = join(dir, "broken-probe-runtime");
      writeFileSync(badBinary, "#!/bin/sh\nexit 127\n", { mode: 0o755 });
      m.setFfmpegBinariesForTests({ ffprobe: badBinary, ffmpeg: null });
      try {
        const result = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
        assert.equal(result.failureReason, "probe_unavailable");
        assert.equal(result.probeFailureDetail, "binary_runtime_failed");
        assert.equal(result.packetStreamVerified, false);
      } finally {
        m.setFfmpegBinariesForTests(null);
      }
    }
  });

  await test("بازتولید ایزوله: loader بستهٔ FFprobe بدون manifest پلتفرم شکست می‌خورد", async () => {
    if (process.platform !== "linux" || process.arch !== "x64") return;
    // Outside the repository to prevent Node from finding the real ancestor node_modules.
    const isolated = mkdtempSync(join(tmpdir(), "ffprobe-isolated-trace-"));
    try {
      const source = join(root, "node_modules", "@ffprobe-installer");
      const loader = join(isolated, "node_modules", "@ffprobe-installer", "ffprobe");
      const platform = join(isolated, "node_modules", "@ffprobe-installer", "linux-x64");
      mkdirSync(join(loader, "lib"), { recursive: true });
      mkdirSync(platform, { recursive: true });
      for (const file of ["index.js", "package.json", "lib/verify-file.js"]) {
        copyFileSync(join(source, "ffprobe", file), join(loader, file));
      }
      // Use an executable fixture: the runtime resolver/loader is real, while
      // FFprobe's real media parsing is independently tested below.
      writeFileSync(join(platform, "ffprobe"), '#!/bin/sh\nprintf \'%s\' \'{"streams":[]}\'\n', { mode: 0o755 });
      const ffmpegStub = join(isolated, "node_modules", "@ffmpeg-installer", "ffmpeg");
      const staticStub = join(isolated, "node_modules", "ffmpeg-static");
      mkdirSync(ffmpegStub, { recursive: true });
      mkdirSync(staticStub, { recursive: true });
      writeFileSync(join(ffmpegStub, "index.js"), 'module.exports = { path: null };');
      writeFileSync(join(staticStub, "index.js"), 'module.exports = null;');
      const bundle = join(isolated, "ffmpeg.cjs");
      await build({ entryPoints: [join(root, "lib/ffmpeg.ts")], outfile: bundle, bundle: true, platform: "node", format: "cjs", packages: "external", logLevel: "silent" });
      const otherCwd = mkdtempSync(join(tmpdir(), "ffprobe-unrelated-cwd-"));
      const env = { ...process.env };
      delete env.FFPROBE_PATH;
      const script = `const m=require(${JSON.stringify(bundle)}); m.runFfprobeJson('ignored',{timeoutMs:2000}).then(() => process.stdout.write('loaded'), e => process.stdout.write(e.detail || 'unexpected_error'))`;
      try {
        assert.equal(execFileSync(process.execPath, ["-e", script], { cwd: otherCwd, env, encoding: "utf8" }), "platform_manifest_missing");
        copyFileSync(join(source, "linux-x64", "package.json"), join(platform, "package.json"));
        assert.equal(execFileSync(process.execPath, ["-e", script], { cwd: otherCwd, env, encoding: "utf8" }), "loaded");
      } finally {
        rmSync(otherCwd, { recursive: true, force: true });
      }
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  });

  await test("یکپارچه: FFprobe با mode غیراجرایی و بدون install script در /tmp اجرا و cache می‌شود", async () => {
    if (process.platform === "win32") return;
    const source = join(dir, "read-only-ffprobe");
    const expected = {
      format: { duration: "2.000000", format_name: "mov,mp4,m4a,3gp,3g2,mj2" },
      streams: [{ codec_type: "video", codec_name: "h264", nb_frames: "24", nb_read_packets: "24" }],
    };
    writeFileSync(source, `#!/bin/sh\nprintf '%s' '${JSON.stringify(expected)}'\n`, { mode: 0o644 });
    chmodSync(source, 0o644);
    assert.throws(() => accessSync(source, constants.X_OK));

    const previousEnv = process.env.FFPROBE_PATH;
    try {
      process.env.FFPROBE_PATH = source;
      m.setFfmpegBinariesForTests(null);
      const resolved = m.ffprobeBinary();
      assert.ok(resolved, "a private executable copy should be available");
      assert.notEqual(resolved, source);
      accessSync(resolved, constants.X_OK);
      assert.throws(() => accessSync(source, constants.X_OK), "read-only source must not be chmodded");
      const probed = await m.runFfprobeJson("ignored.mp4", { timeoutMs: 2_000, countPackets: true });
      assert.deepEqual(probed.json, expected);
      assert.equal(m.ffprobeBinary(), resolved, "warm invocations should reuse one materialized copy");
    } finally {
      if (previousEnv === undefined) delete process.env.FFPROBE_PATH;
      else process.env.FFPROBE_PATH = previousEnv;
      m.setFfmpegBinariesForTests(null);
    }
  });

  await test("Copy Failure: خطای materialization کد دقیق و امن می‌دهد، بدون نشت مسیر", async () => {
    m.setMusicVideoMediaProbeForTests(null);
    m.setFfmpegBinariesForTests(null);
    m.setFfprobeMaterializationIoForTests(null);
    // This test asserts the FFprobe materialization detail codes, so the FFmpeg
    // demux fallback is disabled here; it has its own tests below.
    m.setFfmpegBinariesForTests({ ffmpeg: null });
    const source = join(dir, "copy-failure-ffprobe");
    writeFileSync(source, '#!/bin/sh\nprintf \'%s\' \'{"streams":[]}\'\n', { mode: 0o644 });
    chmodSync(source, 0o644);
    const previousEnv = process.env.FFPROBE_PATH;
    process.env.FFPROBE_PATH = source;
    // accessSync always denies execute access: this is the state where no
    // candidate in the bundle is executable (postinstall blocked), so every
    // resolution candidate goes through materialization and hits the injected
    // syscall failure. This keeps the test independent of the local file mode.
    const noExecute = () => {
      throw Object.assign(new Error("exec denied"), { code: "EACCES" });
    };
    const scenarios = [
      {
        detail: "materialized_not_executable",
        io: () => ({ accessSync: noExecute }),
      },
      {
        detail: "copy_no_space",
        io: () => ({ accessSync: noExecute, copyFileSync: () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); } }),
      },
      {
        detail: "copy_permission_denied",
        io: () => ({ accessSync: noExecute, copyFileSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } }),
      },
      {
        detail: "copy_failed",
        io: () => ({ accessSync: noExecute, chmodSync: () => { throw Object.assign(new Error("io error"), { code: "EIO" }); } }),
      },
    ];
    try {
      for (const scenario of scenarios) {
        m.setFfprobeMaterializationIoForTests(scenario.io());
        const result = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
        assert.equal(result.valid, false, scenario.detail);
        assert.equal(result.inspection.structureValid, true, "the MP4 structure itself is still valid");
        assert.equal(result.failureReason, "probe_unavailable", scenario.detail);
        assert.equal(result.probeFailure, "unavailable", scenario.detail);
        assert.equal(result.probeFailureDetail, scenario.detail, scenario.detail);
        assert.equal(result.packetStreamVerified, false, scenario.detail);
        const serialized = JSON.stringify(result);
        assert.ok(!serialized.includes(dir), scenario.detail);
        assert.ok(!serialized.includes(source), scenario.detail);
        assert.ok(!serialized.includes("telegram-bot-ffprobe-"), scenario.detail);
      }
    } finally {
      m.setFfprobeMaterializationIoForTests(null);
      if (previousEnv === undefined) delete process.env.FFPROBE_PATH;
      else process.env.FFPROBE_PATH = previousEnv;
      m.setFfmpegBinariesForTests(null);
    }
  });

  await test("Probe Success: chmod زمان build، probe مستقیم فایل دانلودشده و fallback /tmp", async () => {
    if (process.platform !== "linux" || process.arch !== "x64") return;
    const packaged = join(root, "node_modules", "@ffprobe-installer", "linux-x64", "ffprobe");
    if (!existsSync(packaged)) return;
    m.setMusicVideoMediaProbeForTests(null);
    m.setFfmpegBinariesForTests(null);
    m.setFfprobeMaterializationIoForTests(null);
    const mediaPath = join(dir, "probe-success.mp4");
    await m.runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=128x72:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-movflags", "+faststart", mediaPath,
    ], { timeoutMs: 10_000 });
    const bytes = readFileSync(mediaPath);
    const binary = join(dir, "build-time-ffprobe");
    copyFileSync(packaged, binary);
    chmodSync(binary, 0o644);
    assert.throws(() => accessSync(binary, constants.X_OK));
    const output = execFileSync(process.execPath, [
      join(root, "scripts", "ensure-ffprobe-executable.mjs"),
      binary,
    ], { encoding: "utf8" });
    assert.match(output, /chmod 0755/);
    accessSync(binary, constants.X_OK);

    const previousEnv = process.env.FFPROBE_PATH;
    let materialized = null;
    try {
      process.env.FFPROBE_PATH = binary;
      assert.equal(m.ffprobeBinary(), binary, "build-time chmod means no runtime /tmp copy is needed");
      const direct = await m.verifyMusicVideoBuffer(bytes, { youtubeDurationSec: 2, expectedDurationSec: 2 });
      assert.equal(direct.valid, true, direct.failureReason ?? "expected verified probe success");
      assert.equal(direct.probeSource, "ffprobe");
      assert.equal(direct.packetStreamVerified, true);
      assert.equal(direct.videoCodec, "h264");
      assert.equal(direct.audioCodec, "aac");
      assert.ok(Math.abs(direct.actualDurationSec - 2) <= 0.2);

      chmodSync(binary, 0o644);
      assert.throws(() => accessSync(binary, constants.X_OK));
      materialized = m.ffprobeBinary();
      assert.ok(materialized && materialized !== binary, "0644 runtime binary still falls back to a private copy");
      accessSync(materialized, constants.X_OK);
      const copied = await m.verifyMusicVideoBuffer(bytes, { youtubeDurationSec: 2, expectedDurationSec: 2 });
      assert.equal(copied.valid, true, copied.failureReason ?? "materialized copy must probe the real file");
      assert.equal(copied.packetStreamVerified, true);
    } finally {
      if (previousEnv === undefined) delete process.env.FFPROBE_PATH;
      else process.env.FFPROBE_PATH = previousEnv;
      m.setFfmpegBinariesForTests(null);
      if (materialized) rmSync(join(materialized, ".."), { recursive: true, force: true });
      rmSync(binary, { force: true });
    }
  });

  await test("Probe Unavailable: کد دقیق در رویداد و Summary، بدون retry/upload/cache", async () => {
    const formats = [directFormat({ itag: 18 }), ...directAdaptivePair()];
    for (const detail of ["materialized_not_executable", "copy_no_space", "copy_failed", "copy_permission_denied"]) {
      const result = await runFlow({
        network: { direct: { formats }, mediaProbe: new m.FfprobeUnavailableError(detail) },
      });
      const validation = oneEvent(result.events, "spotify_music_video_mp4_validation");
      assert.equal(validation.status, "failure", detail);
      assert.equal(validation.failureReason, "probe_unavailable", detail);
      assert.equal(validation.probeFailure, "unavailable", detail);
      assert.equal(validation.probeFailureDetail, detail, detail);
      assert.equal(validation.mediaVerified, false, detail);
      assert.equal(validation.packetStreamVerified, false, detail);
      assert.equal(result.summary.status, "failure", detail);
      assert.equal(result.summary.outcome, "failed", detail);
      assert.equal(result.summary.finalStage, "mp4_validation", detail);
      assert.equal(result.summary.finalFailureReason, "probe_unavailable", detail);
      assert.equal(result.summary.providersAttempted, 1, detail);
      assert.equal(result.summary.successfulProviders, 1, detail);
      assert.equal(result.summary.failedProviders, 0, detail);
      assert.equal(result.summary.winningProvider, null, detail);
      assert.equal(result.summary.downloadAttempts, 1, "probe/copy failure must not retry the download");
      assert.equal(result.summary.mp4ValidationAttempts, 1, detail);
      assert.equal(result.summary.telegramUpload.status, "not_attempted", detail);
      assert.equal(result.summary.cache.save, "not_attempted", detail);
      assert.equal(result.telegram.calls.videos.length, 0, detail);
      assert.equal(result.cache.calls.dbWrite, 0, detail);
      assert.equal(result.cache.calls.redisSet, 0, detail);
      assert.deepEqual(result.network.downloads, [URLS.progressive], detail);
    }
  });

  await test("Probe Timeout: timeout واقعی Probe و Summary بدون retry", async () => {
    const formats = [directFormat({ itag: 18 }), ...directAdaptivePair()];
    const result = await runFlow({
      network: {
        direct: { formats },
        mediaProbe: new m.FfmpegTimeoutError("ffmpeg process exceeded 3000ms", 3_000),
      },
    });
    const validation = oneEvent(result.events, "spotify_music_video_mp4_validation");
    assert.equal(validation.status, "failure");
    assert.equal(validation.failureReason, "media_probe_timeout");
    assert.equal(validation.probeFailure, "timeout");
    assert.equal(validation.probeFailureDetail, null);
    assert.equal(validation.packetStreamVerified, false);
    assert.equal(result.summary.finalStage, "mp4_validation");
    assert.equal(result.summary.finalFailureReason, "media_probe_timeout");
    assert.equal(result.summary.downloadAttempts, 1);
    assert.equal(result.summary.mp4ValidationAttempts, 1);
    assert.equal(result.summary.telegramUpload.status, "not_attempted");
    assert.equal(result.telegram.calls.videos.length, 0);
    assert.equal(result.cache.calls.dbWrite, 0);
    assert.deepEqual(result.network.downloads, [URLS.progressive]);

    if (process.platform === "win32") return;
    m.setMusicVideoMediaProbeForTests(null);
    const slowProbe = join(dir, "slow-probe");
    writeFileSync(slowProbe, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(slowProbe, 0o700);
    m.setFfmpegBinariesForTests({ ffprobe: slowProbe });
    try {
      await assert.rejects(m.runFfprobeJson("unused", { timeoutMs: 300 }), m.FfmpegTimeoutError);
    } finally {
      m.setFfmpegBinariesForTests(null);
    }
  });

  await test("FFprobe با cwd متفاوت و بدون globalThis.require از پکیج resolve می‌شود", async () => {
    const out = join(dir, "ffprobe-cjs-test.cjs");
    await build({
      entryPoints: [join(root, "lib/ffmpeg.ts")], outfile: out,
      bundle: true, platform: "node", format: "cjs", packages: "external", logLevel: "silent",
    });
    const source = `const load = require; delete globalThis.require; delete process.env.FFPROBE_PATH; const m = load(${JSON.stringify(out)}); const p = m.ffprobeBinary(); if (!p) process.exit(2); process.stdout.write(p);`;
    const path = execFileSync(process.execPath, ["-e", source], { cwd: dir, encoding: "utf8" }).trim();
    accessSync(path, constants.X_OK);
    const version = execFileSync(path, ["-version"], { encoding: "utf8", timeout: 5_000 });
    assert.match(version, /ffprobe version/i);
  });

  await test("یکپارچه: FFprobe واقعی MP4 کامل H.264/AAC را می‌پذیرد و مدت کوتاه را رد می‌کند", async () => {
    m.setMusicVideoMediaProbeForTests(null);
    const output = join(dir, "real-two-second-mv.mp4");
    await m.runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=12",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-movflags", "+faststart", output,
    ], { timeoutMs: 10_000 });
    const bytes = readFileSync(output);
    const complete = await m.verifyMusicVideoBuffer(bytes, { youtubeDurationSec: 2, expectedDurationSec: 2 });
    assert.equal(complete.valid, true, complete.failureReason ?? "expected real MP4 verification");
    assert.equal(complete.videoCodec, "h264");
    assert.equal(complete.audioCodec, "aac");
    assert.equal(complete.packetStreamVerified, true);
    assert.equal(complete.probeSource, "ffprobe");
    assert.ok(Math.abs(complete.actualDurationSec - 2) <= 0.1);
    const short = await m.verifyMusicVideoBuffer(bytes, { youtubeDurationSec: 6, expectedDurationSec: 2 });
    assert.equal(short.valid, false);
    assert.equal(short.failureReason, "incomplete_video_duration");

    // Keep moov and the original 2s header intact, make mdat extend to EOF, and
    // remove media bytes cleanly. Box/header checks alone accept this fixture;
    // only a full packet read can prove that most of the video is absent.
    const partialBytes = Buffer.from(bytes.subarray(0, Math.floor(bytes.length * 0.65)));
    const mdatTypeOffset = partialBytes.indexOf(Buffer.from("mdat", "ascii"));
    assert.ok(mdatTypeOffset >= 4);
    partialBytes.writeUInt32BE(0, mdatTypeOffset - 4);
    assert.equal(m.inspectMp4VideoBuffer(partialBytes).structureValid, true);
    const partial = await m.verifyMusicVideoBuffer(partialBytes, { youtubeDurationSec: 2, expectedDurationSec: 2 });
    assert.equal(partial.valid, false);
    assert.ok(["media_probe_failed", "unverified_media_packet_stream"].includes(partial.failureReason));

    const truncated = await m.verifyMusicVideoBuffer(bytes.subarray(0, -32), { youtubeDurationSec: 2 });
    assert.equal(truncated.valid, false);
    assert.equal(truncated.failureReason, "truncated_or_malformed_boxes");
  });

  await test("واحد: وقتی FFprobe در دسترس نیست، demux واقعی FFmpeg منبع حقیقت است", async () => {
    m.setMusicVideoMediaProbeForTests(null);
    m.setFfprobeMaterializationIoForTests(null);
    const header = [
      "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'candidate.mp4':",
      "  Duration: 00:04:00.00, start: 0.000000, bitrate: 400 kb/s",
      "  Stream #0:0(und): Video: h264 (avc1 / 0x31637661), yuv420p, 1280x720, 400 kb/s, 30 fps, 30 tbr, 90k tbn",
      "  Stream #0:1(und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 128 kb/s",
    ].join("\n");
    const progress = (microseconds) => `frame=7200\nfps=30\nout_time_us=${microseconds}\nprogress=end\n`;
    const scenarios = [
      { name: "clean", stderr: header, stdout: progress(239_900_000), verified: true, reason: null },
      {
        name: "partial file reported on stderr with exit 0",
        stderr: `${header}\n[mov,mp4,m4a,3gp,3g2,mj2 @ 0x1] stream 1, offset 0xbab4: partial file\ncandidate.mp4: Invalid data found when processing input`,
        stdout: progress(239_900_000),
        verified: false,
        reason: "unverified_media_packet_stream",
      },
      {
        name: "demux stops before the declared duration",
        stderr: header,
        stdout: progress(120_000_000),
        verified: false,
        reason: "unverified_media_packet_stream",
      },
      {
        name: "no progress output at all",
        stderr: header,
        stdout: "",
        verified: false,
        reason: "unverified_media_packet_stream",
      },
    ];
    try {
      // Only FFprobe is unavailable; FFmpeg resolves from the bundle exactly as
      // it does when muxing adaptive streams in the same runtime.
      m.setFfmpegBinariesForTests({ ffprobe: null });
      for (const scenario of scenarios) {
        const seen = [];
        m.setFfmpegRunnerForTests(async (bin, args) => {
          seen.push({ bin, args });
          return { stdout: Buffer.from(scenario.stdout, "utf8"), stderr: scenario.stderr, elapsedMs: 12 };
        });
        const result = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
        const demux = seen.find((call) => call.args.includes("-f") && call.args.includes("null"));
        assert.ok(demux, `${scenario.name}: ffmpeg must demux the source to the null muxer`);
        assert.ok(demux.args.includes("-map"), `${scenario.name}: both streams must be demuxed`);
        assert.equal(result.probeSource, "ffmpeg-demux", scenario.name);
        assert.equal(result.packetStreamVerified, scenario.verified, scenario.name);
        assert.equal(result.failureReason, scenario.reason, scenario.name);
        assert.equal(result.valid, scenario.verified, scenario.name);
        assert.equal(result.videoCodec, "h264", scenario.name);
        assert.equal(result.audioCodec, "aac", scenario.name);
        assert.ok(Math.abs(result.actualDurationSec - 240) <= 0.1 || result.actualDurationSec === null, scenario.name);
      }

      // A crash of that ffmpeg run is still fail-closed.
      m.setFfmpegRunnerForTests(async () => { throw new m.FfmpegError("ffmpeg exited with code 1", 1, header); });
      const crashed = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
      assert.equal(crashed.valid, false);
      assert.equal(crashed.packetStreamVerified, false);
      assert.equal(crashed.probeSource, "ffmpeg-demux");
      assert.equal(crashed.failureReason, "unverified_media_packet_stream");

      // Unreadable input (no recognizable stream in the header) never becomes a
      // silent "structure looks fine" approval.
      m.setFfmpegRunnerForTests(async () => ({ stdout: Buffer.alloc(0), stderr: "moov atom not found", elapsedMs: 5 }));
      const unreadable = await m.verifyMusicVideoBuffer(MP4, { youtubeDurationSec: 240 });
      assert.equal(unreadable.valid, false);
      assert.equal(unreadable.failureReason, "media_probe_failed");
      assert.equal(unreadable.packetStreamVerified, false);
    } finally {
      m.setFfmpegRunnerForTests(null);
      m.setFfmpegBinariesForTests(null);
    }
  });

  await test("یکپارچه: بدون FFprobe، MP4 واقعی با demux خود FFmpeg تأیید و فایل بریده رد می‌شود", async () => {
    if (process.platform === "win32") return;
    m.setMusicVideoMediaProbeForTests(null);
    m.setFfprobeMaterializationIoForTests(null);
    const output = join(dir, "demux-fallback-source.mp4");
    await m.runFfmpeg([
      "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=12",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "2", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-movflags", "+faststart", output,
    ], { timeoutMs: 10_000 });
    const bytes = readFileSync(output);
    try {
      m.setFfmpegBinariesForTests({ ffprobe: null });
      const complete = await m.verifyMusicVideoBuffer(bytes, { youtubeDurationSec: 2, expectedDurationSec: 2 });
      assert.equal(complete.probeSource, "ffmpeg-demux");
      assert.equal(complete.packetStreamVerified, true, complete.failureReason ?? "expected a verified demux");
      assert.equal(complete.valid, true, complete.failureReason ?? "expected demux verification success");
      assert.equal(complete.videoCodec, "h264");
      assert.equal(complete.audioCodec, "aac");
      assert.ok(Math.abs(complete.actualDurationSec - 2) <= 0.1);

      // Same truncated fixture that structural checks still accept: only a full
      // demux can prove that most of the media bytes are missing.
      const partialBytes = Buffer.from(bytes.subarray(0, Math.floor(bytes.length * 0.65)));
      const mdatTypeOffset = partialBytes.indexOf(Buffer.from("mdat", "ascii"));
      assert.ok(mdatTypeOffset >= 4);
      partialBytes.writeUInt32BE(0, mdatTypeOffset - 4);
      assert.equal(m.inspectMp4VideoBuffer(partialBytes).structureValid, true);
      const partial = await m.verifyMusicVideoBuffer(partialBytes, { youtubeDurationSec: 2, expectedDurationSec: 2 });
      assert.equal(partial.valid, false);
      assert.ok(["media_probe_failed", "unverified_media_packet_stream"].includes(partial.failureReason));
      assert.equal(partial.packetStreamVerified, false);
    } finally {
      m.setFfmpegBinariesForTests(null);
    }
  });

  await test("یکپارچه: شکست Telegram upload با کد/نوع خطا و حجم تلاش‌شده", async () => {
    const result = await runFlow({
      telegram: { onVideo: () => { throw grammyError(429, "Too Many Requests: retry after 3"); } },
    });
    const event = oneEvent(result.events, "spotify_music_video_telegram_upload");
    assert.equal(event.status, "failure");
    assert.equal(event.failureReason, "telegram_rate_limited");
    assert.equal(event.telegramErrorCode, 429);
    assert.equal(event.errorCode, 429);
    assert.equal(event.errorName, "GrammyError");
    assert.equal(event.errorType, "telegram_api");
    assert.equal(event.fileSizeBytes, MP4.length);
    assert.equal(event.uploadedFileSizeBytes, null);
    assert.equal(result.summary.finalStage, "telegram_upload");
    assert.equal(result.summary.finalFailureReason, "telegram_rate_limited");
    assert.equal(result.summary.telegramUpload.status, "failure");
    assert.equal(result.cache.calls.dbWrite, 0);
  });

  await test("یکپارچه: Cache hit فقط metadata + cache + Telegram را اجرا می‌کند", async () => {
    const cache = createCache();
    cache.seedRedis(verifiedCacheEntry());
    const result = await runFlow({ cache });
    assert.equal(result.summary.status, "success");
    assert.equal(result.summary.outcome, "cache_hit");
    assert.equal(result.summary.cacheStatus, "hit");
    assert.equal(result.summary.providersAttempted, 0);
    assert.equal(result.summary.downloadAttempts, 0);
    assert.equal(result.network.search.length, 0);
    assert.equal(result.telegram.calls.videos[0].file, CACHED_FILE_ID);
    const cacheEvent = oneEvent(result.events, "spotify_music_video_cache");
    assert.equal(cacheEvent.status, "hit");
    assert.equal(cacheEvent.cachePolicyVersion, 2);
    assert.equal(cacheEvent.cacheSource, "redis");
    assert.equal(cache.calls.dbRead, 0);
    const upload = oneEvent(result.events, "spotify_music_video_telegram_upload");
    assert.equal(upload.source, "cache");
    assert.equal(upload.status, "success");
    assert.equal(upload.attemptedBytes, 0);
    assert.equal(upload.uploadedFileSizeBytes, 0);
    assert.equal(upload.remoteFileSizeBytes, MP4.length);
  });

  await test("یکپارچه: Cache قدیمی کوتاه/تأییدنشده نادیده گرفته و با نسخهٔ تأییدشده جایگزین می‌شود", async () => {
    const cache = createCache();
    cache.seedRedis(CACHED_FILE_ID); // Production entries before v2 were bare file_ids.
    const refreshed = await runFlow({ cache });
    const lookup = byEvent(refreshed.events, "spotify_music_video_cache")[0];
    assert.equal(lookup.status, "invalid");
    assert.equal(lookup.missReason, "unverified_entry");
    assert.equal(lookup.cachePolicyVersion, 2);
    assert.equal(lookup.layers.find(layer => layer.layer === "redis").failureReason, "unverified_cache_entry");
    assert.equal(lookup.failureReason, "unverified_cache_entry");
    assert.equal(refreshed.network.search.length, 1);
    assert.equal(refreshed.telegram.calls.videos.length, 1);
    assert.ok(refreshed.telegram.calls.videos[0].file instanceof m.InputFile);
    assert.equal(refreshed.summary.outcome, "delivered");
    const replacement = cache.redisValues.get(CACHE_KEY);
    assert.equal(replacement?.version, 2);
    assert.equal(replacement?.fileId, NEW_FILE_ID);
    assert.equal(replacement?.actualDurationSec, 240);

    const reused = await runFlow({ cache });
    assert.equal(reused.summary.outcome, "cache_hit");
    assert.equal(reused.network.search.length, 0);
    assert.equal(reused.network.direct.getInfo, 0);
    assert.equal(reused.telegram.calls.videos[0].file, NEW_FILE_ID);
    assert.equal(cache.calls.dbWrite, 1, "verified replacement should be reused without another upload/save");
  });

  await test("کش: Redis miss → DB hit، expiry legacy/JSON و payload نامعتبر", async () => {
    const cases = [
      {
        name: "database_hit_with_warm_failure",
        cache: { redisSetError: true, dbValues: [[CACHE_KEY, { key: CACHE_KEY, data: verifiedCacheEntry(), updatedAt: new Date() }]] },
        expected: { value: CACHED_FILE_ID, status: "hit", degraded: true, source: "database" },
      },
      {
        name: "expired_json",
        cache: { dbValues: [[CACHE_KEY, { key: CACHE_KEY, data: verifiedCacheEntry({ expiresAt: Date.now() - 1_000 }), updatedAt: new Date(Date.now() - 100_000) }]] },
        expected: { value: null, status: "invalid", reason: "expired_cache_entry", missReason: "expired" },
      },
      {
        name: "expired_legacy_string",
        cache: { dbValues: [[CACHE_KEY, { key: CACHE_KEY, data: CACHED_FILE_ID, updatedAt: new Date(Date.now() - 31 * 86_400_000) }]] },
        expected: { value: null, status: "invalid", reason: "expired_cache_entry", missReason: "expired" },
      },
      {
        name: "legacy_string_quarantined",
        cache: { redisValues: [[CACHE_KEY, CACHED_FILE_ID]] },
        expected: { value: null, status: "invalid", reason: "unverified_cache_entry", missReason: "unverified_entry" },
      },
      {
        name: "unversioned_json_quarantined",
        cache: { redisValues: [[CACHE_KEY, { fileId: CACHED_FILE_ID, expiresAt: Date.now() + 60_000 }]] },
        expected: { value: null, status: "invalid", reason: "unverified_cache_entry", missReason: "unverified_entry" },
      },
      {
        name: "short_verification_rejected",
        cache: { redisValues: [[CACHE_KEY, verifiedCacheEntry({ youtubeDurationSec: 120, actualDurationSec: 120 })]] },
        expected: { value: null, status: "invalid", reason: "cache_duration_mismatch", missReason: "duration_mismatch" },
      },
      {
        name: "current_spotify_duration_rechecked",
        cache: { redisValues: [[CACHE_KEY, verifiedCacheEntry({
          youtubeDurationSec: 120, actualDurationSec: 120, expectedDurationSec: 120,
        })]] },
        expectedDurationSec: 180,
        expected: { value: null, status: "invalid", reason: "cache_duration_mismatch", missReason: "duration_mismatch" },
      },
      {
        name: "invalid_payload",
        cache: { redisValues: [[CACHE_KEY, { unexpected: SECRET_TOKEN }]] },
        expected: { value: null, status: "invalid", reason: "invalid_cache_payload", missReason: "invalid_payload" },
      },
    ];
    for (const item of cases) {
      createCache(item.cache);
      const diagnostic = collectDiagnostics();
      const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
      const startedAt = Date.now();
      let observed;
      const observer = (trace) => {
        observed = trace;
        logger.recordCache(startedAt, trace);
        throw new Error("cache observer must be fail-open");
      };
      const value = item.expectedDurationSec === undefined
        ? await m.lookupYoutubeMusicVideoFile(TRACK_ID, observer)
        : await m.lookupYoutubeMusicVideoFile(TRACK_ID, item.expectedDurationSec, observer);
      assert.ok(observed);
      assertEnvelope(diagnostic.events, { summary: false });
      const event = oneEvent(diagnostic.events, "spotify_music_video_cache");
      assert.equal(value?.fileId ?? value, item.expected.value, item.name);
      assert.equal(event.status, item.expected.status, item.name);
      if (item.expected.degraded !== undefined) assert.equal(event.degraded, item.expected.degraded);
      if (item.expected.source) assert.equal(event.cacheSource, item.expected.source);
      if (item.expected.reason) assert.equal(event.failureReason, item.expected.reason);
      if (item.expected.missReason) assert.equal(event.missReason, item.expected.missReason);
    }
  });

  await test("کش: read/write/invalidation failure و partial success دقیق و fail-open است", async () => {
    async function captureOperation(cacheOptions, operation) {
      createCache(cacheOptions);
      const diagnostic = collectDiagnostics();
      const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
      const startedAt = Date.now();
      const observer = (trace) => {
        logger.recordCache(startedAt, trace);
        throw new Error("observer failure must not escape");
      };
      if (operation === "lookup") await m.lookupYoutubeMusicVideoFile(TRACK_ID, observer);
      if (operation === "save") await m.saveYoutubeMusicVideoFile(TRACK_ID, NEW_FILE_ID, VERIFIED_CACHE, observer);
      if (operation === "invalidate") await m.invalidateYoutubeMusicVideoFile(TRACK_ID, observer);
      assertEnvelope(diagnostic.events, { summary: false });
      return oneEvent(diagnostic.events, "spotify_music_video_cache");
    }

    const readFailure = await captureOperation({ redisGetError: true, dbReadError: true }, "lookup");
    assert.equal(readFailure.status, "failure");
    assert.equal(readFailure.failureReason, "redis_read_failed");
    assert.equal(readFailure.cacheHit, null);
    assert.equal(readFailure.readStatus, "failed");
    assert.ok(readFailure.layers.some((layer) => layer.layer === "database" && layer.failureReason === "database_read_failed"));

    const partialWrite = await captureOperation({ redisSetError: true }, "save");
    assert.equal(partialWrite.status, "partial_failure");
    assert.equal(partialWrite.failureReason, "redis_write_failed");
    const failedWrite = await captureOperation({ redisSetError: true, dbWriteError: true }, "save");
    assert.equal(failedWrite.status, "failure");
    assert.equal(failedWrite.layers.find((layer) => layer.layer === "database").failureReason, "database_write_failed");

    const invalidCache = createCache();
    await m.saveYoutubeMusicVideoFile(TRACK_ID, NEW_FILE_ID, {
      ...VERIFIED_CACHE,
      youtubeDurationSec: 120,
      actualDurationSec: 120,
    });
    assert.equal(invalidCache.calls.redisSet, 0, "short/unverified media must not enter Redis");
    assert.equal(invalidCache.calls.dbWrite, 0, "short/unverified media must not enter the database");

    const partialInvalidate = await captureOperation({ redisDelError: true }, "invalidate");
    assert.equal(partialInvalidate.status, "partial_failure");
    assert.equal(partialInvalidate.failureReason, "redis_invalidate_failed");
    const failedInvalidate = await captureOperation({ redisDelError: true, dbDeleteError: true }, "invalidate");
    assert.equal(failedInvalidate.status, "failure");
    assert.equal(failedInvalidate.layers.find((layer) => layer.layer === "database").failureReason, "database_invalidate_failed");
  });

  await test("کش: Redis/DB معلق timeout می‌شوند، لاگ می‌دهند و Promise باز نمی‌ماند", async () => {
    const envNames = ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN"];
    const savedEnv = new Map(envNames.map((name) => [name, process.env[name]]));
    const cache = createCache({ hangDbRead: true });
    let requestSignal;
    try {
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      process.env.KV_REST_API_URL = "https://upstash.example.test";
      process.env.KV_REST_API_TOKEN = "test-token";
      m.setRedisForTests(undefined);
      globalThis.fetch = (_input, init) => {
        requestSignal = init?.signal;
        return new Promise((_resolve, reject) => {
          if (requestSignal?.aborted) reject(requestSignal.reason);
          else requestSignal?.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
        });
      };

      const diagnostic = collectDiagnostics();
      const logger = m.createSpotifyMusicVideoDiagnostics({ trackId: TRACK_ID, sink: diagnostic.sink });
      const startedAt = Date.now();
      const value = await m.lookupYoutubeMusicVideoFile(TRACK_ID, (trace) => logger.recordCache(startedAt, trace));
      const elapsed = Date.now() - startedAt;
      assert.equal(value, null);
      assert.ok(requestSignal instanceof AbortSignal);
      assert.equal(requestSignal.aborted, true);
      assert.equal(cache.calls.dbRead, 1);
      assert.ok(elapsed < m.REDIS_REQUEST_TIMEOUT_MS + 3_500 + 1_500, `cache deadlines were too slow: ${elapsed}ms`);
      const event = oneEvent(diagnostic.events, "spotify_music_video_cache");
      assert.equal(event.status, "failure");
      assert.equal(event.readStatus, "failed");
      for (const layerName of ["redis", "database"]) {
        const layer = event.layers.find((candidate) => candidate.layer === layerName);
        assert.equal(layer.status, "failure");
        assert.equal(layer.errorName, "TimeoutError");
        assert.equal(layer.errorCode, "ETIMEDOUT");
      }
    } finally {
      for (const [name, value] of savedEnv) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  await test("یکپارچه: توقف Redis بعد از metadata نباید موزیک‌ویدیو را بی‌پاسخ بگذارد", async () => {
    const result = await runFlow({ cacheOptions: { hangRedisGet: true } });
    const cacheEvent = byEvent(result.events, "spotify_music_video_cache")[0];
    assert.equal(cacheEvent.status, "miss");
    assert.equal(cacheEvent.degraded, true);
    assert.equal(cacheEvent.layers.find((layer) => layer.layer === "redis").errorName, "TimeoutError");
    assert.equal(result.cache.calls.dbRead, 1);
    assert.equal(result.network.search.length, 1);
    assert.equal(result.summary.status, "success");
    assert.equal(result.summary.outcome, "delivered");
    assert.equal(result.summary.cacheStatus, "read_degraded_saved");
    assert.equal(result.summary.telegramUpload.status, "success");
  });

  await test("یکپارچه: خرابی خواندن/نوشتن کش نباید تحویل موزیک‌ویدیو را fail کند", async () => {
    const readFailure = await runFlow({ cacheOptions: { redisGetError: true, dbReadError: true } });
    const readEvent = byEvent(readFailure.events, "spotify_music_video_cache")[0];
    assert.equal(readEvent.status, "failure");
    assert.equal(readFailure.summary.status, "success");
    assert.equal(readFailure.summary.cacheStatus, "read_failed");
    assert.equal(readFailure.summary.cache.save, "success");

    const writeFailure = await runFlow({ cacheOptions: { redisSetError: true, dbWriteError: true } });
    const saveEvent = byEvent(writeFailure.events, "spotify_music_video_cache").at(-1);
    assert.equal(saveEvent.operation, "save");
    assert.equal(saveEvent.status, "failure");
    assert.equal(writeFailure.summary.status, "success");
    assert.equal(writeFailure.summary.telegramUpload.status, "success");
    assert.equal(writeFailure.summary.cacheStatus, "miss_save_failed");
  });

  await test("یکپارچه: Telegram file_id منقضی/نامعتبر invalidate و سپس بازیافت می‌شود", async () => {
    const cache = createCache();
    cache.seedRedis(verifiedCacheEntry());
    const result = await runFlow({
      cache,
      telegram: {
        onVideo: (file) => {
          if (typeof file === "string") throw grammyError(400, "Bad Request: wrong file identifier specified");
        },
      },
    });
    assert.equal(result.summary.status, "success");
    assert.equal(result.summary.outcome, "delivered");
    assert.deepEqual(result.summary.telegramUpload, { status: "success", attempts: 2, cachedFileIdRejected: true });
    assert.equal(result.summary.cacheStatus, "stale_invalidated_saved");
    assert.equal(result.summary.cache.invalidation, "success");
    assert.equal(cache.calls.redisDel, 1);
    assert.equal(cache.calls.dbDelete, 1);
    assert.equal(cache.calls.dbWrite, 1);
    assert.equal(result.network.search.length > 0, true);
    assert.equal(result.telegram.calls.videos.length, 2);
    assert.equal(typeof result.telegram.calls.videos[0].file, "string");
    assert.ok(result.telegram.calls.videos[1].file instanceof m.InputFile);
    const cacheEvents = byEvent(result.events, "spotify_music_video_cache");
    assert.deepEqual(cacheEvents.map((event) => [event.operation, event.status]), [
      ["lookup", "hit"],
      ["file_id_validation", "invalid"],
      ["invalidate", "success"],
      ["save", "success"],
    ]);
    const uploads = byEvent(result.events, "spotify_music_video_telegram_upload");
    assert.deepEqual(uploads.map((event) => [event.source, event.status]), [["cache", "failure"], ["buffer", "success"]]);
    assert.equal(uploads[0].failureReason, "telegram_bad_request");
  });

  await test("یکپارچه: خطای غیر stale روی Cache hit نباید invalidate کند", async () => {
    const cache = createCache();
    cache.seedRedis(verifiedCacheEntry());
    const result = await runFlow({
      cache,
      telegram: { onVideo: () => { throw grammyError(403, "Forbidden: bot was blocked by the user"); } },
    });
    assert.equal(result.summary.status, "failure");
    assert.equal(result.summary.finalStage, "telegram_upload");
    assert.equal(result.summary.finalFailureReason, "telegram_forbidden");
    assert.equal(cache.calls.redisDel, 0);
    assert.equal(cache.calls.dbDelete, 0);
    assert.equal(result.network.search.length, 0);
    assert.equal(byEvent(result.events, "spotify_music_video_cache").some((event) => event.operation === "invalidate"), false);
  });

  await test("امنیت: حذف token، API key، URL امضاشده، file_id و track ID خام از همهٔ رویدادها", async () => {
    const previousToken = process.env.MUSIC_VIDEO_DIAG_TEST_TOKEN;
    const previousApiKey = process.env.COBALT_API_KEY;
    process.env.MUSIC_VIDEO_DIAG_TEST_TOKEN = SECRET_TOKEN;
    process.env.COBALT_API_KEY = SECRET_API_KEY;
    try {
      createCache();
      installNetwork();
      let cobaltCalled = false;
      m.setCobaltFetchForTests(async () => {
        cobaltCalled = true;
        return jsonRes({ status: "tunnel", url: URLS.cobalt });
      });
      const telegram = createTelegram({
        onVideo: () => { throw grammyError(400, `invalid URL ${URLS.progressive} Bearer ${SECRET_TOKEN}`); },
      });
      const diagnostic = collectDiagnostics();
      await m.runSpotifyMusicVideo(telegram.ctx, TRACK_ID, 101, { diagnosticSink: diagnostic.sink });
      assert.equal(cobaltCalled, false, "Music Video must not call Cobalt even when its env key exists");
      assertEnvelope(diagnostic.events);
      const unsafeQuery = `M83 ${SECRET_TOKEN} ${TRACK_ID} https://signed.example/v.mp4?sig=${SECRET_SIGNATURE} api_key=${SECRET_API_KEY} Bearer ${SECRET_TOKEN}`;
      const sanitized = m.sanitizeMusicVideoSearchQuery(unsafeQuery, [TRACK_ID]);
      assertNoSensitiveValues([sanitized]);
      assert.ok(!sanitized.includes("signed.example"));
      const hostile = m.extractSafeError({
        name: "Error",
        message: `${SECRET_TOKEN} ${URLS.progressive}`,
        stack: URLS.savetube,
        code: SECRET_API_KEY,
      });
      assert.equal(hostile.errorCode, null, "API-key-shaped error.code must be dropped");
      assertNoSensitiveValues([JSON.stringify(hostile)]);
    } finally {
      if (previousToken === undefined) delete process.env.MUSIC_VIDEO_DIAG_TEST_TOKEN;
      else process.env.MUSIC_VIDEO_DIAG_TEST_TOKEN = previousToken;
      if (previousApiKey === undefined) delete process.env.COBALT_API_KEY;
      else process.env.COBALT_API_KEY = previousApiKey;
    }
  });

  await test("Spotify music-video fallback: primary credit, bounded queries, dedup, and strict validation", async () => {
    m.setProviderFetchForTests(async (url) => {
      if (url.includes("/oembed")) return new Response(JSON.stringify({ title: "Levitating" }), { status: 200 });
      if (url.includes("/embed/track/")) {
        const nextData = { props: { pageProps: { state: { data: { entity: {
          name: "Levitating (feat. DaBaby)", duration: 203000,
          artists: [{ name: "Dua Lipa" }, { name: "DaBaby" }],
        } } } } } };
        return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>`, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    const spotifyIdentity = await m.resolveSpotifyLinkMeta({
      kind: "spotify", url: `https://open.spotify.com/track/${TRACK_ID}`,
      originalUrl: `https://open.spotify.com/track/${TRACK_ID}`, trackId: TRACK_ID,
    });
    assert.equal(spotifyIdentity?.primaryArtist, "Dua Lipa");
    assert.deepEqual(spotifyIdentity?.featuredArtists, ["DaBaby"]);
    assert.equal(spotifyIdentity?.artist, "Dua Lipa, DaBaby");
    const expected = m.resolvePrimaryMusicVideoArtist({
      artist: spotifyIdentity.artist,
      primaryArtist: spotifyIdentity.primaryArtist,
      title: spotifyIdentity.title,
      featuredArtists: spotifyIdentity.featuredArtists,
    });
    assert.deepEqual(expected, { primaryArtist: "Dua Lipa", featuredArtists: ["DaBaby"], title: "Levitating" });
    m.setProviderFetchForTests(null);

    const calls = [];
    let trace;
    const good = {
      id: "validvideo01",
      title: "Dua Lipa - Levitating (feat. DaBaby) [Official Music Video]",
      url: "https://www.youtube.com/watch?v=validvideo01",
      duration: 203_000,
      live: false,
      shorts: false,
      views: 900_000,
      channel: { name: "Dua Lipa", verified: true },
      music: [{ title: "Levitating", artist: "Dua Lipa, DaBaby" }],
    };
    const wrongArtist = {
      ...good,
      id: "wrongartist1",
      title: "Other Artist - Levitating (Official Music Video)",
      channel: { name: "Other Artist", verified: true },
      music: [{ title: "Levitating", artist: "Other Artist" }],
    };
    m.setYoutubeSearchForTests(async (query) => {
      calls.push(query);
      if (calls.length === 1) return [wrongArtist];
      return [good, good];
    });
    const selected = await m.searchYoutubeTrack("Dua Lipa Levitating official music video", {
      expectedTitle: expected.title,
      expectedArtist: expected.primaryArtist,
      featuredArtists: expected.featuredArtists,
      expectedDurationSec: 203,
      preferMusicVideo: true,
      musicVideoObserver: (value) => { trace = value; },
    });
    assert.equal(selected?.youtubeId, "validvideo01");
    assert.equal(calls.length, 2, "valid fallback batch should stop further queries");
    assert.equal(trace.uniqueCandidateCount, 2);
    assert.equal(trace.duplicateResultCount, 1);
    assert.equal(trace.candidates.find((candidate) => candidate.youtubeId === "wrongartist1")?.rejectionReason, "identity_mismatch");

    const fallbackCalls = [];
    m.setYoutubeSearchForTests(async (query) => {
      fallbackCalls.push(query);
      if (fallbackCalls.length === 1) return [wrongArtist];
      if (fallbackCalls.length === 2) return [good];
      throw new Error("must stop at first valid fallback");
    });
    const fallback = await m.searchYoutubeTrack("Dua Lipa Levitating official music video", {
      expectedTitle: "Levitating",
      expectedArtist: "Dua Lipa",
      featuredArtists: ["DaBaby"],
      expectedDurationSec: 203,
      preferMusicVideo: true,
    });
    assert.equal(fallback?.youtubeId, "validvideo01");
    assert.equal(fallbackCalls.length, 2);

    m.setYoutubeSearchForTests(async () => [{
      ...good,
      id: "channelonly01",
      title: "Levitating (Official Music Video)",
      channel: { name: "Dua Lipa", verified: false },
      music: [],
    }]);
    const channelOnly = await m.searchYoutubeTrack("Dua Lipa Levitating official music video", {
      expectedTitle: "Levitating", expectedArtist: "Dua Lipa", expectedDurationSec: 203, preferMusicVideo: true,
    });
    assert.equal(channelOnly?.youtubeId, "channelonly01", "artist-matched channel can verify identity when title has no artist credit");

    const invalid = [
      { ...good, id: "livevideo001", title: "Dua Lipa - Levitating (Live at Wembley)", live: true },
      { ...good, id: "remixvideo01", title: "Dua Lipa - Levitating Remix (Official Video)" },
      { ...good, id: "audiovideo01", title: "Dua Lipa - Levitating (Official Audio)", channel: { name: "Dua Lipa - Topic" } },
      { ...good, id: "wrongtitle01", title: "Dua Lipa - Another Song (Official Music Video)", music: [{ title: "Another Song", artist: "Dua Lipa" }] },
      { ...good, id: "noduration01", duration: 0 },
    ];
    m.setYoutubeSearchForTests(async () => invalid);
    const invalidTrace = {};
    const none = await m.searchYoutubeTrack("Dua Lipa Levitating official music video", {
      expectedTitle: "Levitating",
      expectedArtist: "Dua Lipa",
      featuredArtists: ["DaBaby"],
      expectedDurationSec: 203,
      preferMusicVideo: true,
      musicVideoObserver: (value) => Object.assign(invalidTrace, value),
    });
    assert.equal(none, null, "all invalid variants must fail closed");
    assert.equal(invalidTrace.searchAttempts, 3, "invalid batches should exhaust only the bounded query set");
    assert.equal(invalidTrace.uniqueCandidateCount, invalid.length);
    assert.equal(invalidTrace.candidates.find((candidate) => candidate.youtubeId === "noduration01")?.rejectionReason, "missing_duration");

    m.setYoutubeSearchForTests(async () => []);
    const empty = await m.searchYoutubeTrack("Dua Lipa Levitating official music video", {
      expectedTitle: "Levitating", expectedArtist: "Dua Lipa", expectedDurationSec: 203, preferMusicVideo: true,
    });
    assert.equal(empty, null);

    let timeoutTrace;
    m.setYoutubeSearchForTests(async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); });
    const timedOut = await m.searchYoutubeTrack("Dua Lipa Levitating official music video", {
      expectedTitle: "Levitating", expectedArtist: "Dua Lipa", expectedDurationSec: 203, preferMusicVideo: true,
      musicVideoObserver: (value) => { timeoutTrace = value; },
    });
    assert.equal(timedOut, null);
    assert.equal(timeoutTrace.failureReason, "timeout");
    assert.equal(timeoutTrace.searchAttempts, 3);
  });

  await test("Fail-open: خرابی sink و Provider/Search observer رفتار اصلی را تغییر نمی‌دهد", async () => {
    const delivered = await runFlow({ throwingSink: true });
    assert.equal(delivered.summary.status, "success");
    assert.equal(delivered.telegram.calls.videos.length, 1);
    const deliveredWithAsyncSink = await runFlow({ asyncRejectingSink: true });
    assert.equal(deliveredWithAsyncSink.summary.status, "success");
    assert.equal(deliveredWithAsyncSink.telegram.calls.videos.length, 1);

    createCache();
    installNetwork();
    const progressive = await m.fetchYoutubeProgressiveVideoUrl(YT_ID, async () => { throw new Error("async observer down"); });
    assert.equal(progressive, URLS.progressive);
    const directResolution = await m.resolveDirectYoutubeVideo(YT_ID, async () => { throw new Error("async observer down"); });
    assert.equal(directResolution.plans.length, 1);
    const directDownload = await m.downloadDirectYoutubePlan(directResolution.plans[0]);
    assert.deepEqual(directDownload.buffer, MP4);
    const searched = await m.searchYoutubeTrack("M83 Midnight City official music video", {
      expectedTitle: "Midnight City",
      expectedArtist: "M83",
      expectedDurationSec: 240,
      preferMusicVideo: true,
      musicVideoObserver: async () => { throw new Error("async observer down"); },
    });
    assert.equal(searched.youtubeId, YT_ID);

    let summaryAttempts = 0;
    let eventAttempts = 0;
    const logger = m.createSpotifyMusicVideoDiagnostics({
      trackId: TRACK_ID,
      sink: (line) => {
        eventAttempts++;
        if (JSON.parse(line).event === "spotify_music_video_summary") summaryAttempts++;
        throw new Error("broken log destination");
      },
    });
    logger.enterStage("spotify_metadata");
    logger.recordSpotifyMetadata({ startedAt: Date.now(), track: { title: "Midnight City", artist: "M83" } });
    logger.succeed("delivered");
    logger.succeed("delivered");
    logger.fail("video_download", "duplicate_summary_must_not_emit");
    assert.equal(summaryAttempts, 1);
    assert.equal(eventAttempts, 2);
  });

  await test("Correlation ID در همهٔ مراحل یکسان و بین درخواست‌ها یکتا است", async () => {
    const first = await runFlow();
    const second = await runFlow({ network: { search: [] } });
    assert.match(first.correlationId, UUID_RE);
    assert.match(second.correlationId, UUID_RE);
    assert.notEqual(first.correlationId, second.correlationId);
    assert.ok(first.events.length >= 9);
    assert.ok(first.events.every((event) => event.correlationId === first.correlationId));
    assert.ok(second.events.every((event) => event.correlationId === second.correlationId));
    assert.ok(first.summary.totalElapsedMs >= Math.max(...first.events.filter((e) => e.stage !== "summary").map((e) => e.elapsedMs)));
  });
} finally {
  await m?.closeYoutubeSessionsForTests?.();
  m?.setOceanSaverPollDelayForTests?.(1500);
  m?.setProviderFetchForTests?.(null);
  m?.setCobaltFetchForTests?.(null);
  m?.setYoutubeSearchForTests?.(null);
  m?.setYoutubeDirectVideoForTests?.(null);
  m?.setMusicVideoMediaProbeForTests?.(null);
  m?.setRedisForTests?.(null);
  m?.setDbForTests?.(null);
  globalThis.fetch = originalFetch;
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nنتیجه: ${passed} تست موفق، ${failures} تست ناموفق.`);
if (failures > 0) process.exitCode = 1;
else console.log("همهٔ تست‌های Diagnostic Logging موزیک‌ویدیوی اسپاتیفای سبز شدند. ✅");
