import { timingSafeEqual } from "node:crypto";
import {
  formatNewsItem,
  getNewsAlertCursor,
  getNewsAlertSubscribers,
  getNewsUserState,
  markNewsDelivered,
  refreshNewsFeed,
  setNewsAlertCursor,
  setNewsAlertsEnabled,
} from "@/lib/news";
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

function telegramErrorCode(error: unknown) {
  if (!error || typeof error !== "object" || !("error_code" in error)) return null;
  const code = error.error_code;
  return typeof code === "number" ? code : null;
}

export async function GET(request: Request) {
  if (!process.env.CRON_SECRET) {
    return Response.json({ error: "CRON_SECRET is not configured" }, { status: 500 });
  }
  if (!isAuthorized(request)) return new Response("Unauthorized", { status: 401 });

  const deadline = Date.now() + 45_000;
  try {
    if (!(await isFeatureEnabled("news"))) {
      return Response.json({ ok: true, disabled: true, notified: 0 });
    }
    const [cursor, feed] = await Promise.all([getNewsAlertCursor(), refreshNewsFeed()]);
    const currentIds = feed.stories.map((story) => story.id);
    if (!cursor) {
      await setNewsAlertCursor(currentIds);
      return Response.json({ ok: true, initialized: true, notified: 0 });
    }

    const previousIds = new Set(cursor);
    const newStories = feed.stories.filter((story) => !previousIds.has(story.id));
    const subscribers = await getNewsAlertSubscribers();
    const bot = getBot();
    let notified = 0;
    let deliveryError: unknown = null;

    let stoppedByBudget = false;
    let lastSentAt = 0;
    // Read each subscriber state once, instead of once per story and user.
    for (const subscriber of subscribers) {
      if (Date.now() >= deadline) { stoppedByBudget = true; break; }
      const state = await getNewsUserState(subscriber.userId);
      const delivered = new Set(state.deliveredIds);
      for (const story of newStories) {
        if (Date.now() >= deadline) { stoppedByBudget = true; break; }
        if (!(story.categoryIds ?? [story.categoryId]).some((id) => subscriber.selected.includes(id)) || delivered.has(story.id)) continue;
        const text = formatNewsItem(story, 0, 1, story.imageUrl ? 1024 : 4096);
        const options = {
          parse_mode: "HTML" as const,
          disable_notification: true,
          reply_markup: { inline_keyboard: [[{ text: "📰 خبرهای بیشتر", callback_data: "menu:news" }]] },
        };
        try {
          // Keep the single sequential worker below Telegram's broadcast rate.
          const wait = 60 - (Date.now() - lastSentAt);
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          if (story.imageUrl) {
            try {
              lastSentAt = Date.now();
              await bot.api.sendPhoto(subscriber.userId, story.imageUrl, { caption: text, ...options });
            } catch (error) {
              if (telegramErrorCode(error) !== 400) throw error;
              lastSentAt = Date.now();
              await bot.api.sendMessage(subscriber.userId, text, options);
            }
          } else {
            lastSentAt = Date.now();
            await bot.api.sendMessage(subscriber.userId, text, options);
          }
          await markNewsDelivered(subscriber.userId, story.id);
          delivered.add(story.id);
          notified += 1;
        } catch (error) {
          const description = error instanceof Error ? error.message : String(error);
          const permanent = telegramErrorCode(error) === 403 ||
            (telegramErrorCode(error) === 400 && /chat not found|user is deactivated|peer_id_invalid/i.test(description));
          if (permanent) {
            await setNewsAlertsEnabled(subscriber.userId, false);
            console.warn("news alerts disabled for an unreachable user");
            break;
          }
          deliveryError ??= error;
          console.error("news alert delivery failed:", description);
          await logOperationalError("news.alert.delivery", error);
          // A rate limit applies globally, so avoid making it worse.
          if (telegramErrorCode(error) === 429) { stoppedByBudget = true; break; }
        }
      }
      if (stoppedByBudget) break;
    }
    // Do not discard undelivered stories. The next invocation uses deliveredIds
    // to skip successful sends; Telegram and Postgres cannot provide exactly-once delivery.
    if (stoppedByBudget) {
      return Response.json({ ok: false, stoppedByBudget: true, notified }, { status: 503 });
    }

    if (deliveryError) throw deliveryError;
    await setNewsAlertCursor(currentIds);
    return Response.json({ ok: true, newStories: newStories.length, notified });
  } catch (error) {
    console.error("news alert cron failed:", error instanceof Error ? error.message : "unknown");
    await logOperationalError("news.alert.cron", error);
    return Response.json({ error: "News alert processing failed" }, { status: 503 });
  }
}
