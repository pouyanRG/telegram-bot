import type { Context, NextFunction } from "grammy";
import { eq, sql } from "drizzle-orm";
import { getDb } from "./db";
import { getMaintenanceMode, isFeatureEnabled, type ManagedFeature } from "./adminControls";
import { expireStaleBans, isAdminUser, isOwner } from "./admins";
import { reapAllStaleJobs } from "./jobs";
import { BTN } from "./menu";
import { getMode } from "./mode";
import { bans, processedUpdates, users } from "./schema";
import { checkRate, shouldWarn } from "./rateLimit";

const CRYPTO_MENU_TEXTS = new Set<string>([
  BTN.prices,
  BTN.cryptoMarket,
  BTN.cryptoFearGreed,
  BTN.cryptoMarketCap,
  BTN.cryptoDominance,
  BTN.cryptoGainers,
  BTN.cryptoLosers,
  BTN.cryptoTop,
  BTN.cryptoTrending,
  BTN.cryptoPopular,
  BTN.cryptoUsdt,
  BTN.cryptoCalculator,
]);

// ---------- پاک‌سازی دوره‌ای ----------

async function housekeeping() {
  const db = getDb();
  await expireStaleBans().catch((e) => console.error("housekeeping expireStaleBans error:", e));
  await reapAllStaleJobs().catch((e) => console.error("housekeeping reapAllStaleJobs error:", e));
  const steps = [
    sql`delete from processed_updates where created_at < now() - interval '2 days'`,
    sql`delete from cache
        where key like 'profile_step:%'
           or key like 'pedit:%'
           or key like 'pending_defphoto:%'
           or key like 'default_photo:%'`,
    sql`delete from cache
        where (key like 'admin_login:%'
               and (data->>'resetAt')::bigint < (extract(epoch from now()) * 1000)::bigint)
           or (key like 'pending_sticker:%' and updated_at < now() - interval '1 day')
           or (key like 'admin_input:%' and updated_at < now() - interval '1 day')
           or (key like 'admin_search:%' and updated_at < now() - interval '7 days')
           or (key like 'media_conversion:%' and updated_at < now() - interval '10 minutes')
           or (key like 'music_q:%' and updated_at < now() - interval '30 days')
           or (key like 'voice:result:%' and updated_at < now() - interval '1 day')
           or key like 'report:%'
           or (key like 'coin:%' and updated_at < now() - interval '1 day')`,
    sql`delete from music_cache
        where created_at < now() - interval '90 days'
          and hit_count <= 1`,
    sql`delete from quotas where day < to_char(now() - interval '30 days', 'YYYY-MM-DD')`,
    sql`delete from voice_jobs
        where status <> 'processing' and created_at < now() - interval '30 days'`,
    sql`delete from operational_errors
        where last_seen_at < now() - interval '30 days'`,
  ];
  for (const s of steps) {
    await db.execute(s).catch((e) => console.error("housekeeping error:", e));
  }
}

// ---------- ضد پردازش تکراری ----------

/** هر update_id فقط یک بار پردازش می‌شود (تلگرام در تأخیر/خطا آپدیت را دوباره می‌فرستد) */
export async function dedupeUpdates(ctx: Context, next: NextFunction) {
  try {
    const rows = await getDb()
      .insert(processedUpdates)
      .values({ updateId: ctx.update.update_id })
      .onConflictDoNothing()
      .returning({ id: processedUpdates.updateId });
    if (rows.length === 0) return; // تکراری

    // حدود هر ۲۰۰ آپدیت یک بار پاک‌سازی
    if (Math.random() < 0.005) await housekeeping();
  } catch (e) {
    // اگر دیتابیس مشکل داشت، userGuard خودش خطا را به کاربر نشان می‌دهد
    console.error("dedupeUpdates error:", e);
  }
  await next();
}

// ---------- کاربر ----------

// فقط هر چند دقیقه یک بار lastSeenAt را می‌نویسیم، نه روی هر آپدیت
const TOUCH_MS = 5 * 60 * 1000;

