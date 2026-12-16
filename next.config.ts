import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@distube/ytdl-core",
    "@ffmpeg-installer/ffmpeg",
    "@ffprobe-installer/ffprobe",
    "ffmpeg-static",
    "node-shazam",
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
    "/api/**": [
      "./node_modules/ffmpeg-static/ffmpeg",
      "./node_modules/ffmpeg-static/ffmpeg.exe",
      "./node_modules/@ffmpeg-installer/linux-x64/ffmpeg",
      // حتی با مسدودبودن install scripts باید همراه تابع باشد. اسکریپت build
      // (ensure-ffprobe-executable.mjs) بیت اجرا را قبل از trace برمی‌گرداند تا
      // ffprobe مستقیم از بستهٔ تابع اجرا شود؛ materialization در /tmp فقط fallback است.
      "./node_modules/@ffprobe-installer/linux-x64/ffprobe",
      // The installer's dynamic loader also requires this platform manifest.
      // Tracing only the binary makes require('@ffprobe-installer/ffprobe') fail.
      "./node_modules/@ffprobe-installer/linux-x64/package.json",
      "./node_modules/shazamio-core/node/shazamio-core_bg.wasm",
    ],
  },
};

export default nextConfig;
