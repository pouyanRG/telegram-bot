import { timingSafeEqual } from "node:crypto";
import { cleanupNewsArchive, formatNewsItem, getNewsAlertPreference, refreshNewsFeed, setNewsAlertsEnabled } from "@/lib/news";
import { enqueueNewsAlerts, claimNewsDelivery, finishNewsDelivery, cleanupNewsQueue, acquireNewsWorkerLock, releaseNewsWorkerLock } from "@/lib/news/queue";
import { telegramNewsErrorCode as code, isPermanentNewsDeliveryError as isPermanent, newsDeliveryRetrySeconds } from "@/lib/news/delivery-errors";
import { getBot } from "@/lib/bot";
import { isFeatureEnabled } from "@/lib/adminControls";
import { logOperationalError } from "@/lib/operationalErrors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isAuthorized(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function GET(request: Request) {
  if (!process.env.CRON_SECRET) return Response.json({ error: "CRON_SECRET is not configured" }, { status: 500 });
  if (!isAuthorized(request)) return new Response("Unauthorized", { status: 401 });
  const deadline = Date.now() + 45_000;
  let lock: string | null = null;
  try {
    if (!(await isFeatureEnabled("news"))) return Response.json({ ok: true, disabled: true });
    lock = await acquireNewsWorkerLock();
    if (!lock) return Response.json({ ok: true, alreadyRunning: true });
    let feed: Awaited<ReturnType<typeof refreshNewsFeed>> | null = null;
    try { feed = await refreshNewsFeed(); }
    catch (error) { console.warn("news feed unavailable; continuing with queued alerts", error instanceof Error ? error.message : "unknown"); }
    // A missing or stale feed cannot reliably advance the cursor; pending work can still be delivered.
    const enqueued = !feed || feed.stale ? { initialized: false, queued: 0 } : await enqueueNewsAlerts(feed.stories);
    const bot = getBot();
    let sent = 0, cancelled = 0, failed = 0;
    let lastSent = 0;
    while (Date.now() < deadline) {
      const job = await claimNewsDelivery();
      if (!job) break;
      try {
        const userId = Number(job.user_id);
        const pref = await getNewsAlertPreference(userId);
        if (!pref.enabled || !(job.story.categoryIds ?? [job.story.categoryId]).some((id) => pref.selected.includes(pref.aliases.get(id) ?? id))) {
          await finishNewsDelivery(job, "cancelled");
          cancelled++;
          continue;
        }
        const wait = 60 - (Date.now() - lastSent);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        const text = formatNewsItem(job.story, 0, 1, job.story.imageUrl ? 1024 : 4096, false);
        const options = { parse_mode: "HTML" as const, disable_notification: true,
          reply_markup: { inline_keyboard: [[{ text: "📰 خبرهای بیشتر", callback_data: "menu:news" }]] } };
        if (job.story.imageUrl) {
          try {
            lastSent = Date.now();
            await bot.api.sendPhoto(userId, job.story.imageUrl, { caption: text, ...options });
          } catch (error) {
            if (code(error) !== 400 || isPermanent(error)) throw error;
            await new Promise((resolve) => setTimeout(resolve, 60));
            lastSent = Date.now();
            await bot.api.sendMessage(userId, text, options);
          }
        } else {
          lastSent = Date.now();
          await bot.api.sendMessage(userId, text, options);
        }
        await finishNewsDelivery(job, "sent");
        sent++;
      } catch (error) {
        if (isPermanent(error)) {
          await setNewsAlertsEnabled(Number(job.user_id), false);
          await finishNewsDelivery(job, "cancelled");
          cancelled++;
        } else {
          failed++;
          await finishNewsDelivery(job, "retry", newsDeliveryRetrySeconds(error, job.attempts));
          console.error("news alert delivery failed:", error instanceof Error ? error.message : "unknown");
          if (code(error) === 429) break;
        }
      }
    }
    if (Date.now() < deadline - 5_000) {
      await cleanupNewsQueue();
      await cleanupNewsArchive();
    }
    return Response.json({ ok: true, feedAvailable: !!feed && !feed.stale, ...enqueued, sent, cancelled, failed, stoppedByBudget: Date.now() >= deadline });
  } catch (error) {
    console.error("news alert cron failed:", error instanceof Error ? error.message : "unknown");
    await logOperationalError("news.alert.cron", error);
    return Response.json({ error: "News alert processing failed" }, { status: 503 });
  } finally {
    if (lock) await releaseNewsWorkerLock(lock).catch((error) => console.error("news worker lock release failed", error));
  }
}
