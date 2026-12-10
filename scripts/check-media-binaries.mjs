import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const requireFromRoot = createRequire(join(process.cwd(), "package.json"));
const ffmpegPath = requireFromRoot("@ffmpeg-installer/ffmpeg").path;
const ffprobePath = requireFromRoot("@ffprobe-installer/ffprobe").path;

function verify(label, binary) {
  if (!binary) throw new Error(`${label} binary path was not resolved`);
  try {
    const output = execFileSync(binary, ["-version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const firstLine = output.split(/\r?\n/, 1)[0];
    console.info(`${label} ready: ${firstLine}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} could not execute during the Vercel build: ${detail}`);
  }
}

verify("FFmpeg", ffmpegPath);
verify("FFprobe", ffprobePath);
