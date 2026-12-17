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

export type FfprobeUnavailableDetail =
  | "binary_not_found"
  | "package_load_failed"
  | "platform_manifest_missing"
  | "platform_binary_missing"
  | "copy_failed"
  | "copy_no_space"
  | "copy_permission_denied"
  | "materialized_not_executable"
  | "binary_not_executable"
  | "spawn_not_found"
  | "spawn_permission_denied"
  | "binary_runtime_failed";

/** Safe machine-readable failure; never include a path or raw upstream error. */
export class FfprobeUnavailableError extends Error {
  constructor(readonly detail: FfprobeUnavailableDetail) {
    super("ffprobe binary is not available");
    this.name = "FfprobeUnavailableError";
  }
}

type SpawnResult = { stdout: Buffer; stderr: string; elapsedMs: number };
type Runner = (bin: string, args: string[], timeoutMs: number) => Promise<SpawnResult>;
type FfprobeMaterializationIo = {
  copyFileSync: (source: string, target: string) => void;
  chmodSync: (target: string, mode: number) => void;
  accessSync: (target: string, mode?: number) => void;
};

let _runner: Runner | null = null;
let _ffmpegOverride: string | null | undefined;
let _ffprobeOverride: string | null | undefined;
let _materializedFfprobe: { source: string; path: string } | null = null;
let _materializationIo: FfprobeMaterializationIo | null = null;

/** Internal marker; never logged, only mapped to a static diagnostic code. */
const MATERIALIZED_NOT_EXECUTABLE_CODE = "ERR_FFPROBE_NOT_EXECUTABLE";

/** فقط برای تست‌های خودکار */
export function setFfmpegRunnerForTests(runner: Runner | null) {
  _runner = runner;
}

/**
 * فقط برای تست‌های خودکار.
 * - null: بازگشت به resolve واقعی
 * - کلید داده‌شده با مقدار null یعنی «این باینری موجود نیست»
 * - کلید حذف‌شده یعنی «resolve واقعی برای همان باینری»
 * (ffprobe و ffmpeg مستقل‌اند تا تست بتواند فقط یکی را از کار بیندازد)
 */
export function setFfmpegBinariesForTests(bin: { ffmpeg?: string | null; ffprobe?: string | null } | null) {
  if (!bin) {
    _ffmpegOverride = undefined;
    _ffprobeOverride = undefined;
    return;
  }
  if ("ffmpeg" in bin) _ffmpegOverride = bin.ffmpeg ?? null;
  if ("ffprobe" in bin) _ffprobeOverride = bin.ffprobe ?? null;
}

