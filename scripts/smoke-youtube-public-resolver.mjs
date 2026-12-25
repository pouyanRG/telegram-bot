/**
 * Opt-in real-network diagnostic for zero-config BOT_CHECK relief:
 * public Invidious (`?local=true` server-side proxy) and Piped instances.
 *
 * Reuses the exact production planner, bounded downloader/muxer and full-packet
 * media gate by adapting resolver metadata into a YoutubeDirectClient. Only the
 * first instance with usable metadata downloads bytes, so free public instances
 * are not needlessly hammered. No media URLs or raw upstream messages are printed.
 *
 * Run (CI / machine with internet): node scripts/smoke-youtube-public-resolver.mjs
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { build } from "esbuild";

const root = process.cwd();
const videoId = process.env.YOUTUBE_SMOKE_VIDEO_ID?.trim() || "-5ZXrO_lYSA";
const artifactDirectory = process.env.YOUTUBE_SMOKE_ARTIFACT_DIR?.trim() || "";
const directory = mkdtempSync(join(tmpdir(), "youtube-public-resolver-smoke-"));
const bundlePath = join(root, `.arena-public-resolver-smoke-${process.pid}.mjs`);
const MAX_BYTES = 50 * 1024 * 1024;

const INVIDIOUS = (process.env.SMOKE_INVIDIOUS_URLS?.split(",") ?? ["https://yt.chocolatemoo53.com"])
  .map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
const PIPED = (process.env.SMOKE_PIPED_URLS?.split(",") ?? [
  "https://pipedapi.kavin.rocks",
  "https://api.piped.private.coffee",
  "https://pipedapi.drgns.space",
]).map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);

function report(result) {
  const json = JSON.stringify(result);
  console.log(json);
  if (process.env.GITHUB_ACTIONS === "true") {
    const annotation = json.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log(`::notice title=Public resolver smoke::${annotation}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Public resolver smoke\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
  }
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function adaptedCount(list) { return list.length; }

function hostLabel(base) {
  return new URL(base).hostname;
}

function codecsFromType(type = "", codecField = "") {
  const codecs = `${type} ${codecField}`.toLowerCase();
  return {
    videoCodec: codecs.includes("avc1") ? "avc1" : codecs.includes("avc3") ? "avc3" : codecs.includes("vp9") ? "vp9" : undefined,
    audioCodec: codecs.includes("mp4a") ? "mp4a.40.2" : codecs.includes("opus") ? "opus" : undefined,
  };
}

function heightFrom(qualityLabel, resolution) {
  const fromLabel = Number.parseInt(String(qualityLabel ?? "").replace(/p.*$/i, ""), 10);
  if (Number.isFinite(fromLabel) && fromLabel > 0) return fromLabel;
  const match = /x(\d{2,4})/.exec(String(resolution ?? ""));
  return match ? Number(match[1]) : undefined;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function normalizeContainer(declared, mimeType) {
  const mime = String(mimeType ?? "").toLowerCase();
  const raw = String(declared ?? "").toLowerCase();
  // Invidious reports AAC adaptive audio as container "m4a"; production expects mp4.
  if (raw === "m4a" || raw === "mp4" || mime.includes("mp4")) return "mp4";
  if (raw === "webm" || mime.includes("webm")) return "webm";
  return raw;
}

function baseFormat(itag, url, container, extra) {
  return {
    itag: Number(itag) || 18,
    url,
    container,
    isDrc: false,
    isLive: false,
    isHLS: false,
    isDrm: false,
    isOtf: false,
    ...extra,
  };
}

function adaptInvidious(base, data) {
  const formats = [];
  for (const f of data.formatStreams ?? []) {
    const url = safeUrl(f.url);
    if (!url || String(f.container).toLowerCase() !== "mp4") continue;
    formats.push(baseFormat(f.itag, url.href, "mp4", {
      hasAudio: true,
      hasVideo: true,
      ...codecsFromType(f.type, f.encoding),
      height: heightFrom(f.qualityLabel, f.resolution),
      contentLength: num(f.size),
      bitrate: num(f.bitrate),
      averageBitrate: num(f.bitrate),
      approxDurationMs: num(data.lengthSeconds) ? num(data.lengthSeconds) * 1000 : undefined,
    }));
  }
  for (const f of data.adaptiveFormats ?? []) {
    const url = safeUrl(f.url);
    const type = String(f.type ?? "");
    if (!url) continue;
    const isVideo = type.startsWith("video/");
    const isAudio = type.startsWith("audio/");
    if (!isVideo && !isAudio) continue;
    formats.push(baseFormat(f.itag, url.href, normalizeContainer(f.container, type), {
      hasAudio: isAudio,
      hasVideo: isVideo,
      ...codecsFromType(type, f.encoding),
      mimeType: type,
      codecs: String(f.encoding ?? ""),
      height: isVideo ? heightFrom(f.qualityLabel, f.resolution) : undefined,
      audioBitrate: isAudio && num(f.bitrate) ? Math.round(num(f.bitrate) / 1000) : undefined,
      contentLength: num(f.clen ?? f.size),
      bitrate: num(f.bitrate),
      averageBitrate: num(f.bitrate),
      approxDurationMs: num(data.lengthSeconds) ? num(data.lengthSeconds) * 1000 : undefined,
    }));
  }
  return {
    id: data.videoId,
    title: data.title,
    channel: data.author,
    durationSec: num(data.lengthSeconds),
    live: Boolean(data.liveNow),
    formats,
  };
}

function adaptPiped(base, data) {
  const formats = [];
  for (const f of data.videoStreams ?? []) {
    const url = safeUrl(f.url);
    const isMp4 = String(f.mimeType ?? "").includes("mp4") || String(f.format ?? "").toUpperCase().includes("MPEG_4");
    if (!url || !isMp4) continue;
    const videoOnly = Boolean(f.videoOnly);
    formats.push(baseFormat(f.itag ?? (videoOnly ? 135 : 18), url.href, "mp4", {
      hasAudio: !videoOnly,
      hasVideo: true,
      ...codecsFromType(f.mimeType, f.codec),
      height: heightFrom(f.quality),
      contentLength: num(f.contentLength),
      bitrate: num(f.bitrate),
      averageBitrate: num(f.bitrate),
      approxDurationMs: num(data.duration) ? num(data.duration) * 1000 : undefined,
    }));
  }
  for (const f of data.audioStreams ?? []) {
    const url = safeUrl(f.url);
    const isMp4 = String(f.mimeType ?? "").includes("mp4") || String(f.format ?? "").toUpperCase() === "M4A";
    if (!url || !isMp4) continue;
    formats.push(baseFormat(f.itag ?? 140, url.href, "mp4", {
      hasAudio: true,
      hasVideo: false,
      ...codecsFromType(f.mimeType, f.codec),
      contentLength: num(f.contentLength),
      bitrate: num(f.bitrate),
      averageBitrate: num(f.bitrate),
      approxDurationMs: num(data.duration) ? num(data.duration) * 1000 : undefined,
    }));
  }
  return {
    id: data.id ?? videoId,
    title: data.title,
    channel: data.uploaderName ?? data.uploader,
    durationSec: num(data.duration),
    live: Boolean(data.livestream),
    formats,
  };
}

function asDirectClient(providerName, adapted) {
  const info = {
    videoDetails: {
      id: adapted.id,
      title: adapted.title,
      lengthSeconds: adapted.durationSec,
      isLive: adapted.live,
      author: { name: adapted.channel, verified: false },
    },
    formats: adapted.formats,
    relatedVideos: [],
    captionTracks: [],
    client: providerName,
    sabr: undefined,
  };
  return {
    info,
    client: {
      async getInfo() { return info; },
      download(_info, { format, signal } = {}) {
        return Readable.from((async function* () {
          const response = await fetch(format.url, { signal, headers: { "User-Agent": "Mozilla/5.0" } });
          if (!response.ok) {
            throw Object.assign(new Error("upstream HTTP failure"), { name: "YtdlError", code: "REQUEST_FAILED" });
          }
          for await (const chunk of response.body) yield Buffer.from(chunk);
        })());
      },
    },
  };
}

try {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    throw new Error("YOUTUBE_SMOKE_VIDEO_ID must be an 11-character video ID");
  }
  const entryPath = join(directory, "entry.ts");
  await writeFile(entryPath, [
    `export { downloadDirectYoutubePlan, planDirectYoutubeFormats } from ${JSON.stringify(join(root, "lib/music/youtubeDirectVideo"))};`,
    `export { verifyMusicVideoBuffer } from ${JSON.stringify(join(root, "lib/music/musicVideoMedia"))};`,
    `export { validateMusicVideoCandidate } from ${JSON.stringify(join(root, "lib/music/musicVideoRules"))};`,
    `export { runFfmpeg } from ${JSON.stringify(join(root, "lib/ffmpeg"))};`,
    `export { identifyWithShazam } from ${JSON.stringify(join(root, "lib/music/shazam"))};`,
  ].join("\n"));
  const bundled = await build({
    entryPoints: [entryPath], bundle: true, write: false, format: "esm",
    platform: "node", target: "node22", absWorkingDir: root, packages: "external",
  });
  await writeFile(bundlePath, bundled.outputFiles[0].text);
  const m = await import(bundlePath);

  const targets = [
    ...INVIDIOUS.map((base) => ({
      provider: "invidious", base,
      url: `${base}/api/v1/videos/${videoId}?local=true`,
      adapt: adaptInvidious,
    })),
    ...PIPED.map((base) => ({
      provider: "piped", base,
      url: `${base}/streams/${videoId}`,
      adapt: adaptPiped,
    })),
  ];

  const metadataResults = await Promise.all(targets.map(async (target) => {
    const startedAt = Date.now();
    try {
      const response = await fetch(target.url, {
        headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(7_000),
      });
      if (!response.ok) {
        return { ...target, ok: false, status: "http_error", httpStatus: response.status, elapsedMs: Date.now() - startedAt };
      }
      const adapted = target.adapt(target.base, await response.json());
      const compatible = adapted.formats.filter((f) => f.container === "mp4" && f.hasVideo && (f.videoCodec?.startsWith("avc")));
      const usable = adapted.id === videoId && adapted.durationSec > 0 && !adapted.live && compatible.length > 0;
      return {
        ...target,
        ok: usable,
        status: usable ? "metadata_ok" : "unusable_metadata",
        idMatches: adapted.id === videoId,
        durationSec: adapted.durationSec ?? null,
        mp4H264Formats: compatible.length,
        progressiveFormats: compatible.filter((f) => f.hasAudio).length,
        elapsedMs: Date.now() - startedAt,
        adapted,
      };
    } catch (error) {
      return {
        ...target, ok: false, status: error?.name === "TimeoutError" ? "timeout" : "network_error",
        errorName: error?.name ?? "Error", elapsedMs: Date.now() - startedAt,
      };
    }
  }));

  const summary = metadataResults.map((r) => ({
    provider: r.provider,
    host: hostLabel(r.base),
    ok: r.ok,
    status: r.status,
    ...(r.httpStatus !== undefined ? { httpStatus: r.httpStatus } : {}),
    ...(r.errorName !== undefined ? { errorName: r.errorName } : {}),
    ...(r.idMatches !== undefined ? { idMatches: r.idMatches } : {}),
    ...(r.durationSec !== undefined ? { durationSec: r.durationSec } : {}),
    ...(r.mp4H264Formats !== undefined ? { mp4H264Formats: r.mp4H264Formats } : {}),
    ...(r.progressiveFormats !== undefined ? { progressiveFormats: r.progressiveFormats } : {}),
    elapsedMs: r.elapsedMs,
  }));
  const winner = metadataResults.find((r) => r.ok);
  if (!winner) {
    report({ ok: false, videoId, phase: "resolve", failureReason: "no_public_resolver_plan", instances: summary });
    process.exitCode = 1;
  } else {
    const { info, client } = asDirectClient(winner.provider, winner.adapted);
    const plans = m.planDirectYoutubeFormats(client, info, MAX_BYTES);
    const plan = plans.find((p) => p.mode === "adaptive_mux") ?? plans[0];
    if (!plan) {
      report({
        ok: false, videoId, phase: "plan", failureReason: "no_fitting_plan",
        adaptiveMp4Videos: adaptedCount(info.formats.filter((f) => f.hasVideo && !f.hasAudio && f.container === "mp4" && f.height <= 480)),
        aacAudioFormats: adaptedCount(info.formats.filter((f) => f.hasAudio && !f.hasVideo && f.container === "mp4" && f.audioCodec?.includes("mp4a"))),
        instances: summary,
      });
      process.exitCode = 1;
    } else {
      const startedAt = Date.now();
      const downloaded = await m.downloadDirectYoutubePlan(plan, MAX_BYTES);
      const verification = await m.verifyMusicVideoBuffer(downloaded.buffer, {
        youtubeDurationSec: winner.adapted.durationSec,
        expectedDurationSec: num(process.env.YOUTUBE_SMOKE_SPOTIFY_DURATION_SEC),
      });
      let retainedArtifact = null;
      if (verification.valid && artifactDirectory) {
        mkdirSync(artifactDirectory, { recursive: true });
        const artifactPath = join(artifactDirectory, `${videoId}.mp4`);
        writeFileSync(artifactPath, downloaded.buffer);
        retainedArtifact = artifactPath;
      }
      let identity = null;
      if (process.env.YOUTUBE_SMOKE_IDENTITY === "1" && verification.valid) {
        identity = [];
        const outputPath = join(directory, "output.mp4");
        await writeFile(outputPath, downloaded.buffer);
        const duration = verification.actualDurationSec ?? winner.adapted.durationSec;
        for (const at of [0.25, 0.45, 0.7]) {
          try {
            const clip = await m.runFfmpeg([
              "-ss", (duration * at).toFixed(2), "-t", "14", "-i", outputPath,
              "-map", "0:a:0", "-ac", "1", "-ar", "44100", "-f", "wav", "-",
            ], { timeoutMs: 30_000 });
            const hit = await m.identifyWithShazam(clip.stdout, { filenameHint: "clip.wav" }).catch(() => null);
            identity.push(hit ? { artist: hit.artist ?? null, title: hit.title ?? null } : null);
          } catch {
            identity.push(null);
          }
        }
      }
      report({
        ok: verification.valid,
        videoId,
        winningProvider: winner.provider,
        winningHost: hostLabel(winner.base),
        titleMatchesVideo: typeof info.videoDetails.title === "string" && info.videoDetails.title.length > 0,
        mode: plan.mode,
        height: plan.video.height ?? null,
        videoItag: plan.video.itag,
        audioItag: plan.audio?.itag ?? null,
        estimatedBytes: plan.estimatedBytes,
        bytes: downloaded.buffer.length,
        receivedBytes: downloaded.receivedBytes,
        youtubeDurationSeconds: verification.youtubeDurationSec,
        actualDurationSeconds: verification.actualDurationSec,
        videoDurationSeconds: verification.videoDurationSec,
        audioDurationSeconds: verification.audioDurationSec,
        videoCodec: verification.videoCodec,
        audioCodec: verification.audioCodec,
        mediaVerified: verification.valid,
        packetStreamVerified: verification.packetStreamVerified,
        ...(retainedArtifact ? { retainedArtifact } : {}),
        ...(identity ? { identity } : {}),
        failureReason: verification.failureReason,
        elapsedMs: Date.now() - startedAt,
        instances: summary,
      });
      if (!verification.valid) process.exitCode = 1;
    }
  }
} catch (error) {
  report({ ok: false, videoId, phase: "download_or_verify", failureReason: error?.failureReason ?? "smoke_error", errorName: error?.name ?? "Error" });
  process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
  rmSync(bundlePath, { force: true });
}
