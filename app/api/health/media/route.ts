import { execFile } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { ffmpegBinary, ffprobeBinary } from "@/lib/ffmpeg";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const execFileAsync = promisify(execFile);

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  const value = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!secret || !value) return false;
  const supplied = Buffer.from(value);
  const expected = Buffer.from(secret);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function version(binary: string | null): Promise<{ ok: boolean; version?: string }> {
  if (!binary) return { ok: false };
  try {
    const { stdout, stderr } = await execFileAsync(binary, ["-version"], {
      timeout: 4_000,
      maxBuffer: 8 * 1024,
      windowsHide: true,
    });
    const firstLine = `${stdout}\n${stderr}`.split(/\r?\n/).find(Boolean)?.slice(0, 180);
    return firstLine ? { ok: true, version: firstLine } : { ok: false };
  } catch {
    // Do not include absolute paths, environment values, or process error details in HTTP output.
    return { ok: false };
  }
}

export async function GET(request: Request) {
  if (!authorized(request)) return new Response(null, { status: 404 });

  let ffmpegPath: string | null = null;
  let ffprobePath: string | null = null;
  try { ffmpegPath = ffmpegBinary(); } catch { /* reported as unavailable below */ }
  try { ffprobePath = ffprobeBinary(); } catch { /* reported as unavailable below */ }
  const [ffmpeg, ffprobe] = await Promise.all([
    version(ffmpegPath),
    version(ffprobePath),
  ]);
  const ok = ffmpeg.ok && ffprobe.ok;
  return Response.json(
    {
      ok,
      runtime: process.env.VERCEL_ENV ?? "local",
      platform: `${process.platform}-${process.arch}`,
      ffmpeg,
      ffprobe,
      checkedAt: new Date().toISOString(),
    },
    { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } }
  );
}
