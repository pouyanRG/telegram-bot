import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@distube/ytdl-core",
    "ffmpeg-static",
    "node-shazam",
    "shazamio-core",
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
      // ffprobe (اختیاری) برای اعتبارسنجی دقیق؛ اگر نصب نباشد کد از هدر ffmpeg استفاده می‌کند
      "./node_modules/@ffprobe-installer/linux-x64/ffprobe",
      "./node_modules/shazamio-core/node/shazamio-core_bg.wasm",
    ],
  },
};

export default nextConfig;
