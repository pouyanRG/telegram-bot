#!/usr/bin/env node
/**
 * @ffprobe-installer/linux-x64 ships its ffprobe binary as 0644 and relies on a
 * postinstall `chmod u+x ffprobe`. Serverless production installs skip npm
 * lifecycle scripts (Vercel logs "install-scripts ... not yet covered"), so the
 * binary reaches the deployed function without an executable bit. Until now the
 * only remedy was copying 79 MB into /tmp at request time, which failed on
 * Vercel with `probe_unavailable / copy_failed`.
 *
 * This build step restores the executable bit before `next build` traces the
 * binary into the function bundle, so ffprobe runs in place and no /tmp copy is
 * required. The runtime materialization fallback and its explicit failure
 * codes in lib/ffmpeg.ts stay as a last resort.
 *
 * Usage: node scripts/ensure-ffprobe-executable.mjs [target ...]
 * Without targets the packaged ffprobe of the current platform is used.
 * Missing targets are skipped (optional dependencies) and the build never
 * fails here: the runtime probe remains fail-closed.
 */
import { accessSync, chmodSync, constants, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binaryName = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
const args = process.argv.slice(2);
const targets = args.length > 0
  ? args.map((arg) => resolve(arg))
  : [join(root, "node_modules", "@ffprobe-installer", `${process.platform}-${process.arch}`, binaryName)];

function ensureExecutable(target) {
  if (!existsSync(target)) {
    console.log(`[ensure-ffprobe] skipped (not installed): ${target}`);
    return;
  }
  const stats = statSync(target);
  if (!stats.isFile()) {
    console.log(`[ensure-ffprobe] skipped (not a file): ${target}`);
    return;
  }
  if (process.platform === "win32") {
    console.log(`[ensure-ffprobe] skipped (windows): ${target}`);
    return;
  }
  const mode = stats.mode & 0o7777;
  if ((mode & 0o111) === 0) {
    chmodSync(target, mode | 0o755);
    console.log(`[ensure-ffprobe] chmod 0755: ${target}`);
  } else {
    console.log(`[ensure-ffprobe] already executable: ${target}`);
  }
  try {
    accessSync(target, constants.X_OK);
  } catch (error) {
    console.warn(`[ensure-ffprobe] warning: ${target} is still not executable (${error?.code ?? "unknown"})`);
  }
}

if (process.platform !== "win32") {
  for (const target of targets) {
    try {
      ensureExecutable(target);
    } catch (error) {
      console.warn(`[ensure-ffprobe] warning: could not chmod ${target} (${error?.code ?? "unknown"})`);
    }
  }
}
