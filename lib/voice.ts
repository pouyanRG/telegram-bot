import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import ffmpegPath from "ffmpeg-static";
import { type Context } from "grammy";
import { VOICE, pickVoiceTier, formatResetIn } from "./config";
import { getCtxUserState } from "./ctxCache";
import { cancelMenu } from "./menu";
import { getDb } from "./db";
import { UserError } from "./errors";
import { chargeJob, dailyLimit, getUsedToday, getUserState } from "./tokens";
import { failJob, finishJob, isJobProcessing, reapStaleJobs, startJob } from "./jobs";
import { downloadTelegramFile } from "./telegramFile";
import { oggOpusDurationSec } from "./ogg";
import { withThinking } from "./admins";
import { TRANSCRIBE_MODEL, transcribeAudio } from "./gemini";
import type { GeminiMetrics } from "./geminiKeys";
import { isVoiceMode } from "./mode";
import { logOperationalError } from "./operationalErrors";
import { getRedis } from "./rateLimit";
import { cache } from "./schema";

const HTML = { parse_mode: "HTML" as const };

const PRO_REQUIRED = "💎 ویس ۵ تا ۱۰ دقیقه‌ای فقط برای اعضای پرو.";
const TOO_LONG = "⏱ ویس نباید بیشتر از ۱۰ دقیقه باشه.";
const NOT_ACTIVE =
  "🎙 اول دکمهٔ ویس ⟵ متن رو بزن،\nبعد ویس، فایل صوتی یا ویدیو مسیجت رو بفرست تا متنش کنم.";

const VOICE_CACHE_TTL_SEC = 24 * 60 * 60;
const VOICE_CACHE_TTL_MS = VOICE_CACHE_TTL_SEC * 1000;
const FFMPEG_TIMEOUT_MS = 20_000;

type CachedVoiceResult = { text: string; billedSec: number };

const chunk = (s: string, n = 4000) =>
  Array.from({ length: Math.ceil(s.length / n) }, (_, i) => s.slice(i * n, (i + 1) * n));

function voiceCacheKey(fileUniqueId: string) {
  return `voice:result:${fileUniqueId}`;
}

async function getCachedVoiceResult(fileUniqueId: string): Promise<CachedVoiceResult | null> {
  const key = voiceCacheKey(fileUniqueId);
  const redis = getRedis();
  if (redis) {
    try {
      const hit = await redis.get<CachedVoiceResult>(key);
      if (hit && typeof hit.text === "string" && hit.text.length > 0) return hit;
    } catch (e) {
      console.warn("voice cache redis read failed");
    }
  }

  try {
    const [row] = await getDb()
      .select({ data: cache.data, updatedAt: cache.updatedAt })
      .from(cache)
      .where(eq(cache.key, key));
    if (!row || Date.now() - row.updatedAt.getTime() > VOICE_CACHE_TTL_MS) return null;
    const data = row.data as Partial<CachedVoiceResult> | null;
    if (data && typeof data.text === "string" && data.text.length > 0) {
      return { text: data.text, billedSec: Number(data.billedSec) || 0 };
    }
  } catch (e) {
    console.warn("voice cache db read failed");
  }
  return null;
}

async function setCachedVoiceResult(fileUniqueId: string, value: CachedVoiceResult) {
  const key = voiceCacheKey(fileUniqueId);
  try {
    await getDb()
      .insert(cache)
      .values({ key, data: value })
      .onConflictDoUpdate({ target: cache.key, set: { data: value, updatedAt: new Date() } });
  } catch (e) {
    console.warn("voice cache db write failed");
  }

  const redis = getRedis();
  if (redis) {
    try {
      await redis.set(key, value, { ex: VOICE_CACHE_TTL_SEC });
    } catch (e) {
      console.warn("voice cache redis write failed");
    }
  }
}

