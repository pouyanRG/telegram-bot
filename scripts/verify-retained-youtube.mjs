/**
 * Verify MP4 bytes downloaded from a GitHub Actions artifact. This intentionally
 * does not call the downloader or production media verifier: FFprobe inspects the
 * retained container, FFmpeg decodes both complete streams, and optional Shazam
 * checks independently decoded clips for acoustic identity.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const directory = resolve(process.env.YOUTUBE_VERIFY_DIR || ".retained-verification");
const videoId = process.env.YOUTUBE_VERIFY_VIDEO_ID?.trim() || "";
const expectedDurationSec = Number(process.env.YOUTUBE_VERIFY_EXPECTED_DURATION_SEC) || null;
const expectedArtist = process.env.YOUTUBE_VERIFY_EXPECTED_ARTIST?.trim() || "";
const expectedTitle = process.env.YOUTUBE_VERIFY_EXPECTED_TITLE?.trim() || "";
const identityEnabled = process.env.YOUTUBE_VERIFY_IDENTITY === "1";
if (videoId) assert.match(videoId, /^[A-Za-z0-9_-]{11}$/, "Invalid YouTube video ID");
let work = null;

function report(result) {
  const json = JSON.stringify(result);
  console.log(json);
  if (process.env.GITHUB_ACTIONS === "true") {
    const annotation = json.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log(`::notice title=Independent retained-media verification::${annotation}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Independent retained-media verification\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`
    );
  }
}

function normalized(value) {
  return String(value ?? "")
    .normalize("NFC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

try {
  const mp4s = readdirSync(directory).filter((name) => name.toLowerCase().endsWith(".mp4"));
  const selected = videoId ? `${videoId}.mp4` : mp4s.length === 1 ? mp4s[0] : null;
  assert.ok(
    selected && mp4s.includes(selected),
    videoId ? `Missing retained ${videoId}.mp4` : "Expected exactly one retained MP4"
  );
  const file = join(directory, selected);
  const bytes = statSync(file).size;
  assert.ok(bytes > 0, "Retained MP4 is empty");

  const ffmpegCandidates = [require("ffmpeg-static"), require("@ffmpeg-installer/ffmpeg").path];
  const ffmpeg = ffmpegCandidates.find((candidate) => candidate && existsSync(candidate));
  const ffprobe = require("@ffprobe-installer/ffprobe").path;
  assert.ok(ffmpeg && ffprobe && existsSync(ffprobe), "Packaged FFmpeg/FFprobe are required");
  // npm ci --ignore-scripts intentionally leaves package binaries non-executable.
  chmodSync(ffmpeg, 0o755);
  chmodSync(ffprobe, 0o755);

  const probe = JSON.parse(
    execFileSync(ffprobe, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    })
  );
  const video = probe.streams?.find((stream) => stream.codec_type === "video");
  const audio = probe.streams?.find((stream) => stream.codec_type === "audio");
  const durationSec = Number(probe.format?.duration);
  assert.equal(video?.codec_name, "h264", "Retained video is not H.264");
  assert.equal(audio?.codec_name, "aac", "Retained audio is not AAC");
  assert.ok(Number.isFinite(durationSec) && durationSec > 0, "Missing container duration");
  for (const stream of [video, audio]) {
    assert.ok(
      Number.isFinite(Number(stream.duration)) && Number(stream.duration) > 0,
      "Missing stream duration"
    );
    assert.ok(
      Math.abs(Number(stream.duration) - durationSec) <= 3,
      "A stream is truncated relative to the container"
    );
  }
  if (expectedDurationSec) {
    assert.ok(
      Math.abs(durationSec - expectedDurationSec) <= 3,
      `Duration ${durationSec}s does not match expected ${expectedDurationSec}s`
    );
  }

  // Read and decode the complete retained file, independently of the production
  // downloader/verifier. A metadata-only or packet-count check is not sufficient.
  const decoded = spawnSync(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-i",
      file,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }
  );
  assert.equal(
    decoded.status,
    0,
    `Full decode failed: ${decoded.error?.message || decoded.stderr?.slice(-500) || "unknown"}`
  );

  const acousticIdentity = [];
  if (identityEnabled) {
    assert.ok(expectedArtist && expectedTitle, "Expected artist and title are required for identity checks");
    work = mkdtempSync(join(directory, ".verification-"));
    const entryPath = join(work, "entry.ts");
    const bundlePath = join(work, "bundle.mjs");
    writeFileSync(
      entryPath,
      `export { identifyWithShazam } from ${JSON.stringify(join(root, "lib/music/shazam"))};\n`
    );
    const { build } = await import("esbuild");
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
    writeFileSync(bundlePath, bundled.outputFiles[0].text);
    const { identifyWithShazam } = await import(pathToFileURL(bundlePath).href);
    for (const at of [0.25, 0.45, 0.7]) {
      const wav = execFileSync(
        ffmpeg,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-ss",
          (durationSec * at).toFixed(2),
          "-i",
          file,
          "-t",
          "14",
          "-map",
          "0:a:0",
          "-ac",
          "1",
          "-ar",
          "44100",
          "-c:a",
          "pcm_s16le",
          "-f",
          "wav",
          "-",
        ],
        { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }
      );
      const hit = await identifyWithShazam(wav, {
        durationSec: 14,
        filenameHint: "clip.wav",
      }).catch(() => null);
      acousticIdentity.push(hit ? { artist: hit.artist ?? null, title: hit.title ?? null } : null);
    }
    assert.ok(
      acousticIdentity.every(Boolean),
      "Shazam did not identify every independently decoded clip"
    );
    assert.ok(
      acousticIdentity.every((hit) => normalized(hit.artist) === normalized(expectedArtist)),
      "Unexpected acoustic artist"
    );
    assert.ok(
      acousticIdentity.every((hit) => normalized(hit.title) === normalized(expectedTitle)),
      "Unexpected acoustic title"
    );
  }

  report({
    ok: true,
    independent: true,
    source: "downloaded_github_artifact",
    file: selected,
    bytes,
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
    durationSec,
    video: {
      codec: video.codec_name,
      width: video.width ?? null,
      height: video.height ?? null,
      durationSec: Number(video.duration),
    },
    audio: { codec: audio.codec_name, durationSec: Number(audio.duration) },
    fullDecode: { ok: true, streams: ["video", "audio"] },
    ...(identityEnabled ? { acousticIdentity } : {}),
  });
} catch (error) {
  report({
    ok: false,
    independent: true,
    errorType: error?.name || "Error",
    failureReason: error?.message || "verification_failed",
  });
  process.exitCode = 1;
} finally {
  if (work) rmSync(work, { recursive: true, force: true });
}
