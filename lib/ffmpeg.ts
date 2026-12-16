import installerFfmpeg from "@ffmpeg-installer/ffmpeg";
import { spawn } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import ffmpegPath from "ffmpeg-static";

/**
 * لایهٔ مشترک اجرای FFmpeg و FFprobe.
 *
 * - یک نقطهٔ واحد برای spawn، تایم‌اوت، کشتن پروسه و جمع‌آوری stderr
 * - امکان تزریق runner در تست‌ها (بدون اجرای واقعی باینری)
 * - هیچ کوئری/لاگ حاوی توکن تلگرام تولید نمی‌کند
 */

export class FfmpegError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderr: string
  ) {
    super(message);
    this.name = "FfmpegError";
  }
}

export class FfmpegTimeoutError extends Error {
  constructor(
    message: string,
    readonly timeoutMs: number
  ) {
    super(message);
    this.name = "FfmpegTimeoutError";
  }
}

type SpawnResult = { stdout: Buffer; stderr: string; elapsedMs: number };
type Runner = (bin: string, args: string[], timeoutMs: number) => Promise<SpawnResult>;

let _runner: Runner | null = null;
let _ffmpegOverride: string | null | undefined;
let _ffprobeOverride: string | null | undefined;
let _materializedFfprobe: { source: string; path: string } | null = null;

/** فقط برای تست‌های خودکار */
export function setFfmpegRunnerForTests(runner: Runner | null) {
  _runner = runner;
}

/** فقط برای تست‌های خودکار؛ null یعنی «باینری موجود نیست» */
export function setFfmpegBinariesForTests(bin: { ffmpeg?: string | null; ffprobe?: string | null } | null) {
  if (!bin) {
    _ffmpegOverride = undefined;
    _ffprobeOverride = undefined;
    return;
  }
  _ffmpegOverride = bin.ffmpeg ?? null;
  _ffprobeOverride = bin.ffprobe ?? null;
}

export function ffmpegBinary(): string {
  if (_ffmpegOverride !== undefined) {
    if (!_ffmpegOverride) throw new Error("ffmpeg binary is not available");
    return _ffmpegOverride;
  }
  // ffmpeg-static downloads its binary in an install script, which may be
  // disallowed on a cold serverless install. Reuse the already-deployed
  // @ffmpeg-installer binary (also used by node-shazam) instead of depending
  // on a warm Vercel build cache.
  if (ffmpegPath && existsSync(ffmpegPath)) return ffmpegPath;
  if (installerFfmpeg.path && existsSync(installerFfmpeg.path)) return installerFfmpeg.path;
  throw new Error("no bundled FFmpeg binary is available on this platform");
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * @ffprobe-installer/linux-x64 ships its binary as 0644 and relies on a
 * postinstall chmod. Serverless installs may block lifecycle scripts and mount
 * node_modules read-only. Materialize that trusted binary once in a private
 * writable directory instead of silently downgrading completeness checks.
 */
function executableFfprobe(source: string): string | null {
  if (!existsSync(source)) return null;
  if (isExecutable(source)) return source;
  if (process.platform === "win32") return null;
  if (_materializedFfprobe?.source === source && isExecutable(_materializedFfprobe.path)) {
    return _materializedFfprobe.path;
  }

  let directory: string | null = null;
  try {
    directory = mkdtempSync(join(tmpdir(), "telegram-bot-ffprobe-"));
    const target = join(directory, "ffprobe");
    copyFileSync(source, target);
    chmodSync(target, 0o700);
    if (!isExecutable(target)) throw new Error("materialized ffprobe is not executable");
    _materializedFfprobe = { source, path: target };
    return target;
  } catch {
    if (directory) rmSync(directory, { recursive: true, force: true });
    return null;
  }
}

/**
 * مسیر ffprobe:
 * ۱) FFPROBE_PATH (اجرای محلی/سرویس‌های دیگر)
 * ۲) بستهٔ @ffprobe-installer برای همین پلتفرم (بدون وابستگی به اسکریپت نصب)
 * ۳) ffprobe کنار خود ffmpeg
 * اگر هیچ‌کدام نبود null برمی‌گردد؛ حالت completeness در بالادست fail-closed است.
 */
export function ffprobeBinary(): string | null {
  if (_ffprobeOverride !== undefined) return _ffprobeOverride;

  const fromEnv = process.env.FFPROBE_PATH?.trim();
  if (fromEnv && isAbsolute(fromEnv)) {
    const executable = executableFfprobe(fromEnv);
    if (executable) return executable;
  }

  // Use Node's module resolution, not globalThis.require or process.cwd():
  // both can differ in a serverless bundle. The package is externalized by
  // Next and its platform binary is explicitly included in the webhook trace.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const installer = require("@ffprobe-installer/ffprobe") as { path?: string };
    if (installer?.path && isAbsolute(installer.path)) {
      const executable = executableFfprobe(installer.path);
      if (executable) return executable;
    }
  } catch {
    // A missing/unsupported platform binary still fails closed below.
  }

  // در ESM و برخی bundleهای serverless مقدار globalThis.require وجود ندارد.
  // باینری پلتفرم در outputFileTracingIncludes همراه تابع کپی می‌شود، پس مسیر
  // مستقیم آن را هم مستقل از loader جاوااسکریپت بررسی می‌کنیم.
  const platformDir = join(
    process.cwd(),
    "node_modules",
    "@ffprobe-installer",
    `${process.platform}-${process.arch}`
  );
  const packagedBinary = join(platformDir, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  const packagedExecutable = executableFfprobe(packagedBinary);
  if (packagedExecutable) return packagedExecutable;

  // ffprobe کنار باینری ffmpeg (در نصب‌های محلی رایج است)
  if (!ffmpegPath) return null;
  const adjacentBinary = join(dirname(ffmpegPath), process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  return executableFfprobe(adjacentBinary);
}

function spawnCollect(bin: string, args: string[], timeoutMs: number): Promise<SpawnResult> {
  return new Promise<SpawnResult>((resolve, reject) => {
    const startedAt = process.hrtime.bigint();
    const child = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new FfmpegTimeoutError(`ffmpeg process exceeded ${timeoutMs}ms`, timeoutMs));
    }, Math.max(1, timeoutMs));

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      // فقط انتهای stderr برای پیام خطا لازم است
      if (stderr.length < 6000) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) =>
      finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    );
    child.once("close", (code) =>
      finish(() => {
        const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        if (code === 0) resolve({ stdout: Buffer.concat(out), stderr, elapsedMs });
        else reject(new FfmpegError(`ffmpeg exited with code ${code}`, code, stderr.slice(-2000)));
      })
    );
  });
}

