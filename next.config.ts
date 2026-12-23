import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@distube/ytdl-core",
    "@ffmpeg-installer/ffmpeg",
    "@ffprobe-installer/ffprobe",
    "ffprobe-static",
    "ffmpeg-static",
    "node-shazam",
    "rusty-chromaprint-wasm",
    "shazamio-core",
    "undici",
    "youtube-sr",
  ],
  outputFileTracingIncludes: {
    "/api/webhook": [
      // ytdl-core loads its local player-solver thread and PO-token child at runtime.
      "./node_modules/@distube/ytdl-core/dist/**/*",
      "./node_modules/bgutils-js/**/*",
      "./node_modules/jsdom/**/*",
    ],
    "/api/cron/music-masters": [
      // lib/music/fingerprint.ts loads the glue and the binary by path at runtime.
      "./node_modules/rusty-chromaprint-wasm/package.json",
      "./node_modules/rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.js",
      "./node_modules/rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.wasm",
    ],
    "/api/**": [
      "./node_modules/ffmpeg-static/ffmpeg",
      "./node_modules/ffmpeg-static/ffmpeg.exe",
      "./node_modules/@ffmpeg-installer/linux-x64/ffmpeg",
      // This tarball ships its binary with execute mode already set. Avoid
      // tracing the additional 79 MB installer binary into the serverless bundle.
      "./node_modules/ffprobe-static/bin/linux/x64/ffprobe",
      "./node_modules/ffprobe-static/index.js",
      "./node_modules/ffprobe-static/package.json",
      "./node_modules/shazamio-core/node/shazamio-core_bg.wasm",
    ],
  },
};

export default nextConfig;
