import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@ffmpeg-installer/ffmpeg",
    "@ffprobe-installer/ffprobe",
    "node-shazam",
    "shazamio-core",
    "youtube-sr",
  ],
  outputFileTracingIncludes: {
    "/api/**": [
      "./node_modules/@ffmpeg-installer/linux-x64/ffmpeg",
      "./node_modules/@ffprobe-installer/linux-x64/ffprobe",
      "./node_modules/shazamio-core/node/shazamio-core_bg.wasm",
    ],
  },
};

export default nextConfig;
