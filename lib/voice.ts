import { InlineKeyboard, type Context } from "grammy";
import { VOICE, pickVoiceTier, formatResetIn } from "./config";
import { UserError } from "./errors";
import { chargeJob, dailyLimit, getUsedToday, getUserState } from "./tokens";
import { failJob, finishJob, reapStaleJobs, startJob } from "./jobs";
import { downloadTelegramFile } from "./telegramFile";
import { oggOpusDurationSec } from "./ogg";
import { withThinking } from "./admins";
import { proofreadText, transcribeAudio } from "./gemini";
import { isVoiceMode } from "./mode";

const HTML = { parse_mode: "HTML" as const };

const PRO_REQUIRED = "💎 ویس ۵ تا ۱۰ دقیقه‌ای فقط برای اعضای پرو.";
const TOO_LONG = "⏱ ویس نباید بیشتر از ۱۰ دقیقه باشه.";
const NOT_ACTIVE =
  "🎙 اول دکمهٔ 🎙ویس ⟵ متن رو بزن،\nبعد ویستو بفرست تا متنش کنم.";

const chunk = (s: string, n = 4000) =>
  Array.from({ length: Math.ceil(s.length / n) }, (_, i) => s.slice(i * n, (i + 1) * n));

export async function voiceGuide(ctx: Context) {
  const userId = ctx.from?.id;
  let extra = "";
  if (userId) {
    const u = await getUserState(userId);
    if (u) {
      const limit = dailyLimit(u.isPro);
      const left = Math.max(limit - (await getUsedToday(userId)), 0);
      extra = `\n\n🎟 امروز ${left} تا از ${limit} توکن داری${u.isPro ? " 💎" : ""}`;
    }
  }
  await ctx.reply(
    [
      "🎙 <b>ویستو بفرست تا متنش کنم</b> 😎",
      "غلط‌های نگارشی رو هم درست می‌کنم.",
      "",
      "⏱ کمتر از ۱ دقیقه → ۲ توکن",
      "⏱ ۱ تا ۵ دقیقه → ۵ توکن",
      "💎 ۵ تا ۱۰ دقیقه → فقط پرو",
      "",
      "👇 ویس رو همین‌جا بفرست",
    ].join("\n") + extra,
    { ...HTML, reply_markup: new InlineKeyboard().text("🏠 منوی اصلی", "menu:home") }
  );
}

