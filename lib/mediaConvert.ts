import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import { isFeatureEnabled, sendButtonIntro } from "./adminControls";
import { clearAdminInput, isAdminUser, takePendingSticker } from "./admins";
import { getDb } from "./db";
import { logOperationalError } from "./operationalErrors";
import { downloadTelegramFile } from "./telegramFile";
import { UserError } from "./errors";
import { clearMode, getMode, setMediaMode } from "./mode";
import { BTN, cancelMenu, mainMenu } from "./menu";
import { cache } from "./schema";
import {
  convertMedia,
  conversionExtension,
  MAX_OUTPUT_BYTES,
  MAX_STICKER_BYTES,
  type ConversionKind,
} from "./convert";
import { MediaStatus } from "./mediaStatus";
import {
  claimMediaJob,
  GENERIC_FAILURE,
  releaseMediaJob,
  runVideoNotePipeline,
  STATUS,
} from "./videoNotePipeline";
import { logMediaTiming } from "./mediaTiming";
import { VIDEO_NOTE } from "./videoNote";

const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const CONVERSION_TTL_MS = 10 * 60 * 1000;

type ConversionAction = {
  kind: ConversionKind;
  label: string;
  message: string;
  pack?: boolean;
};

type ConversionState = {
  userId: number;
  fileId: string;
  kind: ConversionKind;
  pack: boolean;
  packName?: string;
  expiresAt: number;
};

const actions = {
  video: [
    { kind: "video-animation", label: "🎞 گیف بساز", message: "🎉 گیفت آماده‌ست!" },
    { kind: "video-sticker", label: "🎟 استیکر بساز", message: "🎉 استیکرت آماده‌ست!" },
    { kind: "video-sticker", label: "➕ اضافه کن به پک", message: "✅ به پکت اضافه شد.", pack: true },
  ],
  photo: [
    { kind: "photo-sticker", label: "🎟 استیکر بساز", message: "🎉 استیکرت آماده‌ست!" },
    { kind: "photo-sticker", label: "➕ اضافه کن به پک", message: "✅ به پکت اضافه شد.", pack: true },
    { kind: "photo-animation", label: "🎞 گیف بساز", message: "🎉 گیفت آماده‌ست!" },
  ],
  animation: [
    { kind: "video-sticker", label: "🎟 استیکر بساز", message: "🎉 استیکرت آماده‌ست!" },
    { kind: "video-sticker", label: "➕ اضافه کن به پک", message: "✅ به پکت اضافه شد.", pack: true },
  ],
  staticSticker: [
    { kind: "sticker-image", label: "🖼 عکسش رو بده", message: "🖼 عکس آماده‌ست!" },
    { kind: "photo-animation", label: "🎞 گیف بساز", message: "🎉 گیفت آماده‌ست!" },
  ],
  videoSticker: [
    { kind: "sticker-animation", label: "🎞 گیف بساز", message: "🎉 گیفت آماده‌ست!" },
  ],
} satisfies Record<string, ConversionAction[]>;

async function createConversion(
  userId: number,
  fileId: string,
  kind: ConversionKind,
  pack = false,
  packName?: string
) {
  const token = randomBytes(12).toString("hex");
  const key = `media_conversion:${token}`;
  const data: ConversionState = {
    userId,
    fileId,
    kind,
    pack,
    packName,
    expiresAt: Date.now() + CONVERSION_TTL_MS,
  };
  await getDb().insert(cache).values({ key, data });
  return token;
}

async function getConversion(token: string, userId: number) {
  const key = `media_conversion:${token}`;
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, key));
  const state = row?.data as ConversionState | undefined;
  if (!state || state.userId !== userId || state.expiresAt <= Date.now()) {
    if (state?.expiresAt && state.expiresAt <= Date.now()) await getDb().delete(cache).where(eq(cache.key, key));
    return null;
  }
  return state;
}

async function takeConversion(token: string, userId: number) {
  const key = `media_conversion:${token}`;
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, key));
  const state = row?.data as ConversionState | undefined;
  if (!state || state.userId !== userId || state.expiresAt <= Date.now()) {
    if (state?.expiresAt && state.expiresAt <= Date.now()) {
      await getDb().delete(cache).where(eq(cache.key, key));
    }
    return null;
  }
  const removed = await getDb().delete(cache).where(eq(cache.key, key)).returning({ key: cache.key });
  return removed.length ? state : null;
}

