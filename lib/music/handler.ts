import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import { isFeatureEnabled } from "../adminControls";
import { isAdminUser } from "../admins";
import { UserError } from "../errors";
import { BTN, mainMenu } from "../menu";
import { clearMode, getMode, setMusicMode } from "../mode";
import { logOperationalError } from "../operationalErrors";
import { getRedis } from "../rateLimit";
import { downloadTelegramFile } from "../telegramFile";
import {
  invalidateMusicCache,
  recordMusicCacheHit,
  saveMusicCache,
} from "./cache";
import {
  resolveMusicFromMedia,
  resolveMusicFromText,
  type MusicResolution,
} from "./pipeline";
import {
  isSafeHttpUrl,
  MAX_MUSIC_INPUT_BYTES,
  MAX_TELEGRAM_AUDIO_URL_BYTES,
} from "./types";

const HTML = { parse_mode: "HTML" as const };
const STREAM_FALLBACK_TIMEOUT_MS = 25_000;
const LOCK_TTL_SEC = 45;

const localLocks = new Set<number>();

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function musicGuideText() {
  return [
    "🎵 <b>موتور هوشمند موزیک و شزم</b>",
    "",
    "هر کدوم از این ۴ ورودی رو بفرست تا فایل صوتی اصلی (MP3) رو با کیفیت بالا برات پیدا و ارسال کنم:",
    "▫️ <b>نام آهنگ یا خواننده</b> (فارسی، خارجی، بی‌کلام)",
    "▫️ <b>بخشی از متن شعر (Lyrics)</b> که یادته",
    "▫️ <b>ویس (Voice)</b> ضبط شده از محیط یا صدای خودت",
    "▫️ <b>ویدیو</b> (مثلاً کلیپ اینستاگرام، حداکثر ۲۰ مگابایت)",
    "",
    "<i>برای خروج از این بخش «🏠 منوی اصلی» را بزن.</i>",
  ].join("\n");
}

function musicGuideKeyboard() {
  return new InlineKeyboard()
    .text("❌ انصراف", "music:cancel")
    .text("🏠 منوی اصلی", "menu:home");
}

export async function sendMusicGuide(ctx: Context) {
  await ctx.reply(musicGuideText(), {
    ...HTML,
    reply_markup: musicGuideKeyboard(),
  });
}

async function acquireMusicLock(userId: number): Promise<boolean> {
  const redis = getRedis();
  if (redis) {
    try {
      const res = await redis.set(`music:lock:${userId}`, "1", {
        nx: true,
        ex: LOCK_TTL_SEC,
      });
      return res === "OK";
    } catch {
      // Fail-open to local lock if Redis temporarily fails
    }
  }
  if (localLocks.has(userId)) return false;
  localLocks.add(userId);
  return true;
}

async function releaseMusicLock(userId: number) {
  localLocks.delete(userId);
  const redis = getRedis();
  if (redis) {
    await redis.del(`music:lock:${userId}`).catch(() => {});
  }
}

function buildAudioCaption(artist: string, title: string, quality?: string) {
  const displayArtist = artist && artist !== "Unknown Artist" ? `${escapeHtml(artist)} — ` : "";
  const badge = quality ? `\n🎧 کیفیت: <code>${escapeHtml(quality)}</code>` : "";
  return `🎵 <b>${displayArtist}${escapeHtml(title)}</b>${badge}`;
}