/** فقط برای تست‌های خودکار؛ syscallهای materialization را برای شبیه‌سازی خطا قابل‌جایگزینی می‌کند */
export function setFfprobeMaterializationIoForTests(io: Partial<FfprobeMaterializationIo> | null) {
  _materializationIo = io
    ? {
        copyFileSync: io.copyFileSync ?? ((source, target) => copyFileSync(source, target)),
        chmodSync: io.chmodSync ?? ((target, mode) => chmodSync(target, mode)),
        accessSync: io.accessSync ?? ((target, mode) => accessSync(target, mode)),
      }
    : null;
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

/** آیا اکنون یک باینری FFmpeg قابل اجرا در دسترس است؟ (بدون پرتاب خطا) */
export function ffmpegAvailable(): boolean {
  try {
    return Boolean(ffmpegBinary());
  } catch {
    return false;
  }
}

function isExecutable(path: string): boolean {
  try {
    const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
    if (_materializationIo) _materializationIo.accessSync(path, mode);
    else accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

/**
 * Map a materialization failure to a static, non-sensitive code. Kept separate
 * so "the copy worked but the runtime still refuses to execute it" (for
 * example a noexec temp filesystem) never collapses into a write error.
 */
function materializationFailureDetail(error: unknown): FfprobeUnavailableDetail {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === MATERIALIZED_NOT_EXECUTABLE_CODE) return "materialized_not_executable";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "copy_permission_denied";
  if (code === "ENOSPC") return "copy_no_space";
  return "copy_failed";
}

/**
 * @ffprobe-installer/linux-x64 ships its binary as 0644 and relies on a
 * postinstall chmod. Serverless installs may block lifecycle scripts and mount
 * node_modules read-only. Materialize that trusted binary once in a private
 * writable directory instead of silently downgrading completeness checks.
 */
function executableFfprobe(source: string, failures: FfprobeUnavailableDetail[]): string | null {
  if (!existsSync(source)) return null;
  if (isExecutable(source)) return source;
  if (process.platform === "win32") {
    failures.push("binary_not_executable");
    return null;
  }
  if (_materializedFfprobe?.source === source && isExecutable(_materializedFfprobe.path)) {
    return _materializedFfprobe.path;
  }

  let directory: string | null = null;
  try {
    directory = mkdtempSync(join(tmpdir(), "telegram-bot-ffprobe-"));
    const target = join(directory, "ffprobe");
    const io = _materializationIo;
    if (io) io.copyFileSync(source, target);
    else copyFileSync(source, target);
    if (io) io.chmodSync(target, 0o700);
    else chmodSync(target, 0o700);
    if (!isExecutable(target)) {
      // Copy and chmod succeeded, yet the runtime still denies execution
      // (e.g. the temp filesystem is mounted noexec). Report it as its own
      // code instead of a generic copy failure.
      throw Object.assign(new Error("materialized ffprobe is not executable"), {
        code: MATERIALIZED_NOT_EXECUTABLE_CODE,
      });
    }
    _materializedFfprobe = { source, path: target };
    return target;
  } catch (error) {
    failures.push(materializationFailureDetail(error));
    if (directory) {
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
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
function resolveFfprobeBinary(): { path: string; detail: null } | { path: null; detail: FfprobeUnavailableDetail } {
  if (_ffprobeOverride !== undefined) return _ffprobeOverride
    ? { path: _ffprobeOverride, detail: null }
    : { path: null, detail: "binary_not_found" };
  const failures: FfprobeUnavailableDetail[] = [];

  const fromEnv = process.env.FFPROBE_PATH?.trim();
  if (fromEnv && isAbsolute(fromEnv)) {
    const executable = executableFfprobe(fromEnv, failures);
    if (executable) return { path: executable, detail: null };
  }

  // Use Node's module resolution, not globalThis.require or process.cwd():
  // both can differ in a serverless bundle. The package is externalized by
  // Next; this optional older installer may not be present in the deployed trace.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const installer = require("@ffprobe-installer/ffprobe") as { path?: string };
    if (installer?.path && isAbsolute(installer.path)) {
      const executable = executableFfprobe(installer.path, failures);
      if (executable) return { path: executable, detail: null };
    }
  } catch (error) {
    // Interpret only known module-resolution failures and never log raw paths.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const message = error instanceof Error ? error.message : "";
    const platformPackage = `@ffprobe-installer/${process.platform}-${process.arch}/`;
    failures.push(code === "MODULE_NOT_FOUND" && message.includes(`${platformPackage}package.json`)
      ? "platform_manifest_missing"
      : code === "MODULE_NOT_FOUND" && message.includes(`${platformPackage}ffprobe`)
        ? "platform_binary_missing"
        : "package_load_failed");
  }

  // در ESM و برخی bundleهای serverless مقدار globalThis.require وجود ندارد.
  // On non-serverless installations also check the installer binary by path.
  // Production traces the independently packaged static fallback instead.
  const platformDir = join(
    process.cwd(),
    "node_modules",
    "@ffprobe-installer",
    `${process.platform}-${process.arch}`
  );
  const packagedBinary = join(platformDir, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  const packagedExecutable = executableFfprobe(packagedBinary, failures);
  if (packagedExecutable) return { path: packagedExecutable, detail: null };

  // ffprobe کنار باینری ffmpeg (در نصب‌های محلی رایج است)
  if (ffmpegPath) {
    const adjacentBinary = join(dirname(ffmpegPath), process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
    const adjacent = executableFfprobe(adjacentBinary, failures);
    if (adjacent) return { path: adjacent, detail: null };
  }
  const detail = failures.find((failure) => failure === "copy_permission_denied")
    ?? failures.find((failure) => failure === "materialized_not_executable")
    ?? failures.find((failure) => failure === "copy_no_space" || failure === "copy_failed" || failure === "binary_not_executable")
    ?? failures.find((failure) => failure === "platform_manifest_missing" || failure === "platform_binary_missing")
    ?? failures.find((failure) => failure === "package_load_failed")
    ?? "binary_not_found";
  return { path: null, detail };
}

// This npm tarball contains a 0755 Linux binary; it does not depend on a
// postinstall chmod or a writable /tmp. It is traced explicitly by Next.
function staticFfprobeBinary(): string | null {
  const failures: FfprobeUnavailableDetail[] = [];
  const name = process.platform === "win32" ? "ffprobe.exe" : "ffprobe";
  const paths = [join(process.cwd(), "node_modules", "ffprobe-static", "bin", process.platform, process.arch, name)];
  try {
    // Resolve the JS entry rather than using the package's process.exit on unsupported platforms.
    paths.unshift(join(dirname(require.resolve("ffprobe-static")), "bin", process.platform, process.arch, name));
  } catch { /* cwd trace path is the fallback */ }
  for (const path of paths) {
    const executable = executableFfprobe(path, failures);
    if (executable) return executable;
  }
  return null;
}

export function ffprobeBinary(): string | null {
  return resolveFfprobeBinary().path ?? (_ffprobeOverride === undefined ? staticFfprobeBinary() : null);
}

type CaptureResult = SpawnResult & { exitCode: number | null };

/**
 * Like spawnCollect, but a non-zero exit code is a result instead of a
 * rejection: some FFmpeg invocations report a real media failure on stderr
 * while still exiting 0, and others exit non-zero after printing useful header
 * + progress data. Callers decide what a code means.
 */
function spawnCapture(bin: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<CaptureResult> {
  return new Promise<CaptureResult>((resolve, reject) => {
    const startedAt = process.hrtime.bigint();
    const child = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => {
      child.kill("SIGKILL");
      reject(new FfmpegTimeoutError("aborted by caller", timeoutMs));
    });
    const timer = setTimeout(() => finish(() => {
      child.kill("SIGKILL");
      reject(new FfmpegTimeoutError(`ffmpeg process exceeded ${timeoutMs}ms`, timeoutMs));
    }), Math.max(1, timeoutMs));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      // فقط انتهای stderr برای پیام خطا لازم است
      if (stderr.length < 6000) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) =>
      finish(() => reject(error instanceof Error ? error : new Error(String(error))))
    );
    child.once("close", (code) =>
      finish(() => resolve({
        stdout: Buffer.concat(out),
        stderr,
        elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1e6,
        exitCode: code,
      }))
    );
  });
}

async function runCapture(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<CaptureResult> {
  if (signal?.aborted) throw new FfmpegTimeoutError("aborted before start", 0);
  if (!_runner) return spawnCapture(bin, args, timeoutMs, signal);
  const runner = _runner;
  // Injected test runners have no process to kill, but still respect abort.
  const call = (): Promise<CaptureResult> => runner(bin, args, timeoutMs).then(
    (result) => ({ ...result, exitCode: 0 }),
    (error: unknown) => {
      if (error instanceof FfmpegError) {
        return { stdout: Buffer.alloc(0), stderr: error.stderr, elapsedMs: 0, exitCode: error.code };
      }
      throw error;
    }
  );
  if (!signal) return call();
  return new Promise<CaptureResult>((resolve, reject) => {
    const onAbort = () => reject(new FfmpegTimeoutError("aborted by caller", timeoutMs));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    call().then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function run(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<SpawnResult> {
  const result = await runCapture(bin, args, timeoutMs, signal);
  if (result.exitCode === 0) {
    return { stdout: result.stdout, stderr: result.stderr, elapsedMs: result.elapsedMs };
  }
  throw new FfmpegError(
    `ffmpeg exited with code ${result.exitCode}`,
    result.exitCode,
    result.stderr.slice(-2000)
  );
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

export type FfmpegDemuxResult = {
  /** Header lines plus any demux error lines; never logged verbatim. */
  stderr: string;
  /** `-progress pipe:1` key/value output of the last report block. */
  progress: string;
  exitCode: number | null;
  elapsedMs: number;
};

/**
 * Demux the whole file with FFmpeg (stream copy into the null muxer) and report
 * progress. Used when FFprobe cannot be executed on the host: FFmpeg is the
 * binary this project already runs successfully in production, and a full
 * demux pass is the only way to prove that the bytes after `moov` really exist.
 *
 * Important: FFmpeg exits 0 even for a container whose `mdat` is truncated, so
 * the caller must inspect `stderr`/`progress` and never trust the exit code
 * alone. A non-zero exit is returned instead of thrown for the same reason.
 */
export async function demuxVerifyWithFfmpeg(
  path: string,
  options: RunOptions
): Promise<FfmpegDemuxResult> {
  const result = await runCapture(
    ffmpegBinary(),
    [
      "-hide_banner",
      "-nostdin",
      "-i", path,
      // Optional specifiers: a missing audio/video stream must not abort the run.
      "-map", "0:v:0?",
      "-map", "0:a:0?",
      "-c", "copy",
      "-f", "null",
      "-progress", "pipe:1",
      "-nostats",
      "-",
    ],
    options.timeoutMs,
    options.signal
  );
  return {
    stderr: result.stderr,
    progress: result.stdout.toString("utf8"),
    exitCode: result.exitCode,
    elapsedMs: result.elapsedMs,
  };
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
  const resolved = resolveFfprobeBinary();
  const initial = resolved.path ?? (_ffprobeOverride === undefined ? staticFfprobeBinary() : null);
  if (!initial) throw new FfprobeUnavailableError(resolved.detail ?? "binary_not_found");
  const args = [
    "-hide_banner", "-loglevel", "error", "-print_format", "json",
    ...(options.countPackets ? ["-count_packets"] : []),
    "-show_format", "-show_streams", "-i", path,
  ];
  const unavailable = (error: unknown): FfprobeUnavailableError | null => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return new FfprobeUnavailableError("spawn_not_found");
    if (code === "EACCES" || code === "EPERM") return new FfprobeUnavailableError("spawn_permission_denied");
    if (code === "ENOEXEC" || (error instanceof FfmpegError &&
        (error.code === 126 || error.code === 127 || /error while loading shared libraries:/i.test(error.stderr)))) {
      return new FfprobeUnavailableError("binary_runtime_failed");
    }
    return null;
  };
  let result: SpawnResult;
  try {
    result = await run(initial, args, options.timeoutMs, options.signal);
  } catch (error) {
    const failure = unavailable(error);
    if (!failure) throw error;
    // Never mistake a successful chmod/access check for proof of execution.
    // Retry only binary-execution failures, not corrupt files or timeouts.
    const backup = _ffprobeOverride === undefined ? staticFfprobeBinary() : null;
    if (!backup || backup === initial) throw failure;
    console.warn("ffprobe primary execution failed; trying packaged fallback", { detail: failure.detail });
    try {
      result = await run(backup, args, options.timeoutMs, options.signal);
    } catch (fallbackError) {
      throw unavailable(fallbackError) ?? fallbackError;
    }
  }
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