async function replyWithChoices(
  ctx: Context,
  file: { fileId: string; size?: number },
  choices: ConversionAction[],
  replyToMessageId: number
) {
  if (file.size !== undefined && file.size > MAX_INPUT_BYTES) {
    await ctx.reply("📦 این فایل از ۲۰ مگابایت بیشتره؛ نمی‌تونم دانلودش کنم.", {
      reply_parameters: { message_id: replyToMessageId },
    });
    return;
  }

  const keyboard = new InlineKeyboard();
  const user = ctx.from;
  if (!user) throw new Error("Cannot create media conversion without a Telegram user");
  for (const choice of choices) {
    const token = await createConversion(user.id, file.fileId, choice.kind, choice.pack);
    keyboard.text(choice.label, `c:${token}`).row();
  }
  await ctx.reply("📥 دریافت شد! بگو چی‌ش کنم:", {
    reply_parameters: { message_id: replyToMessageId },
    reply_markup: keyboard,
  });
}

async function handleMediaInput(
  ctx: Context,
  expectedMode: "media_stickers" | "media_video_note",
  file: { fileId: string; size?: number },
  choices: ConversionAction[],
  wrongModeMessage: string,
  replyToMessageId: number
) {
  const user = ctx.from;
  if (!user) return;
  const mode = await getMode(user.id);
  if (mode !== expectedMode) {
    if (mode === "media_stickers" || mode === "media_video_note") {
      await ctx.reply(wrongModeMessage);
    }
    return;
  }
  await clearMode(user.id);
  if (!(await isFeatureEnabled("media")) && !(await isAdminUser(user.id))) {
    await ctx.reply("⏸ این قابلیت فعلاً غیرفعاله.");
    return;
  }
  await replyWithChoices(ctx, file, choices, replyToMessageId);
}

function mediaGuide(mode: "media_stickers" | "media_video_note") {
  return mode === "media_stickers"
    ? {
        text: "🎨 <b>استیکر و گیف بساز</b>\n\nاول 🖼 عکس یا 🎬 ویدیوی کوتاه (۳ تا ۶۰ ثانیه) رو بفرست، بعد انتخاب کن چی‌ش کنم.\n\n<i>هر بار فقط همون فایل پردازش می‌شه؛ برای فایل بعدی دوباره بیا تو این بخش.</i>",
        placeholder: "عکس، ویدیو یا استیکر بفرست 🎨",
      }
    : {
        text: "🎬 <b>ویدیو مسیج بساز</b>\n\nکافیه ویدیوتو بفرستی تا تبدیلش کنم به:\n\n🔹 ویدئو مسیج\n🔹 ویس\n🔹 گیف\n\n<b>⚡ سریع و بدون دردسر!</b>",
        placeholder: "یه ویدیو بفرست 📽️",
      };
}

function outputName(kind: ConversionKind) {
  return `converted${conversionExtension(kind)}`;
}

async function deliver(ctx: Context, path: string, kind: ConversionKind) {
  const file = new InputFile(path, outputName(kind));
  if (kind === "video-voice") {
    await ctx.replyWithVoice(file);
  } else if (kind === "video-animation" || kind === "photo-animation" || kind === "sticker-animation") {
    await ctx.replyWithAnimation(file);
  } else if (kind === "video-sticker" || kind === "photo-sticker") {
    await ctx.replyWithSticker(file);
  } else {
    await ctx.replyWithPhoto(file);
  }
}

function legacyStickerName(userId: number, kind: "static" | "video", botUsername: string) {
  const userHash = createHash("sha256").update(String(userId)).digest("hex").slice(0, 12);
  return `media_${kind === "static" ? "s" : "v"}_${userHash}_by_${botUsername}`;
}

type StickerPack = { name: string; format: "static" | "video"; title: string };

const stickerPackKey = (userId: number) => `sticker-packs:${userId}`;

async function getStickerPacks(ctx: Context, format: "static" | "video") {
  const userId = ctx.from!.id;
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, stickerPackKey(userId)));
  const packs = Array.isArray((row?.data as { packs?: unknown } | undefined)?.packs)
    ? ((row!.data as { packs: StickerPack[] }).packs.filter((pack) =>
        pack && typeof pack.name === "string" && pack.format === format && typeof pack.title === "string"
      ))
    : [];
  const me = await ctx.api.getMe();
  if (me.username) {
    const legacyName = legacyStickerName(userId, format, me.username);
    if (!packs.some((pack) => pack.name === legacyName)) {
      try {
        const legacy = await ctx.api.getStickerSet(legacyName);
        packs.unshift({ name: legacyName, format, title: legacy.title });
      } catch (error) {
        if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
      }
    }
  }
  return packs;
}

