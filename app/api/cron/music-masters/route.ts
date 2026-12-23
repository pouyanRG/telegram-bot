import { timingSafeEqual } from "node:crypto";
import { claimUpgradeJob, processUpgradeJob, type UpgradeOutcome } from "@/lib/music/masterIngest";
import { configuredMasterSources } from "@/lib/music/masterSources";
import { isMasterStorageConfigured } from "@/lib/music/masterStorage";
import { logOperationalError } from "@/lib/operationalErrors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** دانلود + تأیید + انکود یک قطعه؛ کار تازه بعد از این لحظه شروع نمی‌شود. */
const START_WINDOW_MS = 20_000;
const HARD_STOP_MS = 52_000;

function isAuthorized(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** صف ارتقا: برای پرتقاضاترین آهنگ‌های بدون مستر، منابع رسمی lossless را امتحان می‌کند. */
export async function GET(request: Request) {
  if (!process.env.CRON_SECRET) return Response.json({ error: "CRON_SECRET is not configured" }, { status: 500 });
  if (!isAuthorized(request)) return new Response("Unauthorized", { status: 401 });
  // بدون منبع، برداشتن کار فقط شمارندهٔ تلاش آن را می‌سوزاند.
  if (!isMasterStorageConfigured() || configuredMasterSources().length === 0) {
    return Response.json({ ok: true, disabled: true });
  }
  const startedAt = Date.now();
  const signal = AbortSignal.timeout(HARD_STOP_MS);
  const outcomes: UpgradeOutcome[] = [];
  try {
    while (Date.now() - startedAt < START_WINDOW_MS) {
      const job = await claimUpgradeJob();
      if (!job) break;
      outcomes.push(await processUpgradeJob(job, signal));
    }
    return Response.json({ ok: true, outcomes });
  } catch (error) {
    console.error("music master worker failed:", error instanceof Error ? error.message : "unknown");
    await logOperationalError("music.master_worker", error);
    return Response.json({ error: "music master worker failed", outcomes }, { status: 500 });
  }
}
