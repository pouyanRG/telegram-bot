import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["ffmpeg-static", "node-shazam", "shazamio-core", "youtube-sr"],
  outputFileTracingIncludes: {
    "/api/**": [
      "./node_modules/ffmpeg-static/ffmpeg",
      "./node_modules/ffmpeg-static/ffmpeg.exe",
      "./node_modules/shazamio-core/node/shazamio-core_bg.wasm",
    ],
  },
};

export default nextConfig;