async function saveStickerPack(userId: number, pack: StickerPack) {
  const [row] = await getDb().select({ data: cache.data }).from(cache).where(eq(cache.key, stickerPackKey(userId)));
  const existing = Array.isArray((row?.data as { packs?: unknown } | undefined)?.packs)
    ? ((row!.data as { packs: StickerPack[] }).packs.filter((item) => item && typeof item.name === "string"))
    : [];
  const packs = [pack, ...existing.filter((item) => item.name !== pack.name)].slice(0, 30);
  await getDb().insert(cache).values({ key: stickerPackKey(userId), data: { packs } })
    .onConflictDoUpdate({ target: cache.key, set: { data: { packs }, updatedAt: new Date() } });
}

async function addToStickerPack(ctx: Context, path: string, kind: ConversionKind, selectedName?: string) {
  const format: "static" | "video" = kind === "photo-sticker" ? "static" : "video";
  const me = await ctx.api.getMe();
  if (!me.username) throw new Error("Bot username is required to create a sticker set");

  const previous = await getStickerPacks(ctx, format);
  const selected = selectedName ? previous.find((pack) => pack.name === selectedName) : undefined;
  if (selectedName && !selected) throw new UserError("📦 این پک رو پیدا نکردم؛ دوباره انتخاب کن.");
  const userHash = createHash("sha256").update(String(ctx.from!.id)).digest("hex").slice(0, 8);
  const suffix = randomBytes(3).toString("hex");
  const name = selected?.name ?? `user_${userHash}_${format}_${suffix}_by_${me.username}`;
  const title = selected?.title ?? `استیکرهای ${ctx.from!.first_name}`.slice(0, 64);
  const sticker = {
    sticker: new InputFile(path, outputName(kind)),
    format,
    emoji_list: ["🙂"],
  };

  if (selected) {
    await ctx.api.addStickerToSet(ctx.from!.id, name, sticker);
  } else {
    await ctx.api.createNewStickerSet(
      ctx.from!.id,
      name,
      title,
      [sticker]
    );
    await saveStickerPack(ctx.from!.id, { name, format, title });
  }

  return `https://t.me/addstickers/${name}`;
}

async function showPackPicker(ctx: Context, token: string, state: ConversionState) {
  const format: "static" | "video" = state.kind === "photo-sticker" ? "static" : "video";
  const packs = await getStickerPacks(ctx, format);
  const keyboard = new InlineKeyboard().text("➕ پک جدید بساز", `p:${token}:new`).row();
  packs.forEach((pack, index) => {
    keyboard.text(`📦 ${pack.title}`.slice(0, 58), `p:${token}:${index}`).row();
  });
  keyboard.text("✖️ لغو", "media:cancel");
  await ctx.reply(
    packs.length
      ? "📦 کدوم پک؟ یکی از پک‌های خودت رو انتخاب کن یا پک جدید بساز."
      : "📦 هنوز پکی نداری؛ اولین پکت رو می‌سازم.",
    { reply_markup: keyboard }
  );
}