export async function userGuard(ctx: Context, next: NextFunction) {
  if (!ctx.from || ctx.chat?.type !== "private") {
    // بدون پاسخ، دکمه در تلگرام تا چند ثانیه «در حال بارگذاری» می‌ماند
    if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
    return;
  }

  const from = ctx.from;
  const username = from.username ?? null;
  const firstName = from.first_name ?? null;
  const language = from.language_code ?? null;

  try {
    const db = getDb();

    // خواندن همیشه انجام می‌شود (وضعیت مسدودی باید لحظه‌ای باشد)، نوشتن فقط در صورت نیاز
    const [cur] = await db
      .select({
        isBanned: users.isBanned,
        banUntil: users.banUntil,
        lastSeenAt: users.lastSeenAt,
        username: users.username,
        firstName: users.firstName,
        language: users.language,
      })
      .from(users)
      .where(eq(users.telegramId, from.id));

    let isBanned: boolean;
    const owner = isOwner(from.id);
    if (
      cur?.isBanned &&
      (owner || (cur.banUntil && cur.banUntil.getTime() <= Date.now()))
    ) {
      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ isBanned: false, banUntil: null })
          .where(eq(users.telegramId, from.id));
        await tx
          .update(bans)
          .set({ unbannedAt: new Date() })
          .where(sql`${bans.userId} = ${from.id} and ${bans.unbannedAt} is null`);
      });
      isBanned = false;
    } else if (
      cur &&
      cur.username === username &&
      cur.firstName === firstName &&
      cur.language === language &&
      Date.now() - cur.lastSeenAt.getTime() < TOUCH_MS
    ) {
      isBanned = owner ? false : cur.isBanned;
    } else {
      const [row] = await db
        .insert(users)
        .values({ telegramId: from.id, username, firstName, language })
        .onConflictDoUpdate({
          target: users.telegramId,
          set: { username, firstName, language, lastSeenAt: sql`now()` },
        })
        .returning({ isBanned: users.isBanned });
      isBanned = owner ? false : !!row?.isBanned;
    }

    if (isBanned) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery();
      await ctx.reply("⛔️ دسترسی این حساب بسته شده.");
      return;
    }

    if (await getMaintenanceMode()) {
      if (!(await isAdminUser(from.id))) {
        if (ctx.callbackQuery) await ctx.answerCallbackQuery();
        await ctx.reply("🛠 ربات فعلاً در حال تعمیراته.\nچند دقیقه دیگه دوباره سر بزن.");
        return;
      }
    }
  } catch (e) {
    console.error("userGuard DB error:", e);
    if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
    await ctx.reply("😕 یه مشکل موقت پیش اومد.\nچند لحظه دیگه دوباره امتحان کن.").catch(() => {});
    return;
  }

  await next();
}

async function updateFeature(ctx: Context): Promise<ManagedFeature | null> {
  const data = ctx.callbackQuery?.data;
  if (data === "menu:voice" || data?.startsWith("voice:")) return "voice";
  if (data === "menu:music" || data?.startsWith("music:")) return "music";
  if (
    data === "menu:prices" ||
    data?.startsWith("prices:") ||
    data?.startsWith("coin:") ||
    data?.startsWith("crypto:")
  ) {
    return "coin";
  }
  if (data === "menu:news" || data?.startsWith("news:")) return "news";
  if (
    data === "menu:media:stickers" ||
    data === "menu:media:video_note" ||
    data?.startsWith("c:") ||
    data?.startsWith("p:")
  ) {
    return "media";
  }

  if (ctx.message && "text" in ctx.message && typeof ctx.message.text === "string") {
    const text = ctx.message.text;
    if (text === BTN.cancel || text === BTN.menu) return null;
    if (text === BTN.voice) return "voice";
    if (text === BTN.music) return "music";
    if (text === BTN.news) return "news";
    if (text === BTN.mediaStickers || text === BTN.mediaVideoNote) return "media";
    if (CRYPTO_MENU_TEXTS.has(text)) {
      return "coin";
    }
    if (!text.startsWith("/") && ctx.from && (await getMode(ctx.from.id)) === "music") {
      return "music";
    }
  }

  if (
    ctx.message &&
    ("voice" in ctx.message ||
      "audio" in ctx.message ||
      "video" in ctx.message ||
      "video_note" in ctx.message)
  ) {
    const mode = ctx.from ? await getMode(ctx.from.id) : undefined;
    if (mode === "music") return "music";
    if (mode === "media_stickers" || mode === "media_video_note") return "media";
    if (
      mode === "voice" &&
      ("voice" in ctx.message || "audio" in ctx.message || "video_note" in ctx.message)
    ) {
      return "voice";
    }
    if ("voice" in ctx.message || "audio" in ctx.message) return "voice";
  }
  return null;
}

export async function featureGuard(ctx: Context, next: NextFunction) {
  const feature = await updateFeature(ctx);
  if (!feature || !ctx.from || (await isAdminUser(ctx.from.id))) return next();

  if (await isFeatureEnabled(feature)) return next();
  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
  await ctx.reply("⏸ این قابلیت فعلاً غیرفعاله.").catch((e) => {
    console.error("feature notice error:", e);
  });
}

export async function throttle(ctx: Context, next: NextFunction) {
  const id = ctx.from?.id;
  if (!id || ctx.chat?.type !== "private") return next();

  if (await checkRate("general", id)) return next();

  if (ctx.callbackQuery) await ctx.answerCallbackQuery().catch(() => {});
  if (await shouldWarn(id)) {
    await ctx.reply("🐢 آروم‌تر! چند ثانیه صبر کن، بعد ادامه بده.").catch(() => {});
  }
  // next() صدا زده نمی‌شود: هیچ کوئری دیتابیسی اجرا نمی‌شود
}
