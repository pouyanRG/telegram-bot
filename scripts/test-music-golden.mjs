/**
 * Offline golden-set for the music resolvers.
 *
 * GOLDEN_MODE=baseline records the result of the unmodified resolver without
 * failing the command. The normal mode asserts the safe post-fix behavior.
 * Every transport in this file is mocked; an accidental live fetch fails fast.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const mode = process.env.GOLDEN_MODE === "baseline" ? "baseline" : "after";
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error("unexpected live network request in music golden-set");
};

const tempDir = mkdtempSync(join(tmpdir(), "music-golden-"));
const entry = join(tempDir, "entry.ts");
const bundlePath = join(root, ".arena-music-golden-bundle.mjs");
await writeFile(
  entry,
  [
    `export * from ${JSON.stringify(join(root, "lib/music/types"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/persian"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/providers"))};`,
    `export * from ${JSON.stringify(join(root, "lib/music/youtube"))};`,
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
  plugins: [{
    name: "external-deps",
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        const imp = args.path;
        if (imp.startsWith("node:")) return;
        if (!imp.startsWith(".") && !imp.startsWith("/")) return { path: imp, external: true };
        return undefined;
      });
    },
  }],
});
await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");
const m = await import(`file://${bundlePath}`);
if (typeof m.setRelaxedYoutubeIdentityForTests === "function") {
  m.setRelaxedYoutubeIdentityForTests(mode === "after");
}

const results = [];
async function golden(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
    console.log(`  ✅ ${name}`);
  } catch (error) {
    results.push({ name, pass: false, error: error?.message || String(error) });
    console.log(`  ❌ ${name}${mode === "baseline" ? " (baseline failure recorded)" : ""}`);
    console.log(`     ${error?.message || String(error)}`);
  }
}

const youtubeVideo = (id, title, channel, durationSec = 210, patch = {}) => ({
  id,
  title,
  url: `https://www.youtube.com/watch?v=${id}`,
  duration: durationSec * 1000,
  live: false,
  shorts: false,
  views: 100_000,
  channel: { name: channel, verified: false },
  ...patch,
});

function resetAll() {
  m.setYoutubeSearchForTests(null);
  m.setProviderFetchForTests(null);
  m.setPersianFetchForTests(null);
}

try {
  console.log(`\n--- music golden-set (${mode}) ---\n`);

  await golden("YouTube: simple English track with one artist currently succeeds", async () => {
    m.setYoutubeSearchForTests(async () => [youtubeVideo(
      "simple00001",
      "Daft Punk - Instant Crush (Official Audio)",
      "Daft Punk",
      337,
      { music: [{ title: "Instant Crush", artist: "Daft Punk" }] }
    )]);
    const found = await m.searchYoutubeTrack("Daft Punk Instant Crush", {
      expectedTitle: "Instant Crush",
      expectedArtist: "Daft Punk",
      expectedDurationSec: 337,
    });
    assert.equal(found?.youtubeId, "simple00001");
  });
  resetAll();

  await golden("SoundCloud: currently-successful provider path", async () => {
    m.setProviderFetchForTests(async (url) => {
      if (url === "https://m.soundcloud.com") {
        return new Response('<script>client_id="goldenSoundCloudClient123"</script>', { status: 200 });
      }
      if (url.startsWith("https://api-v2.soundcloud.com/search/tracks")) {
        return new Response(JSON.stringify({ collection: [{
          id: 101,
          title: "Daft Punk - Instant Crush",
          duration: 337_000,
          full_duration: 337_000,
          policy: "ALLOW",
          streamable: true,
          user: { username: "Daft Punk" },
          media: { transcodings: [{
            url: "https://api-v2.soundcloud.com/media/golden-sc",
            quality: "hq",
            format: { protocol: "progressive", mime_type: "audio/mpeg" },
          }] },
        }] }), { status: 200 });
      }
      if (url.startsWith("https://api-v2.soundcloud.com/media/golden-sc")) {
        return new Response(JSON.stringify({ url: "https://cf.sndcdn.com/golden-instant-crush.mp3" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    const found = await m.fetchSoundCloudMp3("Daft Punk", "Instant Crush", 337);
    assert.equal(found?.source, "soundcloud");
    assert.equal(found?.mp3Url, "https://cf.sndcdn.com/golden-instant-crush.mp3");
  });
  resetAll();

  await golden("JioSaavn: currently-successful official catalog path", async () => {
    m.setProviderFetchForTests(async (url) => {
      if (url.includes("search.getResults")) {
        return new Response(JSON.stringify({ results: [{
          title: "Calm Down",
          subtitle: "Rema",
          more_info: {
            encrypted_media_url: "golden-encrypted",
            duration: "239",
            "320kbps": "true",
            singers: "Rema",
            artistMap: { primary_artists: [{ name: "Rema" }] },
          },
        }] }), { status: 200 });
      }
      if (url.includes("song.generateAuthToken")) {
        return new Response(JSON.stringify({ auth_url: "https://aac.saavncdn.com/golden-calm-down.mp4" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    const found = await m.fetchJioSaavnMp3("Rema", "Calm Down", 280);
    assert.equal(found?.source, "jiosaavn");
    assert.equal(found?.qualityLabel, "320kbps");
  });
  resetAll();

  await golden("Persian sites: Persian-script catalog path currently succeeds", async () => {
    m.setPersianFetchForTests(async (url) => {
      if (url.includes("?s=")) {
        return new Response('<article><h2><a href="/music/kooh/">دانلود آهنگ محسن چاوشی کوه</a></h2></article>', { status: 200 });
      }
      if (url.includes("/music/kooh/")) {
        return new Response('<h1>محسن چاوشی - کوه</h1><a href="https://dl.music-fa.com/kooh-320.mp3">320</a>', { status: 200 });
      }
      if (url.includes("/wp-json/")) return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      return new Response("not found", { status: 404 });
    });
    const found = await m.searchPersianMp3(["محسن چاوشی کوه"]);
    assert.equal(found?.source, "persian");
    assert.equal(found?.mp3Url, "https://dl.music-fa.com/kooh-320.mp3");
  });
  resetAll();

  await golden("YouTube: failing Spotify metadata example resolves only with the guarded relaxed second pass", async () => {
    m.setYoutubeSearchForTests(async () => [youtubeVideo(
      "dokhtare0001",
      "dokhtare khoshgel",
      "robot 29",
      205,
      { music: [{ title: "dokhtare khoshgel", artist: "robot 29" }] }
    )]);
    const found = await m.searchYoutubeTrack("robot 29 omid saeedi dokhtare khoshgel persian rock reimagined", {
      expectedTitle: "dokhtare khoshgel persian rock reimagined",
      expectedArtist: "robot 29 omid saeedi",
      expectedDurationSec: 205,
    });
    assert.equal(found?.youtubeId, "dokhtare0001");
  });
  resetAll();

  await golden("YouTube: feat/remix/live suffix metadata remains identity-safe", async () => {
    m.setYoutubeSearchForTests(async () => [youtubeVideo(
      "variant00001",
      "Atlas (Remix Live)",
      "Artist",
      180,
      { music: [{ title: "Atlas (Remix Live)", artist: "Artist" }] }
    )]);
    const found = await m.searchYoutubeTrack("Artist Nova Atlas feat Nova Remix Live", {
      expectedTitle: "Atlas (feat. Nova) Remix Live",
      expectedArtist: "Artist Nova",
      expectedDurationSec: 180,
    });
    assert.equal(found?.youtubeId, "variant00001");
  });
  resetAll();

  await golden("YouTube: same-artist different song is still rejected", async () => {
    m.setYoutubeSearchForTests(async () => [youtubeVideo(
      "wrong000001",
      "Other Song",
      "Same Artist",
      205,
      { music: [{ title: "Other Song", artist: "Same Artist" }] }
    )]);
    const found = await m.searchYoutubeTrack("Same Artist Target Song", {
      expectedTitle: "Target Song",
      expectedArtist: "Same Artist",
      expectedDurationSec: 205,
    });
    assert.equal(found, null);
  });
  resetAll();

  await golden("JioSaavn: EBUSY DNS first attempt retries and then succeeds", async () => {
    let mirrorCalls = 0;
    m.setProviderFetchForTests(async (url) => {
      if (url.includes("search.getResults")) return new Response(JSON.stringify({ results: [] }), { status: 200 });
      if (url.startsWith("https://saavn.dev/api/search/songs")) {
        mirrorCalls++;
        if (mirrorCalls === 1) {
          throw Object.assign(new TypeError("temporary DNS busy"), { code: "EBUSY", syscall: "getaddrinfo" });
        }
        return new Response(JSON.stringify({ data: { results: [{
          name: "Levitating",
          duration: 203,
          artists: { primary: [{ name: "Dua Lipa" }] },
          downloadUrl: [{ quality: "320kbps", url: "https://aac.saavncdn.com/golden-levitating.mp4" }],
        }] } }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    const found = await m.fetchJioSaavnMp3("Dua Lipa", "Levitating", 203);
    assert.equal(found?.source, "jiosaavn");
    assert.equal(mirrorCalls, 2);
  });
  resetAll();

  const failures = results.filter((item) => !item.pass);
  console.log(`\nGolden summary (${mode}): ${results.length - failures.length}/${results.length} passed.`);
  if (mode !== "baseline" && failures.length) process.exitCode = 1;
} finally {
  globalThis.fetch = originalFetch;
  resetAll();
  rmSync(tempDir, { recursive: true, force: true });
  rmSync(bundlePath, { force: true });
}