async function processConversion(ctx: Context, state: ConversionState) {
  const action = Object.values(actions).flat().find(
    (item) => item.kind === state.kind && Boolean("pack" in item && item.pack) === state.pack
  );
  let directory: string | null = null;
  try {
    directory = await mkdtemp(join(tmpdir(), "telegram-media-"));
    const inputPath = join(directory, "input");
    const outputPath = join(directory, `output${conversionExtension(state.kind)}`);
    const input = await downloadTelegramFile(ctx.api, state.fileId, MAX_INPUT_BYTES, 30_000);
    await writeFile(inputPath, input, { flag: "wx" });
    const size = await convertMedia(inputPath, outputPath, state.kind);
    if ((state.kind === "video-sticker" || state.kind === "photo-sticker") && size > MAX_STICKER_BYTES) {
      throw new UserError("📦 استیکر باید زیر ۲۵۶ کیلوبایت باشه؛ این فایل انقدر فشرده نشد.\n🎞 یه فایل سبک‌تر بفرست.");
    }
    if (size > MAX_OUTPUT_BYTES) throw new UserError("📦 خروجی بیشتر از ۱۰ مگابایت شد؛\nیه فایل کوتاه‌تر بفرست.");
    if (state.pack) {
      const stickerSetUrl = await addToStickerPack(ctx, outputPath, state.kind, state.packName);
      await ctx.reply(`${action?.message ?? "✅ به پکت اضافه شد."}\n${stickerSetUrl}`, {
        reply_markup: mainMenu(await isAdminUser(ctx.from!.id)),
      });
    } else {
      await deliver(ctx, outputPath, state.kind);
      await ctx.reply(action?.message ?? "✅ آماده شد!", {
        reply_markup: mainMenu(await isAdminUser(ctx.from!.id)),
      });
    }
  } catch (error) {
    if (!(error instanceof UserError)) {
      console.error("media conversion failed:", error instanceof Error ? error.message : "unknown");
      await logOperationalError("media.convert", error);
    }
    await ctx.reply(userFacingError(error));
  } finally {
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch((error) => {
        console.error("media temp cleanup failed:", error instanceof Error ? error.message : "unknown");
      });
    }
  }
}

type VideoNoteRequest = {
  fileId: string;
  chatId: number;
  messageId: number;
  userId: number;
  /** پیام ویدیوی کاربر؛ پیام وضعیت به همان پاسخ می‌دهد */
  replyToMessageId?: number;
};

/**
 * مسیر ویدیو مسیج:
 * - یک پیام وضعیت ساخته می‌شود و همهٔ مراحل همان را ویرایش می‌کنند
 * - پردازش با بودجهٔ زمانی مشخص انجام می‌شود (نه با timeout سرگردان)
 * - قفل پایدار ضدتکرار روی همان پیام
 */
async function processVideoNote(ctx: Context, request: VideoNoteRequest) {
  const startedAt = Date.now();
  const status = new MediaStatus(
    {
      send: async (text) => {
        const message = await ctx.reply(
          text,
          request.replyToMessageId
            ? { reply_parameters: { message_id: request.replyToMessageId, allow_sending_without_reply: true } }
            : undefined
        );
        return message.message_id;
      },
      edit: async (messageId, text) => {
        // از chatId درخواست استفاده می‌کنیم، نه ctx.chat که ممکن است بازنشانی شده باشد
        await ctx.api.editMessageText(request.chatId, messageId, text);
      },
    },
    STATUS.received()
  );

  // قفل اصل کار؛ وبهوک تکراری نباید دو بار تبدیل کند
  const claimed = await claimMediaJob({
    chatId: request.chatId,
    messageId: request.messageId,
    userId: request.userId,
    kind: "video-note",
  });
  if (!claimed) {
    await ctx.reply("⏳ همین فایل همین حالا در حال پردازشه؛ لطفاً صبر کن.");
    return;
  }

  await status.start();
  let succeeded = false;
  try {
    const result = await runVideoNotePipeline(
      {
        fileId: request.fileId,
        chatId: request.chatId,
        messageId: request.messageId,
        userId: request.userId,
      },
      {
        api: ctx.api,
        status: {
          update: (text) => status.update(text),
          finish: (text) => status.finish(text),
        },
        onRetry: (attempt) => status.update(STATUS.retrying(attempt)),
        send: async ({ filePath, thumbnail, lengthSec }) => {
          // منوی اصلی روی همان پیام ویدیو مسیج می‌نشیند تا پیام اضافه‌ای لازم نباشد
          await ctx.replyWithVideoNote(new InputFile(filePath, "video-note.mp4"), {
            length: VIDEO_NOTE.size,
            duration: lengthSec,
            thumbnail: thumbnail ? new InputFile(thumbnail, "thumb.jpg") : undefined,
            reply_markup: mainMenu(await isAdminUser(ctx.from!.id)),
          });
        },
      }
    );

    logMediaTiming({ kind: "video-note", ok: result.ok, totalMs: Date.now() - startedAt, ...result.timing, bytes: result.ok ? result.bytes : undefined, reason: result.ok ? undefined : result.reason });
    if (!result.ok) {
      if (result.reason === "user" || result.reason === "budget" || result.reason === "telegram") {
        // پیام‌ها امن و کنترل‌شده‌اند (UserError / متن مخصوص Bot API)
        await status.finish(result.message);
        return;
      }
      console.error("video note conversion failed:", result.message, result.reason);
      await logOperationalError("media.video_note", new Error(result.message));
      await status.finish(GENERIC_FAILURE);
      return;
    }

    succeeded = true;
    await status.finish(STATUS.done(result.bytes));
  } catch (error) {
    console.error("video note handler error:", error instanceof Error ? error.message : "unknown");
    await logOperationalError("media.video_note", error);
    await status.finish(GENERIC_FAILURE);
  } finally {
    await releaseMediaJob({
      chatId: request.chatId,
      messageId: request.messageId,
      status: succeeded ? "done" : "failed",
      durationMs: Date.now() - startedAt,
    });
  }
}

