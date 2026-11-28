import { eq } from "drizzle-orm";
import { isFeatureEnabled } from "./adminControls";
import { getBot } from "./bot";
import { deletePriceAlert, getAllPriceAlerts } from "./crypto";
import { getDb } from "./db";
import { logOperationalError } from "./operationalErrors";
import { getCoinPrices } from "./prices";
import { cache } from "./schema";

const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const LAST_CHECK_KEY = "crypto:alerts:last_check";
let lastLocalCheckAt = 0;

function formatPrice(price: number) {
  return `$${price.toLocaleString("en-US", { maximumFractionDigits: 8 })}`;
}

export async function processCryptoPriceAlerts() {
  if (!(await isFeatureEnabled("coin"))) {
    return { ok: true as const, disabled: true, checked: 0, notified: 0 };
  }

  const alerts = await getAllPriceAlerts();
  if (!alerts.length) {
    return { ok: true as const, checked: 0, notified: 0 };
  }

  const prices = await getCoinPrices(alerts.map(({ alert }) => alert.coin.id));
  const bot = getBot();
  let notified = 0;
  let deliveryError: unknown = null;

  for (const { userId, alert } of alerts) {
    const currentPrice = prices[alert.coin.id]?.usd;
    if (currentPrice === undefined) continue;
    const reached =
      alert.direction === "above" ? currentPrice >= alert.price : currentPrice <= alert.price;
    if (!reached) continue;

    const direction = alert.direction === "above" ? "به بالاتر از" : "به پایین‌تر از";
    const text = `🔔 هشدار قیمت ${alert.coin.name} (${alert.coin.symbol})\nقیمت ${direction} ${formatPrice(alert.price)} رسید.\nقیمت فعلی: ${formatPrice(currentPrice)}`;
    try {
      await bot.api.sendMessage(userId, text, {
        reply_markup: {
          inline_keyboard: [[{ text: "💰 مشاهدهٔ بازار", callback_data: "menu:prices" }]],
        },
      });
      await deletePriceAlert(userId, alert.id);
      notified += 1;
    } catch (error) {
      const code =
        error && typeof error === "object" && "error_code" in error ? error.error_code : null;
      if (code === 403) {
        await deletePriceAlert(userId, alert.id);
        console.warn("crypto alert removed for a user who blocked the bot");
      } else {
        deliveryError ??= error;
        console.error(
          "crypto alert delivery failed:",
          error instanceof Error ? error.message : "unknown"
        );
      }
    }
  }

  if (deliveryError) throw deliveryError;
  return { ok: true as const, checked: alerts.length, notified };
}

/**
 * بررسی پس‌زمینه حداکثر هر ۱۵ دقیقه یک‌بار (مکمل پلن Hobby ورسل که Cron روزانه دارد)
 */
export async function maybeRunDueCryptoAlerts() {
  const now = Date.now();
  if (now - lastLocalCheckAt < CHECK_INTERVAL_MS) return;
  lastLocalCheckAt = now;

  try {
    const db = getDb();
    const [row] = await db
      .select({ data: cache.data })
      .from(cache)
      .where(eq(cache.key, LAST_CHECK_KEY));
    const lastAt = (row?.data as { at?: number } | undefined)?.at ?? 0;
    if (now - lastAt < CHECK_INTERVAL_MS) return;

    const data = { at: now };
    await db
      .insert(cache)
      .values({ key: LAST_CHECK_KEY, data })
      .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: new Date() } });

    await processCryptoPriceAlerts();
  } catch (error) {
    console.error(
      "background crypto alert check failed:",
      error instanceof Error ? error.message : "unknown"
    );
    await logOperationalError("crypto.alert.bg", error);
  }
}