export async function handleVoice(ctx: Context) {
  const msg = ctx.message;
  const voice = msg?.voice;
  const from = ctx.from;
  if (!msg || !voice || !from) return;
  const userId = from.id;
  const reply = (text: string) =>
    ctx.reply(text, { reply_parameters: { message_id: msg.message_id } });

  // ۰) فقط وقتی کاربر بخش «ویس به متن» را از منو باز کرده فعال است
  if (!(await isVoiceMode(userId))) return void (await reply(NOT_ACTIVE));

  // ۱) فیلترهای ارزان، قبل از هر کار پرهزینه
  if (voice.duration > VOICE.maxSeconds) return void (await reply(TOO_LONG));
  if (!voice.file_size || voice.file_size > VOICE.maxBytes) {
    return void (await reply("📦 حجم این ویس از حد مجاز بیشتره."));
  }
  if (voice.mime_type && voice.mime_type !== "audio/ogg") {
    return void (await reply("🎙 فعلاً فقط ویس تلگرام رو می‌تونم متن کنم."));
  }

  // ۲) وضعیت کاربر
  const user = await getUserState(userId);
  if (!user || user.isBanned) return;
  const limit = dailyLimit(user.isPro);

  const declaredTier = pickVoiceTier(voice.duration);
  if (!declaredTier) return void (await reply(TOO_LONG));
  if (declaredTier.pro && !user.isPro) return void (await reply(PRO_REQUIRED));

  // ۳) گرفتن slot (ضد تکرار وبهوک و ضد ویس موازی)
  await reapStaleJobs(userId);
  const job = await startJob({
    userId,
    chatId: ctx.chat!.id,
    messageId: msg.message_id,
    fileUniqueId: voice.file_unique_id,
    declaredSec: voice.duration,
  });
  if (job.status === "duplicate") return; // تلگرام دوباره ارسال کرده
  if (job.status === "busy") {
    return void (await reply("⏳ ویس قبلیت هنوز داره پردازش می‌شه.\nچند لحظه صبر کن."));
  }

  try {
    await ctx.replyWithChatAction("typing");

    // ۴) دانلود و تأیید مدت واقعی
    const audio = await downloadTelegramFile(ctx.api, voice.file_id, VOICE.maxBytes);
    const realSec = oggOpusDurationSec(audio);
    if (realSec === null) throw new UserError("🤔 این فایل یه ویس معتبر نیست.");

    const billedSec = Math.ceil(Math.max(voice.duration, realSec));
    const tier = pickVoiceTier(billedSec);
    if (!tier) throw new UserError(TOO_LONG);
    if (tier.pro && !user.isPro) throw new UserError(PRO_REQUIRED);

    // ۵) کسر اتمیک توکن (شامل چک مسدودی)
    const charge = await chargeJob({ jobId: job.id, userId, cost: tier.cost, limit });
    if (!charge) {
      const left = Math.max(limit - (await getUsedToday(userId)), 0);
      throw new UserError(
        [
          `⏳ توکن این ویس ${tier.cost} تاست و تو ${left} تا داری.`,
          "",
          `🎟 ریست توکن‌ها: ${formatResetIn()} دیگه`,
        ].join("\n")
      );
    }

    // ۶) Gemini: مرحله‌ی اول استخراج متن، مرحله‌ی دوم ویرایش نگارشی
    // هر دو مرحله داخل withThinking هستند تا استیکر فکرکردن تا آخر بماند.
    // proofreadText خطا نمی‌دهد؛ در صورت مشکل همان متن خام برمی‌گردد.
    const maxOut = Math.min(8192, 400 + billedSec * 25);
    const { text, promptTokens } = await withThinking(ctx, async () => {
      const r = await transcribeAudio(audio, "audio/ogg", maxOut);
      if (!r.text) return r;
      return { ...r, text: await proofreadText(r.text) };
    });
    if (!text) throw new UserError("🔇 صدایی که بشه فهمید پیدا نشد.\nتوکن برگشت، دوباره بفرست.");

    // نشانه‌ی دوم: Gemini حدود ۳۲ توکن در ثانیه برای صدا حساب می‌کند
    if (promptTokens && promptTokens / 32 > Math.max(billedSec * 1.5, billedSec + 15)) {
      console.warn("voice-duration-mismatch", { userId, billedSec, promptTokens });
    }

    // ۷) تثبیت job؛ اگر وسط کار reap شده باشد، نتیجه تحویل داده نمی‌شود
    if (!(await finishJob(job.id, billedSec))) {
      throw new UserError("⚠️ پردازش طولانی شد و لغو شد.\nتوکن برگشت؛ دوباره بفرست.");
    }

    // ۸) ارسال نتیجه. از اینجا به بعد job در وضعیت done است و failJob اثری ندارد،
    // پس خطای ارسال نباید به کاربر بگوید «توکن برگردانده شد».
    try {
      // متن ساده، بدون parse_mode: خروجی مدل را قابل‌اعتماد فرض نمی‌کنیم
      for (const part of chunk(text)) {
        await ctx.reply(part, {
          reply_parameters: { message_id: msg.message_id },
          link_preview_options: { is_disabled: true },
        });
      }
      await ctx.reply(
        `🎙 ${billedSec} ثانیه • ${tier.cost} توکن • امروز ${Math.max(limit - charge.used, 0)} توکن دیگه داری`
      );
    } catch (sendErr) {
      console.error("voice send error:", sendErr instanceof Error ? sendErr.message : "unknown");
      await reply("⚠️ متن آماده شد ولی ارسالش گیر کرد.\nتوکن این ویس کسر شده.").catch(() => {});
    }
  } catch (e) {
    await failJob(job.id).catch((err) => console.error("failJob error:", err));
    if (e instanceof UserError) {
      await reply(e.message);
    } else {
      console.error("voice error:", e instanceof Error ? e.message : "unknown");
      await reply("😕 یه مشکلی پیش اومد؛ اگه توکنی کسر شده بود برگشت.\nچند لحظه دیگه دوباره امتحان کن.");
    }
  }
}