async function convertToOggOpus(input: Buffer): Promise<Buffer> {
  const bin = ffmpegPath;
  if (!bin) throw new Error("ffmpeg-static binary is not available on this platform");
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "voice-conv-"));
    const inputPath = join(dir, "input");
    const outputPath = join(dir, "output.ogg");
    await writeFile(inputPath, input, { flag: "wx" });

    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        bin,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-y",
          "-i",
          inputPath,
          "-vn",
          "-c:a",
          "libopus",
          "-ar",
          "16000",
          "-ac",
          "1",
          "-b:a",
          "24k",
          outputPath,
        ],
        { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] }
      );
      let stderr = "";
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("ffmpeg voice conversion timed out"));
      }, FFMPEG_TIMEOUT_MS);

      child.stderr?.on("data", (c: Buffer) => {
        if (stderr.length < 2000) stderr += c.toString("utf8").slice(0, 2000 - stderr.length);
      });
      child.once("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      child.once("close", (code) => {
        clearTimeout(timeout);
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg voice conversion failed (${code}): ${stderr.slice(-500)}`));
      });
    });

    return await readFile(outputPath);
  } finally {
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch((err) => {
        console.error("voice temp cleanup failed:", err instanceof Error ? err.message : "unknown");
      });
    }
  }
}

async function sendWithRetry(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch {
    await new Promise((r) => setTimeout(r, 400));
    await fn();
  }
}

type VoiceMedia = {
  fileId: string;
  fileUniqueId: string;
  duration: number;
  fileSize?: number;
  isNativeOggVoice: boolean;
};

function extractVoiceMedia(msg: NonNullable<Context["message"]>): VoiceMedia | null {
  if ("voice" in msg && msg.voice) {
    return {
      fileId: msg.voice.file_id,
      fileUniqueId: msg.voice.file_unique_id,
      duration: msg.voice.duration,
      fileSize: msg.voice.file_size,
      isNativeOggVoice: !msg.voice.mime_type || msg.voice.mime_type === "audio/ogg",
    };
  }
  if ("audio" in msg && msg.audio) {
    return {
      fileId: msg.audio.file_id,
      fileUniqueId: msg.audio.file_unique_id,
      duration: msg.audio.duration,
      fileSize: msg.audio.file_size,
      isNativeOggVoice: false,
    };
  }
  if ("video_note" in msg && msg.video_note) {
    return {
      fileId: msg.video_note.file_id,
      fileUniqueId: msg.video_note.file_unique_id,
      duration: msg.video_note.duration,
      fileSize: msg.video_note.file_size,
      isNativeOggVoice: false,
    };
  }
  return null;
}

export async function voiceGuide(ctx: Context) {
  const userId = ctx.from?.id;
  let extra = "";
  if (userId) {
    const cachedUser = getCtxUserState(ctx);
    const [, u] = await Promise.all([
      reapStaleJobs(userId).catch((e) => console.error("voiceGuide reapStaleJobs error:", e)),
      cachedUser.loaded ? Promise.resolve(cachedUser.userState) : getUserState(userId),
    ]);
    if (u) {
      const limit = dailyLimit(u.isPro);
      const left = Math.max(limit - (await getUsedToday(userId)), 0);
      extra = `\n\n🎟 امروز ${left} تا از ${limit} توکن داری${u.isPro ? " 💎" : ""}`;
    }
  }
  await ctx.reply(
    [
      "🎙 <b>ویس، فایل صوتی یا ویدیو مسیجت رو بفرست تا متنش کنم</b> 😎",
      "غلط‌های نگارشی رو هم درست می‌کنم.",
      "",
      "⏱ کمتر از ۱ دقیقه ⟵ ۲ توکن",
      "⏱ ۱ تا ۵ دقیقه ⟵ ۵ توکن",
      "💎 ۵ تا ۱۰ دقیقه ⟵ فقط پرو",
      "",
      "👇 همین‌جا بفرست",
    ].join("\n") + extra,
    { ...HTML, reply_markup: cancelMenu("ویس یا فایل صوتی بفرست 🎙") }
  );
}

export async function handleVoice(ctx: Context) {
  const startedAt = Date.now();
  const metrics: GeminiMetrics & { telegram_get_file_ms?: number; telegram_download_ms?: number } & Record<string, string | number | boolean | undefined> = {
    gemini_model: TRANSCRIBE_MODEL, gemini_attempt_count: 0,
    gemini_response_ms: 0, gemini_fallback_used: false,
  };
  let stage = "precheck";
  let success = false;
  const measure = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    stage = name;
    const start = Date.now();
    try { return await fn(); } finally { metrics[name + "_ms"] = Date.now() - start; }
  };
  try {
    const msg = ctx.message;
    const from = ctx.from;
    if (!msg || !from) return;
    const media = extractVoiceMedia(msg);
    if (!media) return;

    metrics.audio_duration_sec = media.duration;
    metrics.audio_size_bytes = media.fileSize;
    metrics.audio_mime_type = "voice" in msg && msg.voice ? msg.voice.mime_type : "audio" in msg && msg.audio ? msg.audio.mime_type : undefined;
    metrics.audio_conversion_required = false;
    metrics.audio_conversion_ms = 0;

    const userId = from.id;
    const reply = (text: string) =>
      ctx.reply(text, { reply_parameters: { message_id: msg.message_id } });

    // ۰) فقط وقتی کاربر بخش «ویس به متن» را از منو باز کرده فعال است
    if (!(await measure("voice_precheck", () => isVoiceMode(userId)))) {
      // برای ویدیومسیج در خارج از حالت ویس، مزاحم کاربر نشو
      if ("video_note" in msg && msg.video_note) return;
      return void (await reply(NOT_ACTIVE));
    }

    // ۱) فیلترهای ارزان، قبل از هر کار پرهزینه
    if (media.duration > VOICE.maxSeconds) return void (await reply(TOO_LONG));
    if (!media.fileSize || media.fileSize > VOICE.maxBytes) {
      return void (await reply("📦 حجم این فایل از حد مجاز (۶ مگابایت) بیشتره."));
    }

    // ۲) وضعیت کاربر
    const user = await measure("voice_user_state", () => getUserState(userId));
    if (!user || user.isBanned) return;
    const limit = dailyLimit(user.isPro);

    const declaredTier = pickVoiceTier(media.duration);
    if (!declaredTier) return void (await reply(TOO_LONG));
    if (declaredTier.pro && !user.isPro) return void (await reply(PRO_REQUIRED));

    // ۲.۵) کش نتیجه بر اساس file_unique_id (بدون هزینه Gemini و توکن)
    const cached = await measure("voice_cache_lookup", () => getCachedVoiceResult(media.fileUniqueId));
    if (cached) {
      stage = "telegram_send";
      const sendStart = Date.now();
      for (const part of chunk(cached.text)) {
        await sendWithRetry(() =>
          ctx.reply(part, {
            reply_parameters: { message_id: msg.message_id },
            link_preview_options: { is_disabled: true },
          })
        );
      }
      metrics.telegram_send_ms = Date.now() - sendStart;
      success = true;
      return;
    }

    // ۳) گرفتن slot (ضد تکرار وبهوک و ضد ویس موازی)
    stage = "voice_job_start";
    const jobStart = Date.now();
    await reapStaleJobs(userId);
    const job = await startJob({
      userId,
      chatId: ctx.chat!.id,
      messageId: msg.message_id,
      fileUniqueId: media.fileUniqueId,
      declaredSec: media.duration,
    });
    metrics.voice_job_start_ms = Date.now() - jobStart;
    if (job.status === "duplicate") return; // تلگرام دوباره ارسال کرده
    if (job.status === "busy") {
      return void (await reply("⏳ ویس قبلیت هنوز داره پردازش می‌شه.\nچند لحظه صبر کن."));
    }

    try {
      await ctx.replyWithChatAction("typing");

      // ۴) دانلود، تبدیل در صورت نیاز و تأیید مدت واقعی
      stage = "telegram_download";
      const rawAudio = await downloadTelegramFile(ctx.api, media.fileId, VOICE.maxBytes, 10_000, metrics, (name) => { stage = name; });
      metrics.audio_size_bytes = rawAudio.length;
      let audio: Buffer = rawAudio;
      let realSec = media.isNativeOggVoice ? oggOpusDurationSec(audio) : null;
      if (realSec === null) {
        metrics.audio_conversion_required = true;
        audio = await measure("audio_conversion", () => convertToOggOpus(rawAudio));
        realSec = oggOpusDurationSec(audio);
      }
      if (realSec === null) throw new UserError("🤔 این فایل یه صدای معتبر نیست.");

      const billedSec = Math.ceil(Math.max(media.duration, realSec));
      const tier = pickVoiceTier(billedSec);
      if (!tier) throw new UserError(TOO_LONG);
      if (tier.pro && !user.isPro) throw new UserError(PRO_REQUIRED);

      // ۵) کسر اتمیک توکن (شامل چک مسدودی)
      const charge = await measure("token_charge", () => chargeJob({ jobId: job.id, userId, cost: tier.cost, limit }));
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

      // One transcription request in the normal path; no second LLM proofreading call.
      const maxOut = Math.min(8192, 400 + billedSec * 25);
      const { text: rawText, promptTokens, truncated } = await measure("gemini_request", () =>
        withThinking(ctx, () => transcribeAudio(audio, "audio/ogg", maxOut, metrics))
      );
      metrics.gemini_output_chars = rawText.length;
      metrics.gemini_prompt_tokens = promptTokens;
      if (!rawText) throw new UserError("🔇 صدایی که بشه فهمید پیدا نشد.\nتوکن برگشت، دوباره بفرست.");

      const finalText = truncated
        ? `${rawText}\n\n⚠️ به دلیل طولانی بودن گفتار، انتهای متن بریده شده است.`
        : rawText;

      // نشانه‌ی دوم: Gemini حدود ۳۲ توکن در ثانیه برای صدا حساب می‌کند
      if (promptTokens && promptTokens / 32 > Math.max(billedSec * 1.5, billedSec + 15)) {
        console.warn("voice-duration-mismatch", { billedSec, promptTokens });
      }

      // ۷) بررسی اینکه job وسط کار reap نشده باشد
      if (!(await isJobProcessing(job.id))) {
        throw new UserError("⚠️ پردازش طولانی شد و لغو شد.\nتوکن برگشت؛ دوباره بفرست.");
      }

      // ۸) ارسال نتیجه با Retry؛ اگر تحویل کامل شکست بخورد، در catch توکن رفاند می‌شود
      stage = "telegram_send";
      const sendStart = Date.now();
      for (const part of chunk(finalText)) {
        await sendWithRetry(() =>
          ctx.reply(part, {
            reply_parameters: { message_id: msg.message_id },
            link_preview_options: { is_disabled: true },
          })
        );
      }

      metrics.telegram_send_ms = Date.now() - sendStart;
      // ۹) تثبیت job و ذخیره در کش (پس از تحویل موفق به کاربر)
      stage = "voice_job_finish";
      if (!(await finishJob(job.id, billedSec))) {
        throw new UserError("⚠️ پردازش لغو شد. لطفاً وضعیت توکن را بررسی کن.");
      }
      await measure("cache_write", () => setCachedVoiceResult(media.fileUniqueId, { text: finalText, billedSec }));
      success = true;

      await ctx
        .reply(
          `🎙 ${billedSec} ثانیه • ${tier.cost} توکن • امروز ${Math.max(limit - charge.used, 0)} توکن دیگه داری`
        )
        .catch(() => {});
    } catch (e) {
      let refundFailed = false;
      await failJob(job.id).catch(() => {
        refundFailed = true;
        console.error(JSON.stringify({ event: "voice_refund_failed", stage }));
      });
      if (refundFailed) {
        await logOperationalError("voice.refund", new Error(`voice refund failed stage=${stage}`));
        await reply("⚠️ پردازش ناموفق بود و وضعیت بازگشت توکن تأیید نشد. لطفاً بعداً بررسی کن یا با پشتیبانی تماس بگیر.").catch(() => {});
      } else if (e instanceof UserError) {
        await reply(e.message).catch(() => {});
      } else {
        console.error(JSON.stringify({ event: "voice_pipeline_error", stage }));
        await logOperationalError("voice.handle", new Error(`voice stage=${stage} status=${metrics.gemini_http_status ?? "none"}`));
        await reply("😕 یه مشکلی پیش اومد؛ اگه توکنی کسر شده بود برگشت.\nچند لحظه دیگه دوباره امتحان کن.").catch(
          () => {}
        );
      }
    }
  } catch {
    // Errors before a job exists must not leak request URLs or tokens to the bot-level logger.
    console.error(JSON.stringify({ event: "voice_pipeline_error", stage }));
    await logOperationalError("voice.handle", new Error(`voice stage=${stage}`));
  } finally {
    console.info(JSON.stringify({ event: "voice_pipeline_completed", update_id: ctx.update.update_id,
      ...metrics, voice_total_ms: Date.now() - startedAt, stage, success }));
  }
}