function userFacingError(error: unknown) {
  if (error instanceof UserError) return error.message;
  if (error instanceof GrammyError) {
    if (error.error_code === 413) return "📦 خروجی از حد مجاز تلگرام بزرگ‌تر شد.";
    if (error.error_code === 400) return "🚫 تلگرام این فایل رو نپذیرفت؛ یه فایل دیگه رو امتحان کن.";
  }
  return "😕 تبدیل انجام نشد. یه بار دیگه با فایل دیگری امتحان کن.";
}

export function registerMediaConvert(bot: Bot) {
  const startMediaMode = async (
    ctx: Context,
    mode: "media_stickers" | "media_video_note"
  ) => {
    const uid = ctx.from!.id;
    await Promise.all([takePendingSticker(uid), clearAdminInput(uid)]).catch(() => {});
    await setMediaMode(uid, mode);
    const selectedGuide = mediaGuide(mode);
    const markup = cancelMenu(selectedGuide.placeholder);
    if (await sendButtonIntro(ctx, mode === "media_stickers" ? "media_stickers" : "media_video_note", markup)) return;
    await ctx.reply(selectedGuide.text, {
      parse_mode: "HTML",
      reply_markup: markup,
    });
  };

  bot.callbackQuery("menu:media:stickers", async (ctx) => {
    await ctx.answerCallbackQuery();
    await startMediaMode(ctx, "media_stickers");
  });
  bot.callbackQuery("menu:media:video_note", async (ctx) => {
    await ctx.answerCallbackQuery();
    await startMediaMode(ctx, "media_video_note");
  });
  bot.hears(BTN.mediaStickers, (ctx) => startMediaMode(ctx, "media_stickers"));
  bot.hears(BTN.mediaVideoNote, (ctx) => startMediaMode(ctx, "media_video_note"));

  bot.callbackQuery("media:cancel", async (ctx) => {
    await ctx.answerCallbackQuery();
    await clearMode(ctx.from.id);
    await ctx.deleteMessage();
  });

  bot.on("message:video", async (ctx) => {
    const video = ctx.message.video;
    const mode = await getMode(ctx.from.id);
    if (mode === "media_video_note") {
      await handleMediaInput(
        ctx,
        "media_video_note",
        { fileId: video.file_id, size: video.file_size },
        [
          { kind: "video-note", label: "🔹 ویدئو مسیج", message: "📽️ ویدیو مسیجت آماده‌ست!" },
          { kind: "video-voice", label: "🔹 ویس", message: "🎙 ویست آماده‌ست!" },
          { kind: "video-animation", label: "🔹 گیف", message: "🎉 گیفت آماده‌ست!" },
        ],
        "",
        ctx.message.message_id
      );
    } else if (mode === "media_stickers") {
      await handleMediaInput(
        ctx,
        "media_stickers",
        { fileId: video.file_id, size: video.file_size },
        actions.video,
        "",
        ctx.message.message_id
      );
    }
  });

  bot.on("message:video_note", async (ctx, next) => {
    const mode = await getMode(ctx.from.id);
    if (mode === "media_stickers" || mode === "media_video_note") {
      await ctx.reply("❗️ این فرمت برای تبدیل مناسب نیست؛\n🎬 خود ویدیو رو بفرست، نه پیام ویدیویی.");
      return;
    }
    await next();
  });

  bot.on("message:animation", async (ctx) => {
    const animation = ctx.message.animation;
    await handleMediaInput(
      ctx,
      "media_stickers",
      { fileId: animation.file_id, size: animation.file_size },
      actions.animation,
      `🎨 برای گیف کردن، اول ${BTN.mediaStickers} رو بزن`,
      ctx.message.message_id
    );
  });

  bot.on("message:photo", async (ctx) => {
    const photo = ctx.message.photo.at(-1);
    if (!photo) return;
    await handleMediaInput(
      ctx,
      "media_stickers",
      { fileId: photo.file_id, size: photo.file_size },
      actions.photo,
      `🖼 برای استیکر کردن عکس، اول ${BTN.mediaStickers} رو بزن`,
      ctx.message.message_id
    );
  });

  bot.on("message:sticker", async (ctx) => {
    const sticker = ctx.message.sticker;
    const mode = await getMode(ctx.from.id);
    if (mode !== "media_stickers") {
      if (mode === "media_video_note") {
        await ctx.reply(`🎨 این تبدیل تو ${BTN.mediaStickers} انجام می‌شه؛\nاول اون رو بزن.`);
      }
      return;
    }
    if (sticker.is_animated && !sticker.is_video) {
      await ctx.reply("🎞 استیکرهای متحرک TGS رو فعلاً نمی‌تونم تبدیل کنم.", {
        reply_parameters: { message_id: ctx.message.message_id },
      });
      return;
    }
    const choices = sticker.is_video ? actions.videoSticker : actions.staticSticker;
    await handleMediaInput(
      ctx,
      "media_stickers",
      { fileId: sticker.file_id, size: sticker.file_size },
      choices,
      "",
      ctx.message.message_id
    );
  });

  bot.callbackQuery(/^c:(\w+)$/, async (ctx) => {
    const token = ctx.match[1];
    const userId = ctx.from.id;
    // پیام دکمه‌ها را قبل از هر await برمی‌داریم (Context ممکن است بعد از پاسخ دست‌کاری شود)
    const sourceMessage = ctx.callbackQuery?.message;
    const sourceChat = sourceMessage && "chat" in sourceMessage ? sourceMessage.chat.id : undefined;

    // پاسخ فوری به Callback Query: تلگرام نباید منتظر دانلود/تبدیل بماند
    await ctx.answerCallbackQuery({ text: "⏳ شروع شد…" }).catch(() => {});

    const preview = await getConversion(token, userId);
    if (!preview) {
      await ctx
        .editMessageText("⌛️ این گزینه مهلتش تموم شده؛ ویدیو رو دوباره بفرست.")
        .catch(() => {});
      return;
    }
    if (preview.pack && !preview.packName) {
      await showPackPicker(ctx, token, preview);
      return;
    }
    const state = await takeConversion(token, userId);
    if (!state) {
      await ctx.editMessageText("⌛️ این گزینه مهلتش تموم شده؛ ویدیو رو دوباره بفرست.").catch(() => {});
      return;
    }

    if (state.kind === "video-note" && sourceMessage && sourceChat !== undefined) {
      // دکمه‌ها دیگر لازم نیستند؛ پیام وضعیت جای آن‌ها را می‌گیرد
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      await processVideoNote(ctx, {
        fileId: state.fileId,
        chatId: sourceChat,
        messageId: sourceMessage.message_id,
        userId,
        replyToMessageId: sourceMessage.message_id,
      });
      return;
    }

    await processConversion(ctx, state);
  });

  bot.callbackQuery(/^p:(\w+):(new|\d+)$/, async (ctx) => {
    const token = ctx.match[1];
    const preview = await getConversion(token, ctx.from.id);
    if (!preview?.pack) {
      await ctx.answerCallbackQuery({ text: "⌛️ این انتخاب منقضی شده.", show_alert: true });
      return;
    }
    const format: "static" | "video" = preview.kind === "photo-sticker" ? "static" : "video";
    const packs = await getStickerPacks(ctx, format);
    const choice = ctx.match[2];
    const selected = choice === "new" ? undefined : packs[Number(choice)];
    if (choice !== "new" && !selected) {
      await ctx.answerCallbackQuery({ text: "📦 این پک دیگه نیست.", show_alert: true });
      return;
    }
    const state = await takeConversion(token, ctx.from.id);
    if (!state) {
      await ctx.answerCallbackQuery({ text: "⌛️ این انتخاب منقضی شده.", show_alert: true });
      return;
    }
    state.packName = selected?.name;
    await ctx.answerCallbackQuery({ text: "⏳ شروع شد…" }).catch(() => {});
    await processConversion(ctx, state);
  });

  bot.callbackQuery(/^c:/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "❓ این گزینه دیگه کار نمی‌کنه.", show_alert: true });
  });
}