async function run(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<SpawnResult> {
  const runner = _runner ?? spawnCollect;
  if (signal?.aborted) throw new FfmpegTimeoutError("aborted before start", 0);
  if (signal) {
    return await Promise.race([
      runner(bin, args, timeoutMs),
      new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () =>
          reject(new FfmpegTimeoutError("aborted by caller", timeoutMs)), { once: true });
      }),
    ]);
  }
  return runner(bin, args, timeoutMs);
}

export type RunOptions = {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Demux the entire file and count packets, rather than trusting headers only. */
  countPackets?: boolean;
};

/**
 * خواندن هدر فایل با خود FFmpeg (فقط وقتی FFprobe در دسترس نیست).
 * FFmpeg برای «فقط ورودی، بدون خروجی» کد ۱ می‌دهد و اطلاعات را روی stderr می‌نویسد.
 */
export async function probeHeaderWithFfmpeg(
  path: string,
  options: RunOptions
): Promise<string> {
  try {
    const result = await run(
      ffmpegBinary(),
      ["-hide_banner", "-nostdin", "-i", path],
      options.timeoutMs,
      options.signal
    );
    return result.stderr || "";
  } catch (error) {
    if (error instanceof FfmpegError) return error.stderr;
    throw error;
  }
}

/** اجرای ffmpeg با فلگ‌های استاندارد پروژه */
export async function runFfmpeg(args: string[], options: RunOptions): Promise<{ stdout: Buffer; elapsedMs: number }> {
  const result = await run(
    ffmpegBinary(),
    ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args],
    options.timeoutMs,
    options.signal
  );
  return { stdout: result.stdout, elapsedMs: result.elapsedMs };
}

/** بررسی ساختار فایل با FFprobe (یک اجرا برای هر فایل) */
export async function runFfprobeJson(path: string, options: RunOptions): Promise<{ json: unknown; elapsedMs: number }> {
  const bin = ffprobeBinary();
  if (!bin) throw new Error("ffprobe binary is not available");
  const result = await run(
    bin,
    [
      "-hide_banner",
      "-loglevel", "error",
      // توجه: -nostdin مخصوص ffmpeg است و ffprobe آن را نمی‌شناسد
      "-print_format", "json",
      ...(options.countPackets ? ["-count_packets"] : []),
      "-show_format",
      "-show_streams",
      "-i", path,
    ],
    options.timeoutMs,
    options.signal
  );
  // FFprobe can exit 0 after a partial-file demux error. In completeness mode,
  // any error-level output therefore fails closed instead of trusting moov/mvhd.
  if (options.countPackets && result.stderr.trim()) {
    throw new FfmpegError("ffprobe reported media packet read errors", 0, result.stderr.slice(-2000));
  }
  const text = result.stdout.toString("utf8").trim();
  if (!text) throw new FfmpegError("ffprobe returned no data", 0, "");
  try {
    return { json: JSON.parse(text), elapsedMs: result.elapsedMs };
  } catch {
    throw new FfmpegError("ffprobe returned invalid JSON", 0, text.slice(0, 300));
  }
}
