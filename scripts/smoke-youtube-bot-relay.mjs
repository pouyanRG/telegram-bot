/**
 * Opt-in REAL-network end-to-end check of the production BOT_CHECK relay path.
 *
 * No mocks are installed: the real Ytdl anonymous clients run first (expected to
 * hit BOT_CHECK on datacenter IPs), then the real Invidious discovery + gated
 * resolver, planner, bounded downloader, FFmpeg mux and full-packet verifier run
 * through downloadYoutubeMusicVideo — the exact production call.
 *
 * Selected YouTube identity comes from the real searchYoutubeTrack when YouTube
 * search is reachable; otherwise (CI egress blocks search HTML) it is
 * bootstrapped from an Invidious lookup and explicitly labeled as such.
 *
 * Run: YOUTUBE_SMOKE_VIDEO_ID=-5ZXrO_lYSA node scripts/smoke-youtube-bot-relay.mjs
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const videoId = process.env.YOUTUBE_SMOKE_VIDEO_ID?.trim() || "-5ZXrO_lYSA";
const artifactDirectory = process.env.YOUTUBE_SMOKE_ARTIFACT_DIR?.trim() || "";
const dir = mkdtempSync(join(root, ".youtube-bot-relay-smoke-"));

const KNOWN = {
  "-5ZXrO_lYSA": { title: "Tarantino", artist: "LISA", query: "LISA Tarantino Official Music Video", spotifyDurationSec: 171 },
  pbMwTqkKSps: { title: "when the party's over", artist: "Billie Eilish", query: "Billie Eilish when the party's over Official Music Video", spotifyDurationSec: 196 },
  dQw4w9WgXcQ: { title: "Never Gonna Give You Up", artist: "Rick Astley", query: "Rick Astley Never Gonna Give You Up Official Music Video", spotifyDurationSec: 213 },
};
const track = {
  title: process.env.SMOKE_TRACK_TITLE?.trim() || KNOWN[videoId]?.title,
  artist: process.env.SMOKE_TRACK_ARTIST?.trim() || KNOWN[videoId]?.artist,
  query: process.env.SMOKE_TRACK_QUERY?.trim() || KNOWN[videoId]?.query,
};

function normIdentity(value) {
  return String(value ?? "").normalize("NFC")
    .replace(/[\u2018\u2019\u02bc]/gu, "'")
    .replace(/[\u201c\u201d]/gu, "\"")
    .replace(/[\u2013\u2014]/gu, "-")
    .trim().replace(/\s+/gu, " ").toLowerCase();
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return { index: i, a: a.codePointAt(i)?.toString(16), b: b.codePointAt(i)?.toString(16), aContext: a.slice(Math.max(0, i - 12), i + 12), bContext: b.slice(Math.max(0, i - 12), i + 12) };
  }
  return a.length === b.length ? null : { index: n, aLength: a.length, bLength: b.length, aTail: a.slice(n - 12), bTail: b.slice(n - 12) };
}

function report(result) {
  const json = JSON.stringify(result);
  console.log(json);
  if (process.env.GITHUB_ACTIONS === "true") {
    const annotation = json.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    const level = result.ok === false ? "error" : "notice";
    console.log(`::${level} title=BOT_CHECK relay production smoke::${annotation}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### BOT_CHECK relay production smoke\n\n\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`\n`);
  }
}

async function bootstrapIdentity(notes) {
  let registry = [];
  try {
    const registryResponse = await fetch("https://api.invidious.io/instances.json?sort_by=health", {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", Accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    registry = registryResponse.ok ? await registryResponse.json() : [];
  } catch (error) { notes?.push(`registry:${error?.name ?? "error"}`); }
  const bases = ["https://yt.chocolatemoo53.com"];
  if (Array.isArray(registry)) {
    for (const entry of registry) {
      const info = Array.isArray(entry) ? entry[1] : null;
      if (info?.type === "https" && info?.api === true && typeof info.uri === "string" && info.monitor?.down !== true) {
        bases.push(new URL(info.uri).origin);
      }
    }
  }
  for (const base of [...new Set(bases)].slice(0, 5)) {
    const host = new URL(base).hostname;
    try {
      const response = await fetch(`${base}/api/v1/videos/${encodeURIComponent(videoId)}?local=true`, {
        headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) { notes?.push(`${host}:http_${response.status}`); continue; }
      const data = await response.json();
      if (data?.videoId === videoId && data.title && data.author && Number(data.lengthSeconds) > 0) {
        const formats = [...(data.adaptiveFormats ?? []), ...(data.formatStreams ?? [])];
        const sample = formats.find((f) => String(f.type ?? "").includes("video/mp4") && typeof f.url === "string");
        const mp4Videos = (data.adaptiveFormats ?? []).filter((f) => String(f.type ?? "").startsWith("video/mp4") && typeof f.url === "string");
        const video480 = mp4Videos.find((f) => String(f.qualityLabel ?? "").startsWith("480")) ?? mp4Videos[mp4Videos.length - 1] ?? null;
        const audioAac = (data.adaptiveFormats ?? []).find((f) => String(f.type ?? "").startsWith("audio/mp4") && typeof f.url === "string") ?? null;
        return {
          title: String(data.title),
          channel: String(data.author),
          durationSec: Number(data.lengthSeconds),
          host,
          sampleMediaUrl: sample?.url ?? null,
          adaptiveSample: (data.adaptiveFormats ?? []).find((f) => String(f.type ?? "").startsWith("video/mp4")) ?? null,
          video480Url: video480?.url ?? null,
          audioAacUrl: audioAac?.url ?? null,
        };
      }
    } catch (error) { notes?.push(`${host}:${error?.name ?? "error"}`); }
  }
  return null;
}

let m;
try {
  if (!track.title || !track.artist) throw new Error("Set SMOKE_TRACK_TITLE and SMOKE_TRACK_ARTIST for this video ID");
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, [
    `export { downloadYoutubeMusicVideo } from ${JSON.stringify(join(root, "lib/music/spotifyMusicVideo"))};`,
    `export { searchYoutubeTrack } from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
    `export { createSpotifyMusicVideoDiagnostics } from ${JSON.stringify(join(root, "lib/music/spotifyMusicVideoDiagnostics"))};`,
    `export { setYoutubeDirectVideoForTests } from ${JSON.stringify(join(root, "lib/music/youtubeDirectVideo"))};`,
    `export { setInvidiousVideoForTests } from ${JSON.stringify(join(root, "lib/music/invidiousVideo"))};`,
    `export { ANONYMOUS_YOUTUBE_CLIENTS } from ${JSON.stringify(join(root, "lib/music/youtubeSession"))};`,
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

  const forceDirectRetry = process.env.SMOKE_FORCE_DIRECT_RETRY === "1";
  const forceBotCheck = process.env.SMOKE_FORCE_BOT_CHECK === "1" || forceDirectRetry;
  if (forceBotCheck && process.env.SMOKE_IDENTITY_ONLY !== "1") {
    // The direct-retry diagnostic simulates only the primary BOT_CHECK and the
    // relay's 403; the fresh anonymous Ytdl client and all media work are real.
    let anonymousRetryClientFactory;
    if (forceDirectRetry) {
      const { Ytdl } = await import("@distube/ytdl-core");
      anonymousRetryClientFactory = () => new Ytdl({ clients: m.ANONYMOUS_YOUTUBE_CLIENTS, timeoutMs: 8_000 });
      m.setInvidiousVideoForTests({
        instances: ["https://retry.example"],
        fetch: async () => new Response(null, { status: 403 }),
      });
    }
    m.setYoutubeDirectVideoForTests({
      client: {
        async getInfo() {
          throw Object.assign(new Error("Sign in to confirm you're not a bot"), {
            name: "YtdlError", code: "BOT_CHECK",
            attempts: [{ client: "tv", step: "playability", code: "BOT_CHECK" }],
          });
        },
        download() { throw new Error("direct download must not run"); },
      },
      allowInvidiousFallback: true,
      anonymousRetryClientFactory,
    });
  }
  const startedAt = Date.now();
  let identitySource = "youtube_search";
  let selected = null;
  let searchNote = null;
  const bootstrapNotes = [];
  const searchAttempts = [];
  const expectedDurationSec =
    Number(process.env.YOUTUBE_SMOKE_SPOTIFY_DURATION_SEC) || KNOWN[videoId]?.spotifyDurationSec;
  // YouTube search HTML is intermittently throttled on datacenter egress (it
  // succeeded in the diagnostic pass while the main pass saw no results), so
  // one short bounded retry precedes the relay bootstrap fallback.
  for (let attempt = 1; attempt <= 2 && !selected && track.query; attempt++) {
    try {
      const found = await m.searchYoutubeTrack(track.query, {
        expectedTitle: track.title,
        expectedArtist: track.artist,
        expectedDurationSec,
        preferMusicVideo: true,
      });
      if (found?.youtubeId === videoId && found.youtubeTitle && found.durationSec) {
        selected = {
          title: found.youtubeTitle,
          channel: found.youtubeChannel ?? null,
          durationSec: found.durationSec,
        };
      } else {
        searchNote = found?.youtubeId ? "search_returned_different_id" : "search_no_match";
      }
      searchAttempts.push({ attempt, result: selected ? "matched" : searchNote });
    } catch (error) {
      searchNote = error?.name ?? "search_failed";
      searchAttempts.push({ attempt, result: searchNote });
    }
    if (!selected && attempt === 1) await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
  let relayIdentity = null;
  if (!selected) {
    identitySource = "invidious_bootstrap";
    selected = await bootstrapIdentity(bootstrapNotes);
    relayIdentity = selected;
  }
  if (identitySource === "youtube_search" && process.env.SMOKE_DEBUG_IDENTITY === "1") {
    // Diagnostic-only independent look at what a public relay reports, so an
    // identity mismatch shows the exact differing field/codepoint (public metadata only).
    relayIdentity = await bootstrapIdentity(bootstrapNotes).catch(() => null);
  }
  let mediaProbe = null;
  if (relayIdentity?.sampleMediaUrl && process.env.SMOKE_PROBE_MEDIA === "1") {
    try {
      const target = new URL(relayIdentity.sampleMediaUrl);
      const sameHost = target.hostname;
      const response = await fetch(target.href, {
        redirect: "manual",
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", Accept: "*/*", Range: "bytes=0-63" },
        signal: AbortSignal.timeout(8_000),
      });
      const location = response.headers.get("location");
      let locationInfo = null;
      if (location) {
        try {
          const loc = new URL(location, target.href);
          locationInfo = {
            protocol: loc.protocol,
            sameHost: loc.hostname === sameHost,
            hostCategory: loc.hostname === sameHost ? "same_host" : loc.hostname.endsWith("googlevideo.com") ? "googlevideo" : "other_host",
            locationHost: loc.hostname,
            pathHint: loc.pathname,
            hasLocalParam: loc.searchParams.has("local"),
          };
        } catch { locationInfo = { parseError: true }; }
      }
      const targetInfo = {
        protocol: target.protocol,
        sameHost: target.hostname === sameHost,
        pathHint: target.pathname,
        hasLocalParam: target.searchParams.has("local"),
        itag: target.searchParams.get("itag"),
      };
      mediaProbe = {
        status: response.status,
        contentType: response.headers.get("content-type"),
        target: targetInfo,
        location: locationInfo,
        adaptiveUrlKeys: relayIdentity.adaptiveSample?.url ? Object.keys(relayIdentity.adaptiveSample) : [],
        adaptiveUrlPath: relayIdentity.adaptiveSample?.url ? new URL(relayIdentity.adaptiveSample.url).pathname : null,
        adaptiveHasLocal: relayIdentity.adaptiveSample?.url ? new URL(relayIdentity.adaptiveSample.url).searchParams.has("local") : null,
      };
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      mediaProbe = { error: error?.name ?? "Error" };
    }
  }
  let followProbes = null;
  if (relayIdentity && process.env.SMOKE_PROBE_MEDIA === "1") {
    followProbes = [];
    for (const [kind, rawUrl] of [["video480", relayIdentity.video480Url], ["audioAac", relayIdentity.audioAacUrl]]) {
      if (!rawUrl) { followProbes.push({ kind, missing: true }); continue; }
      const hops = [];
      let current = rawUrl;
      try {
        for (let i = 0; i < 4; i++) {
          const host = new URL(current).hostname;
          const res = await fetch(current, {
            redirect: "manual",
            headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", Accept: "*/*", Range: "bytes=0-1023" },
            signal: AbortSignal.timeout(8_000),
          });
          const loc = res.headers.get("location");
          const hop = { hop: i, hostKind: host === relayIdentity.host ? "instance" : host.endsWith(".chocolatemoo53.com") ? "companion" : "other", status: res.status, contentType: res.headers.get("content-type"), hasLocation: Boolean(loc) };
          if (res.status >= 300 && res.status < 400 && loc) {
            await res.body?.cancel().catch(() => {});
            hops.push(hop);
            current = new URL(loc, current).href;
            continue;
          }
          if (res.ok && res.body) {
            const reader = res.body.getReader();
            const first = await reader.read();
            hop.readBytes = first.value?.byteLength ?? 0;
            hop.firstBytesHex = first.value ? Buffer.from(first.value.slice(0, 12)).toString("hex") : "";
            await reader.cancel().catch(() => {});
          } else {
            const text = await res.text().catch(() => "");
            hop.bodyHint = text.slice(0, 120).replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]");
          }
          hops.push(hop);
          break;
        }
      } catch (error) { hops.push({ error: error?.name ?? "Error" }); }
      followProbes.push({ kind, hops });
    }
  }
  if (process.env.SMOKE_IDENTITY_ONLY === "1") {
    report({
      videoId,
      identitySource,
      forceBotCheck,
      searchNote,
      searchAttempts,
      bootstrapNotes,
      mediaProbe,
      followProbes,
      searchTitle: selected?.title ?? null,
      searchChannel: selected?.channel ?? null,
      relayTitle: relayIdentity?.title ?? null,
      relayChannel: relayIdentity?.channel ?? null,
      titleDiff: selected && relayIdentity ? firstDiff(normIdentity(selected.title), normIdentity(relayIdentity.title)) : null,
      channelDiff: selected && relayIdentity ? firstDiff(normIdentity(selected.channel), normIdentity(relayIdentity.channel)) : null,
    });
  } else
  if (!selected) {
    report({ ok: false, videoId, stage: "identity", identitySource, searchNote, searchAttempts, bootstrapNotes });
    process.exitCode = 1;
  } else {
    const rawEvents = [];
    const diagnostics = m.createSpotifyMusicVideoDiagnostics({
      trackId: "smoke-relay-track",
      sink: (line) => { rawEvents.push(JSON.parse(line)); },
    });
    const spotifyDuration = Number(process.env.YOUTUBE_SMOKE_SPOTIFY_DURATION_SEC) || KNOWN[videoId]?.spotifyDurationSec || selected.durationSec;
    const expectation = {
      title: track.title,
      artist: track.artist,
      durationSec: spotifyDuration,
      selectedDurationSec: selected.durationSec,
      selectedYoutubeTitle: selected.title,
    };
    diagnostics.enterStage("video_resolve");
    const result = await m.downloadYoutubeMusicVideo(
      videoId,
      `https://www.youtube.com/watch?v=${videoId}`,
      diagnostics,
      expectation
    );
    // This smoke test never calls Telegram. Do not emit a synthetic
    // "delivered" summary for a locally verified media buffer.
    if (!result) diagnostics.fail("video_download", "no_verified_plan");
    const summary = rawEvents.find((e) => e.event === "spotify_music_video_summary") ?? null;
    const events = rawEvents.filter((e) => e.event !== "spotify_music_video_summary");
    const providerEvent = events.find((e) => Array.isArray(e.attempts));
    const attempts = (providerEvent?.attempts ?? []).map((a) => ({
      attempt: a.attempt,
      status: a.status,
      failureReason: a.failureReason ?? null,
      httpStatus: a.httpStatus ?? null,
      elapsedMs: a.elapsedMs ?? null,
      optional: a.optional === true || undefined,
    }));
    const verification = result?.verification ?? null;
    let identityDiff = null;
    if (relayIdentity && identitySource === "youtube_search") {
      const aTitle = normIdentity(selected.title), bTitle = normIdentity(relayIdentity.title);
      const aChannel = normIdentity(selected.channel), bChannel = normIdentity(relayIdentity.channel);
      identityDiff = {
        titleEqual: aTitle === bTitle,
        channelEqual: aChannel === bChannel,
        titleDiff: aTitle === bTitle ? null : firstDiff(aTitle, bTitle),
        channelDiff: aChannel === bChannel ? null : firstDiff(aChannel, bChannel),
        searchTitle: selected.title,
        relayTitle: relayIdentity.title,
        searchChannel: selected.channel,
        relayChannel: relayIdentity.channel,
      };
    }
    let retainedArtifact = null;
    if (result && verification?.valid && artifactDirectory) {
      mkdirSync(artifactDirectory, { recursive: true });
      const artifactPath = join(artifactDirectory, `${videoId}.mp4`);
      writeFileSync(artifactPath, result.buffer);
      retainedArtifact = artifactPath;
    }
    report({
      correlationId: diagnostics.correlationId,
      allEventsShareCorrelationId: rawEvents.every((event) => event.correlationId === diagnostics.correlationId),
      telegramUpload: "not_attempted",
      cacheWrite: "not_attempted",
      identityDiff,
      mediaProbe,
      selectedYoutubeTitle: selected.title,
      selectedYoutubeChannel: selected.channel ?? null,
      ok: Boolean(result && verification?.valid && verification?.packetStreamVerified),
      videoId,
      identitySource,
      forceBotCheck,
      forceDirectRetry,
      searchNote,
      searchAttempts,
      selectedDurationSec: selected.durationSec,
      deliveryMode: providerEvent?.deliveryMode ?? null,
      relayAttempted: attempts.some((a) => String(a.attempt).startsWith("invidious")),
      bytes: result?.buffer.length ?? 0,
      ...(retainedArtifact ? { retainedArtifact } : {}),
      mediaVerified: verification?.valid ?? false,
      structureValid: verification?.inspection?.structureValid ?? false,
      packetStreamVerified: verification?.packetStreamVerified ?? false,
      youtubeDurationSec: verification?.youtubeDurationSec ?? null,
      actualDurationSec: verification?.actualDurationSec ?? null,
      videoDurationSec: verification?.videoDurationSec ?? null,
      audioDurationSec: verification?.audioDurationSec ?? null,
      videoCodec: verification?.videoCodec ?? null,
      audioCodec: verification?.audioCodec ?? null,
      finalFailureReason: summary?.finalFailureReason ?? null,
      resolveElapsedMs: providerEvent?.elapsedMs ?? null,
      totalElapsedMs: Date.now() - startedAt,
      attempts,
      stages: events.map((e) => ({
        event: e.event,
        stage: e.stage,
        status: e.status,
        failureReason: e.failureReason ?? null,
        httpStatus: e.httpStatus ?? null,
        errorName: e.error?.errorName ?? e.errorName ?? null,
        deliveryMode: e.deliveryMode ?? null,
        declaredBytes: e.declaredBytes ?? null,
        receivedBytes: e.receivedBytes ?? null,
        estimatedBytes: e.estimatedBytes ?? null,
        videoItag: e.videoItag ?? null,
        audioItag: e.audioItag ?? null,
        elapsedMs: e.elapsedMs ?? null,
      })),
    });
    if (!result) process.exitCode = 1;
  }
} catch (error) {
  // Keep unexpected failures visible as annotations without leaking upstream
  // URLs, credentials, or raw network responses into the workflow log.
  report({
    ok: false,
    videoId,
    stage: "unhandled",
    failureReason: "unhandled_error",
    errorName: error instanceof Error ? error.name : "Error",
  });
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