function safeAudioFilename(artist: string, title: string) {
  const raw = artist && artist !== "Unknown Artist" ? `${artist} - ${title}` : title;
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${cleaned || "track"}.mp3`;
}

async function streamUrlToTelegramAudio(
  ctx: Context,
  mp3Url: string,
  meta: { title: string; artist: string; durationSec?: number; caption: string; replyToId: number }
) {
  if (!isSafeHttpUrl(mp3Url)) {
    throw new Error("Unsafe MP3 URL");
  }
  const response = await fetch(mp3Url, {
    redirect: "follow",
    signal: AbortSignal.timeout(STREAM_FALLBACK_TIMEOUT_MS),
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
  });
  if (!response.ok || !response.body) {
    throw new Error(`Stream fetch failed (${response.status})`);
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) {
    throw new Error("Upstream returned HTML instead of audio");
  }

  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (contentLength > MAX_TELEGRAM_AUDIO_URL_BYTES) {
    throw new UserError("📦 حجم فایل صوتی بیشتر از سقف ۵۰ مگابایت تلگرام است.");
  }

  const streamFile = new InputFile(
    Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
    safeAudioFilename(meta.artist, meta.title)
  );

  return await ctx.replyWithAudio(streamFile, {
    title: meta.title.slice(0, 64),
    performer: meta.artist !== "Unknown Artist" ? meta.artist.slice(0, 64) : undefined,
    duration: meta.durationSec,
    caption: meta.caption,
    parse_mode: "HTML",
    reply_parameters: { message_id: meta.replyToId },
  });
}

async function deliverMusicResolution(
  ctx: Context,
  resolution: MusicResolution,
  replyToId: number,
  retryFresh?: () => Promise<MusicResolution>
): Promise<{ ok: boolean; errorText?: string; youtubeUrl?: string }> {
  if (resolution.kind === "not-found") {
    if (resolution.reason === "shazam_no_match") {
      return {
        ok: false,
        errorText:
          "🎧 متأسفانه نتوانستم آهنگ را از روی این صدا تشخیص دهم. لطفاً بخش واضح‌تری از آهنگ (حداقل ۵ تا ۱۰ ثانیه) بفرست یا نام/بخشی از متن شعر را بنویس.",
      };
    }
    if (resolution.reason === "mp3_not_found" && resolution.track) {
      const label =
        resolution.track.artist !== "Unknown Artist"
          ? `${escapeHtml(resolution.track.artist)} - ${escapeHtml(resolution.track.title)}`
          : escapeHtml(resolution.track.title);
      return {
        ok: false,
        errorText: `⚠️ آهنگ «<b>${label}</b>» شناسایی شد، اما در حال حاضر لینک مستقیم MP3 از منبع دریافت نشد.`,
        youtubeUrl: resolution.track.youtubeUrl,
      };
    }
    return {
      ok: false,
      errorText:
        "🔎 آهنگی با این مشخصات پیدا نشد. لطفاً نام آهنگ، نام خواننده یا بخش دقیق‌تری از متن شعر را بفرست.",
    };
  }

  if (resolution.kind === "cache-hit") {
    const { entry } = resolution;
    const caption = buildAudioCaption(entry.artist, entry.title);
    try {
      await ctx.replyWithAudio(entry.telegramFileId, {
        title: entry.title.slice(0, 64),
        performer: entry.artist !== "Unknown Artist" ? entry.artist.slice(0, 64) : undefined,
        duration: entry.durationSec ?? undefined,
        caption,
        parse_mode: "HTML",
        reply_parameters: { message_id: replyToId },
      });
      await recordMusicCacheHit(entry.cacheKey);
      return { ok: true };
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 400 && retryFresh) {
        console.warn("stale cached file_id invalidated:", entry.cacheKey);
        await invalidateMusicCache(entry.cacheKey, entry.youtubeId, resolution.rawQuery);
        const fresh = await retryFresh();
        return await deliverMusicResolution(ctx, fresh, replyToId);
      }
      throw err;
    }
  }

  // resolution.kind === "sourced"
  const { track, mp3, rawQuery } = resolution;
  const caption = buildAudioCaption(track.artist, track.title, mp3.qualityLabel);

  let sent;
  try {
    // Pass direct MP3 URL to grammY so Telegram downloads directly (zero Vercel disk/RAM)
    sent = await ctx.replyWithAudio(mp3.mp3Url, {
      title: track.title.slice(0, 64),
      performer: track.artist !== "Unknown Artist" ? track.artist.slice(0, 64) : undefined,
      duration: track.durationSec,
      caption,
      parse_mode: "HTML",
      reply_parameters: { message_id: replyToId },
    });
  } catch (err) {
    if (err instanceof GrammyError && err.error_code === 400) {
      // Fallback: stream directly through HTTP without buffering or saving to disk
      sent = await streamUrlToTelegramAudio(ctx, mp3.mp3Url, {
        title: track.title,
        artist: track.artist,
        durationSec: track.durationSec,
        caption,
        replyToId,
      });
    } else {
      throw err;
    }
  }

  const telegramFileId = sent.audio?.file_id;
  if (telegramFileId) {
    await saveMusicCache(
      {
        cacheKey: track.cacheKey,
        title: track.title,
        artist: track.artist,
        source: mp3.source,
        youtubeId: track.youtubeId ?? null,
        youtubeUrl: track.youtubeUrl ?? null,
        mp3Url: mp3.mp3Url,
        telegramFileId,
        durationSec: sent.audio?.duration ?? track.durationSec ?? null,
        coverUrl: track.coverUrl ?? null,
      },
      rawQuery
    );
  }

  return { ok: true };
}

async function runWithSearchStatus(
  ctx: Context,
  replyToId: number,
  work: () => Promise<{ ok: boolean; errorText?: string; youtubeUrl?: string }>
) {
  const statusMsg = await ctx
    .reply("در حال جستجو... 🎧", {
      reply_parameters: { message_id: replyToId },
    })
    .catch(() => null);

  await ctx.replyWithChatAction("upload_voice").catch(() => {});

  try {
    const outcome = await work();
    if (outcome.ok) {
      if (statusMsg && ctx.chat) {
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
      }
      return;
    }

    const kb = outcome.youtubeUrl
      ? new InlineKeyboard().url("🎬 مشاهده در یوتیوب", outcome.youtubeUrl)
      : undefined;
    const text = outcome.errorText ?? "🔎 نتیجه‌ای پیدا نشد.";

    if (statusMsg && ctx.chat) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, text, {
          ...HTML,
          reply_markup: kb,
        })
        .catch(async () => {
          await ctx.reply(text, { ...HTML, reply_markup: kb });
        });
    } else {
      await ctx.reply(text, { ...HTML, reply_markup: kb });
    }
  } catch (err) {
    const userMessage =
      err instanceof UserError
        ? err.message
        : "⚠️ خطایی در پردازش موزیک رخ داد. لطفاً کمی بعد دوباره امتحان کن.";

    if (!(err instanceof UserError)) {
      console.error("music handler error:", err instanceof Error ? err.message : "unknown");
      await logOperationalError("music.pipeline", err);
    }

    if (statusMsg && ctx.chat) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, userMessage)
        .catch(async () => {
          await ctx.reply(userMessage);
        });
    } else {
      await ctx.reply(userMessage);
    }
  }
}

async function ensureMusicEnabled(ctx: Context): Promise<boolean> {
  const uid = ctx.from?.id;
  if (!uid) return false;
  if ((await isFeatureEnabled("music")) || (await isAdminUser(uid))) return true;
  await ctx.reply("⏸ قابلیت موزیک و شزم موقتاً غیرفعال است.");
  return false;
}

export async function handleMusicText(ctx: Context): Promise<void> {
  const msg = ctx.message;
  const userId = ctx.from?.id;
  if (!msg || !("text" in msg) || !msg.text || !userId) return;

  if (!(await ensureMusicEnabled(ctx))) {
    await clearMode(userId);
    return;
  }

  const query = msg.text.trim();
  if (query.length < 2 || query.length > 400) {
    await ctx.reply("🎵 لطفاً نام آهنگ، خواننده یا بخش کوتاه‌تری از متن شعر (۲ تا ۴۰۰ نویسه) بفرست.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  if (!(await acquireMusicLock(userId))) {
    await ctx.reply("⏳ درخواست قبلی‌ات هنوز در حال جستجو است. چند لحظه صبر کن.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  try {
    await runWithSearchStatus(ctx, msg.message_id, async () => {
      const resolution = await resolveMusicFromText(query);
      return await deliverMusicResolution(ctx, resolution, msg.message_id, () =>
        resolveMusicFromText(query, { bypassCache: true })
      );
    });
  } finally {
    await releaseMusicLock(userId);
  }
}

async function handleMusicMedia(
  ctx: Context,
  file: { fileId: string; fileSize?: number; durationSec?: number; filenameHint: string }
) {
  const msg = ctx.message;
  const userId = ctx.from?.id;
  if (!msg || !userId) return;

  if (!(await ensureMusicEnabled(ctx))) {
    await clearMode(userId);
    return;
  }

  if (file.fileSize !== undefined && file.fileSize > MAX_MUSIC_INPUT_BYTES) {
    await ctx.reply("📦 حجم فایل ویدیو یا صدا نباید بیشتر از ۲۰ مگابایت باشد.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  if (!(await acquireMusicLock(userId))) {
    await ctx.reply("⏳ درخواست قبلی‌ات هنوز در حال جستجو است. چند لحظه صبر کن.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  try {
    await runWithSearchStatus(ctx, msg.message_id, async () => {
      const buffer = await downloadTelegramFile(
        ctx.api,
        file.fileId,
        MAX_MUSIC_INPUT_BYTES,
        25_000
      );
      const resolution = await resolveMusicFromMedia(buffer, {
        durationSec: file.durationSec,
        filenameHint: file.filenameHint,
      });
      return await deliverMusicResolution(ctx, resolution, msg.message_id, () =>
        resolveMusicFromMedia(buffer, {
          durationSec: file.durationSec,
          filenameHint: file.filenameHint,
          bypassCache: true,
        })
      );
    });
  } finally {
    await releaseMusicLock(userId);
  }
}

export function registerMusic(
  bot: Bot,
  options?: { beforeEnter?: (ctx: Context) => Promise<void> }
) {
  const enterMusicMode = async (ctx: Context) => {
    const uid = ctx.from?.id;
    if (!uid) return;
    if (options?.beforeEnter) {
      await options.beforeEnter(ctx).catch(() => {});
    } else {
      await clearMode(uid).catch(() => {});
    }
    await setMusicMode(uid);
    await sendMusicGuide(ctx);
  };

  bot.hears(BTN.music, enterMusicMode);

  bot.callbackQuery("menu:music", async (ctx) => {
    await ctx.answerCallbackQuery();
    await enterMusicMode(ctx);
  });

  bot.callbackQuery("music:cancel", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "لغو شد" });
    await clearMode(ctx.from.id).catch(() => {});
    await ctx.deleteMessage().catch(async () => {
      await ctx.reply("🏠 بازگشت به منوی اصلی.", {
        reply_markup: mainMenu(await isAdminUser(ctx.from.id)),
      });
    });
  });

  bot.on("message:voice", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid || (await getMode(uid)) !== "music") return next();
    const voice = ctx.message.voice;
    await handleMusicMedia(ctx, {
      fileId: voice.file_id,
      fileSize: voice.file_size,
      durationSec: voice.duration,
      filenameHint: "voice.ogg",
    });
  });

  bot.on("message:audio", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid || (await getMode(uid)) !== "music") return next();
    const audio = ctx.message.audio;
    await handleMusicMedia(ctx, {
      fileId: audio.file_id,
      fileSize: audio.file_size,
      durationSec: audio.duration,
      filenameHint: audio.file_name || "audio.mp3",
    });
  });

  bot.on("message:video", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid || (await getMode(uid)) !== "music") return next();
    const video = ctx.message.video;
    await handleMusicMedia(ctx, {
      fileId: video.file_id,
      fileSize: video.file_size,
      durationSec: video.duration,
      filenameHint: video.file_name || "video.mp4",
    });
  });

  bot.on("message:video_note", async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid || (await getMode(uid)) !== "music") return next();
    const note = ctx.message.video_note;
    await handleMusicMedia(ctx, {
      fileId: note.file_id,
      fileSize: note.file_size,
      durationSec: note.duration,
      filenameHint: "videonote.mp4",
    });
  });
}
