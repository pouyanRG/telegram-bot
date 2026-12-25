/**
 * Real-network smoke test for the self-contained Spotify Music Video delivery.
 * Runs on CI (or a machine with YouTube access); never prints media URLs or raw
 * upstream error messages. No Telegram/Spotify credentials are required.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { build } from "esbuild";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const videoId = process.env.YOUTUBE_SMOKE_VIDEO_ID?.trim() || "dQw4w9WgXcQ";
const artifactDirectory = process.env.YOUTUBE_SMOKE_ARTIFACT_DIR?.trim() || "";
const requestedClient = process.env.YOUTUBE_SMOKE_CLIENT?.trim() || "default";
const sessionMode = process.env.YOUTUBE_SMOKE_SESSION === "1";
let sessionReport = {};
const directory = mkdtempSync(join(tmpdir(), "youtube-direct-smoke-"));
const bundlePath = join(root, `.arena-youtube-smoke-${process.pid}.mjs`);
let DirectError = class NeverDirectError extends Error {};
let phase = "setup";
let failureDetails = null;
let failureSummary = null;
let closeSessions = null;

function report(result) {
  const json = JSON.stringify(result);
  console.log(json);
  if (process.env.GITHUB_ACTIONS === "true") {
    const annotation = json.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log(`::notice title=YouTube direct smoke::${annotation}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### YouTube direct smoke\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
  }
}

function verifyWebhookTrace() {
  const tracePath = join(root, ".next/server/app/api/webhook/route.js.nft.json");
  if (!existsSync(tracePath)) return null;
  const files = JSON.parse(readFileSync(tracePath, "utf8")).files;
  for (const required of [
    "@distube/ytdl-core/dist/solver/worker.js",
    "@distube/ytdl-core/dist/po-token/worker.js",
    "bgutils-js",
    "jsdom/lib/api.js",
    "googlevideo",
    "meriyah",
    "undici/lib/dispatcher/proxy-agent.js",
  ]) {
    assert.ok(files.some((file) => file.includes(required)), `webhook trace is missing ${required}`);
  }
  if (process.platform === "linux" && process.arch === "x64") {
    assert.ok(files.some((file) => file.includes("@ffmpeg-installer/linux-x64/ffmpeg")), "webhook trace is missing fallback FFmpeg");
    assert.ok(files.some((file) => file.includes("ffprobe-static/bin/linux/x64/ffprobe")), "webhook trace is missing the packaged FFprobe required for packet verification");
    assert.ok(files.some((file) => file.endsWith("ffprobe-static/package.json")), "webhook trace is missing FFprobe static package metadata");
  }
  const staticBinary = require("ffmpeg-static");
  if (staticBinary && existsSync(staticBinary)) {
    assert.ok(files.some((file) => file.includes("ffmpeg-static/ffmpeg")), "webhook trace is missing ffmpeg-static");
  }
  return files.length;
}

try {
  assert.match(videoId, /^[A-Za-z0-9_-]{11}$/, "YOUTUBE_SMOKE_VIDEO_ID must be a video ID, not a URL");
  if (sessionMode) {
    assert.equal(requestedClient, "default", "YOUTUBE_SMOKE_SESSION uses the production resolver, not a client override");
    assert.ok(
      Boolean(process.env.YOUTUBE_COOKIE?.trim() || process.env.YOUTUBE_PROXY_URL?.trim()),
      "YOUTUBE_SMOKE_SESSION=1 needs YOUTUBE_COOKIE and/or YOUTUBE_PROXY_URL in the environment"
    );
    sessionReport = {
      sessionMode: true,
      cookieConfigured: Boolean(process.env.YOUTUBE_COOKIE?.trim()),
      proxyConfigured: Boolean(process.env.YOUTUBE_PROXY_URL?.trim()),
    };
  }
  const tracedFiles = verifyWebhookTrace();
  const entryPath = join(directory, "entry.ts");
  await writeFile(entryPath, [
    `export { DirectYoutubeVideoError, downloadDirectYoutubePlan, planDirectYoutubeFormats, resolveDirectYoutubeVideo, setYoutubeDirectVideoForTests } from ${JSON.stringify(join(root, "lib/music/youtubeDirectVideo"))};`,
    `export { isMp4VideoBuffer } from ${JSON.stringify(join(root, "lib/music/spotifyMusicVideo"))};`,
    `export { verifyMusicVideoBuffer } from ${JSON.stringify(join(root, "lib/music/musicVideoMedia"))};`,
    `export { sanitizeDiagnosticAttempt } from ${JSON.stringify(join(root, "lib/music/spotifyMusicVideoDiagnostics"))};`,
    `export { closeYoutubeSessionsForTests } from ${JSON.stringify(join(root, "lib/music/youtubeSession"))};`,
  ].join("\n"));
  const bundled = await build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
    absWorkingDir: root,
    packages: "external",
  });
  await writeFile(bundlePath, bundled.outputFiles[0].text);
  const direct = await import(bundlePath);
  DirectError = direct.DirectYoutubeVideoError;
  closeSessions = direct.closeYoutubeSessionsForTests;
  if (requestedClient !== "default") {
    const { Client, Ytdl } = await import("@distube/ytdl-core");
    const clients = {
      visionos: Client.VisionOS,
      web_embedded: Client.WebEmbedded,
      tv: Client.Tv,
      mweb: Client.Mweb,
      web_music: Client.WebMusic,
    };
    assert.ok(clients[requestedClient], "unsupported YOUTUBE_SMOKE_CLIENT");
    direct.setYoutubeDirectVideoForTests({
      client: new Ytdl({ clients: [clients[requestedClient]], timeoutMs: 8_000 }),
    });
  }

  phase = "resolve";
  const startedAt = Date.now();
  const resolution = await direct.resolveDirectYoutubeVideo(videoId);
  if (sessionMode) {
    const winning = resolution.trace.attempts.find((attempt) => attempt.status === "success");
    sessionReport = {
      ...sessionReport,
      sessionEscalated: Boolean(winning?.youtubeTransport || winning?.youtubeAuth),
      sessionTransport: winning?.youtubeTransport ?? "direct",
      sessionAuth: winning?.youtubeAuth ?? "anonymous",
      resolutionAttempts: resolution.trace.attempts.map(direct.sanitizeDiagnosticAttempt),
    };
  }
  if (resolution.plans.length === 0) {
    failureSummary = "no_direct_plan";
    failureDetails = { attempts: resolution.trace.attempts.map(direct.sanitizeDiagnosticAttempt) };
    throw new Error("no direct plan");
  }
  let plan = resolution.plans.find((candidate) => candidate.mode === "adaptive_mux") ?? resolution.plans[0];
  if (plan.mode !== "adaptive_mux") {
    // Prefer exercising real adaptive delivery + local FFmpeg when the same
    // player response offers H.264/AAC alongside a progressive rendition.
    const adaptiveOnly = direct.planDirectYoutubeFormats(plan.client, {
      ...plan.info,
      formats: plan.info.formats.filter((format) => format.hasAudio !== format.hasVideo),
    }).find((candidate) => candidate.mode === "adaptive_mux");
    if (adaptiveOnly) plan = adaptiveOnly;
  }

  phase = "download";
  const downloaded = await direct.downloadDirectYoutubePlan(plan);
  assert.ok(direct.isMp4VideoBuffer(downloaded.buffer), "download did not pass the MP4 gate");
  assert.ok(downloaded.buffer.length <= 50 * 1024 * 1024, "download exceeded Telegram cap");
  const outputPath = join(directory, "output.mp4");
  await writeFile(outputPath, downloaded.buffer);

  phase = "verify";
  const expectedDurationRaw = process.env.YOUTUBE_SMOKE_SPOTIFY_DURATION_SEC?.trim();
  const expectedDurationSec = expectedDurationRaw ? Number(expectedDurationRaw) : undefined;
  assert.ok(
    expectedDurationSec === undefined || (Number.isFinite(expectedDurationSec) && expectedDurationSec > 0),
    "YOUTUBE_SMOKE_SPOTIFY_DURATION_SEC must be a positive number"
  );
  // Exercise the exact production fail-closed gate, including full packet reads,
  // per-stream durations and the install-script-free packaged FFprobe path.
  const verification = await direct.verifyMusicVideoBuffer(downloaded.buffer, {
    youtubeDurationSec: resolution.durationSec,
    expectedDurationSec,
  });
  if (!verification.valid) {
    failureSummary = verification.failureReason ?? "media_verification_failed";
    failureDetails = {
      mediaVerified: false,
      packetStreamVerified: verification.packetStreamVerified,
      youtubeDurationSeconds: verification.youtubeDurationSec,
      actualDurationSeconds: verification.actualDurationSec,
      videoDurationSeconds: verification.videoDurationSec,
      audioDurationSeconds: verification.audioDurationSec,
      probeSource: verification.probeSource,
    };
    throw new Error("production media verification rejected the download");
  }
  let retainedArtifact = null;
  if (artifactDirectory) {
    mkdirSync(artifactDirectory, { recursive: true });
    const artifactPath = join(artifactDirectory, `${videoId}.mp4`);
    copyFileSync(outputPath, artifactPath);
    retainedArtifact = artifactPath;
  }

  phase = "probe";
  // Some npm mirrors do not preserve the optional ffprobe package's exec bit.
  const probePath = join(directory, "ffprobe");
  copyFileSync(require("@ffprobe-installer/ffprobe").path, probePath);
  chmodSync(probePath, 0o755);
  const probe = JSON.parse(execFileSync(probePath, [
    "-v", "error",
    "-show_entries", "stream=codec_type,codec_name,width,height:format=duration",
    "-of", "json", outputPath,
  ], { encoding: "utf8", timeout: 15_000 }));
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  const audio = probe.streams.find((stream) => stream.codec_type === "audio");
  assert.equal(video?.codec_name, "h264");
  assert.equal(audio?.codec_name, "aac");
  assert.ok((video?.height ?? 9999) <= 480);
  assert.ok(Number(probe.format.duration) > 0);
  if (plan.mode === "adaptive_mux") {
    const moov = downloaded.buffer.indexOf(Buffer.from("moov"));
    const mdat = downloaded.buffer.indexOf(Buffer.from("mdat"));
    assert.ok(moov > 0 && mdat > moov, "adaptive MP4 is not faststart");
  }

  report({
    ok: true,
    videoId,
    ...sessionReport,
    node: process.version,
    requestedClient,
    ffmpegVariant: process.env.YOUTUBE_SMOKE_FFMPEG ?? "auto",
    client: plan.info.client,
    mode: plan.mode,
    videoItag: plan.video.itag,
    audioItag: plan.audio?.itag ?? null,
    usesSabr: plan.usesSabr,
    bytes: downloaded.buffer.length,
    receivedBytes: downloaded.receivedBytes,
    durationSeconds: Number(probe.format.duration),
    youtubeDurationSeconds: verification.youtubeDurationSec,
    videoDurationSeconds: verification.videoDurationSec,
    audioDurationSeconds: verification.audioDurationSec,
    mediaVerified: verification.valid,
    packetStreamVerified: verification.packetStreamVerified,
    ...(retainedArtifact ? { retainedArtifact } : {}),
    packetProbeSource: verification.probeSource,
    videoCodec: video.codec_name,
    audioCodec: audio.codec_name,
    height: video.height,
    elapsedMs: Date.now() - startedAt,
    tracedFiles,
  });
} catch (error) {
  const safe = error instanceof DirectError ? error : null;
  report({
    ok: false,
    videoId,
    ...sessionReport,
    node: process.version,
    requestedClient,
    phase,
    failureReason: safe?.failureReason ?? failureSummary ?? "smoke_assertion_failed",
    errorType: safe?.errorType ?? (failureSummary === "no_direct_plan" ? "provider" : "validation"),
    errorCode: safe?.code ?? null,
    receivedBytes: safe?.receivedBytes ?? null,
    ...(failureDetails ?? {}),
  });
  process.exitCode = 1;
} finally {
  await closeSessions?.().catch(() => {});
  rmSync(directory, { recursive: true, force: true });
  rmSync(bundlePath, { force: true });
}
