/**
 * Opt-in real-network smoke for verified Spotify MV fallback providers.
 * Never prints provider media URLs, response bodies, or upstream error text.
 */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { build } from "esbuild";

const root = process.cwd();
const videoId = process.env.YOUTUBE_SMOKE_VIDEO_ID?.trim() || "pbMwTqkKSps";
const youtubeDurationSec = Number(process.env.YOUTUBE_SMOKE_YOUTUBE_DURATION_SEC);
const expectedDurationRaw = process.env.YOUTUBE_SMOKE_SPOTIFY_DURATION_SEC?.trim();
const expectedDurationSec = expectedDurationRaw ? Number(expectedDurationRaw) : undefined;
const expectedTitle = process.env.YOUTUBE_SMOKE_EXPECTED_TITLE?.trim();
const expectedArtist = process.env.YOUTUBE_SMOKE_EXPECTED_ARTIST?.trim();
const directory = mkdtempSync(join(tmpdir(), "youtube-fallback-smoke-"));
const bundlePath = join(root, `.arena-youtube-fallback-smoke-${process.pid}.mjs`);

function report(result) {
  const json = JSON.stringify(result);
  console.log(json);
  if (process.env.GITHUB_ACTIONS === "true") {
    const annotation = json.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    console.log(`::notice title=YouTube verified fallback smoke::${annotation}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### YouTube verified fallback smoke\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
  }
}

try {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error("invalid video ID");
  if (!Number.isFinite(youtubeDurationSec) || youtubeDurationSec <= 0) throw new Error("invalid YouTube duration");
  if (expectedDurationSec !== undefined && (!Number.isFinite(expectedDurationSec) || expectedDurationSec <= 0)) {
    throw new Error("invalid Spotify duration");
  }

  const entryPath = join(directory, "entry.ts");
  await writeFile(entryPath, [
    `export { fetchOceanSaverVideoUrl, fetchSaveTubeVideoUrl } from ${JSON.stringify(join(root, "lib/music/providers"))};`,
    `export { downloadMediaItem } from ${JSON.stringify(join(root, "lib/downloader/pipeline"))};`,
    `export { verifyMusicVideoBuffer } from ${JSON.stringify(join(root, "lib/music/musicVideoMedia"))};`,
    `export { validateMusicVideoCandidate } from ${JSON.stringify(join(root, "lib/music/musicVideoRules"))};`,
    `export { extractSafeError, sanitizeDiagnosticAttempt } from ${JSON.stringify(join(root, "lib/music/spotifyMusicVideoDiagnostics"))};`,
    `export { isSafeHttpUrl } from ${JSON.stringify(join(root, "lib/music/types"))};`,
  ].join("\n"));
  const bundled = await build({
    entryPoints: [entryPath], bundle: true, write: false, format: "esm",
    platform: "node", target: "node22", absWorkingDir: root, packages: "external",
  });
  await writeFile(bundlePath, bundled.outputFiles[0].text);
  const fallback = await import(bundlePath);
  const startedAt = Date.now();
  const canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;

  if (expectedTitle && expectedArtist) {
    const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(canonicalUrl)}&format=json`;
    const response = await fetch(oembedUrl, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error("oEmbed metadata unavailable");
    const metadata = await response.json();
    const embedId = /youtube\.com\/embed\/([A-Za-z0-9_-]{11})/i.exec(metadata?.html ?? "")?.[1];
    const rejection = embedId !== videoId
      ? "youtube_id_mismatch"
      : fallback.validateMusicVideoCandidate({
          id: videoId,
          title: metadata?.title,
          channelName: metadata?.author_name,
          durationSec: youtubeDurationSec,
        }, { title: expectedTitle, artist: expectedArtist, durationSec: expectedDurationSec, selectedDurationSec: youtubeDurationSec });
    if (rejection) {
      report({ ok: false, videoId, phase: "oembed", failureReason: rejection });
      process.exitCode = 1;
    } else {
      await runProviders();
    }
  } else {
    await runProviders();
  }

  async function runProviders() {
    const providers = [
      { name: "oceansaver", resolve: fallback.fetchOceanSaverVideoUrl },
      { name: "savetube", resolve: fallback.fetchSaveTubeVideoUrl },
    ];
    const resolutions = await Promise.all(providers.map(async (provider) => {
      let trace;
      try {
        const url = await provider.resolve(canonicalUrl, (value) => { trace = value; });
        return { provider: provider.name, url: fallback.isSafeHttpUrl(url) ? url : null, trace };
      } catch (error) {
        return { provider: provider.name, url: null, trace, error: fallback.extractSafeError(error) };
      }
    }));

    const attempts = [];
    for (const resolution of resolutions) {
      if (!resolution.url) {
        attempts.push({
          provider: resolution.provider,
          status: "resolve_failed",
          attempts: (resolution.trace?.attempts ?? []).map(fallback.sanitizeDiagnosticAttempt),
          ...(resolution.error ? { error: resolution.error } : {}),
        });
        continue;
      }
      let declaredBytes = null;
      let transportFailure = null;
      try {
        const media = await fallback.downloadMediaItem(
          { type: "video", url: resolution.url },
          AbortSignal.timeout(25_000),
          {
            onResponse: (event) => { declaredBytes = event.declaredBytes; },
            onFailure: (event) => { transportFailure = event; },
          }
        );
        if (declaredBytes !== null && declaredBytes > 0 && declaredBytes !== media.size) {
          attempts.push({ provider: resolution.provider, status: "incomplete_download", declaredBytes, receivedBytes: media.size });
          continue;
        }
        const verification = await fallback.verifyMusicVideoBuffer(media.buffer, {
          youtubeDurationSec,
          expectedDurationSec,
        });
        attempts.push({
          provider: resolution.provider,
          status: verification.valid ? "verified" : "media_rejected",
          failureReason: verification.failureReason,
          bytes: media.size,
          declaredBytes,
          youtubeDurationSeconds: verification.youtubeDurationSec,
          actualDurationSeconds: verification.actualDurationSec,
          videoDurationSeconds: verification.videoDurationSec,
          audioDurationSeconds: verification.audioDurationSec,
          packetStreamVerified: verification.packetStreamVerified,
          videoCodec: verification.videoCodec,
          audioCodec: verification.audioCodec,
          probeSource: verification.probeSource,
        });
        if (verification.valid) {
          report({ ok: true, videoId, winningProvider: resolution.provider, elapsedMs: Date.now() - startedAt, attempts });
          return;
        }
      } catch (error) {
        attempts.push({
          provider: resolution.provider,
          status: "download_failed",
          failureReason: transportFailure?.failureReason ?? fallback.extractSafeError(error).failureReason,
          declaredBytes,
        });
      }
    }
    report({ ok: false, videoId, phase: "fallback", failureReason: "all_fallbacks_rejected", elapsedMs: Date.now() - startedAt, attempts });
    process.exitCode = 1;
  }
} catch (error) {
  report({ ok: false, videoId, phase: "setup", failureReason: "smoke_setup_failed", errorName: error instanceof Error ? error.name : null });
  process.exitCode = 1;
} finally {
  rmSync(directory, { recursive: true, force: true });
  rmSync(bundlePath, { force: true });
}
