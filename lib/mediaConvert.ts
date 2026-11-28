import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import { isFeatureEnabled } from "./adminControls";
import { clearAdminInput, isAdminUser, takePendingSticker } from "./admins";
import { getDb } from "./db";
import { logOperationalError } from "./operationalErrors";
import { downloadTelegramFile } from "./telegramFile";
import { UserError } from "./errors";
import { clearMode, getMode, setMediaMode } from "./mode";
import { BTN } from "./menu";
import { cache } from "./schema";
import {
  convertMedia,
  conversionExtension,
  MAX_OUTPUT_BYTES,
  MAX_STICKER_BYTES,
  type ConversionKind,
} from "./convert";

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
    { kind: "video-animation", label: "🎞 تبدیل به گیف", message: "گیف آماده شد." },
    { kind: "video-sticker", label: "🎟 تبدیل به استیکر", message: "استیکر آماده شد." },
    { kind: "video-sticker", label: "➕ افزودن به پک", message: "استیکر به پک اضافه شد.", pack: true },
  ],
  photo: [
    { kind: "photo-sticker", label: "🎟 تبدیل به استیکر", message: "استیکر آماده شد." },
    { kind: "photo-sticker", label: "➕ افزودن به پک", message: "استیکر به پک اضافه شد.", pack: true },
    { kind: "photo-animation", label: "🎞 تبدیل به گیف", message: "گیف آماده شد." },
  ],
  animation: [
    { kind: "video-sticker", label: "🎟 تبدیل به استیکر", message: "استیکر آماده شد." },
    { kind: "video-sticker", label: "➕ افزودن به پک", message: "استیکر به پک اضافه شد.", pack: true },
  ],
  staticSticker: [
    { kind: "sticker-image", label: "🖼 تبدیل به تصویر", message: "تصویر آماده شد." },
    { kind: "photo-animation", label: "🎞 تبدیل به گیف", message: "گیف آماده شد." },
  ],
  videoSticker: [
    { kind: "sticker-animation", label: "🎞 تبدیل به گیف", message: "گیف آماده شد." },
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
    await ctx.reply("📦 فایل از سقف دانلود ۲۰ مگابایت تلگرام بیشتر است.", {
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
  await ctx.reply("رسانه دریافت شد؛ نوع تبدیل را انتخاب کن:", {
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
    await ctx.reply("⏸ این قابلیت موقتاً غیرفعال است.");
    return;
  }
  await replyWithChoices(ctx, file, choices, replyToMessageId);
}

function mediaGuide(mode: "media_stickers" | "media_video_note") {
  const keyboard = new InlineKeyboard()
    .text("لغو", "media:cancel")
    .text("🏠 منوی اصلی", "menu:home");
  return mode === "media_stickers"
    ? {
        text: "🎨 <b>استیکر و گیف</b>\nرسانه‌ات را بفرست تا گزینه‌های تبدیل را ببینی. فقط همین رسانه پردازش می‌شود؛ برای رسانهٔ بعدی دوباره وارد این بخش شو.",
        keyboard,
      }
    : {
        text: "<b>🎬کافیه ویدیوت رو ارسال کنی برام</b>\n\nتا تبدیلش کنم به:\n<blockquote>🔹ویدئو مسیج\n🔹ویس\n🔹گیف</blockquote>\n\n<b>⚡ سریع و بدون دردسر!</b>",
        keyboard,
      };
}

function outputName(kind: ConversionKind) {
  return `converted${conversionExtension(kind)}`;
}

async function deliver(ctx: Context, path: string, kind: ConversionKind) {
  const file = new InputFile(path, outputName(kind));
  if (kind === "video-note") {
    await ctx.replyWithVideoNote(file, { length: 640 });
  } else if (kind === "video-voice") {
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
  if (selectedName && !selected) throw new UserError("پک انتخاب‌شده پیدا نشد؛ دوباره تلاش کن.");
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
  const keyboard = new InlineKeyboard().text("➕ ساخت پک جدید", `p:${token}:new`).row();
  packs.forEach((pack, index) => {
    keyboard.text(`📦 ${pack.title}`.slice(0, 58), `p:${token}:${index}`).row();
  });
  keyboard.text("❌ لغو", "media:cancel");
  await ctx.reply(
    packs.length
      ? "📦 استیکر را به کدام پک اضافه کنم؟ می‌توانی یک پک قبلی را انتخاب کنی یا پک جدید بسازی."
      : "📦 هنوز پکی نداری؛ اولین پک را برای خودت می‌سازم.",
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
      throw new UserError("استیکر خروجی باید کمتر از ۲۵۶ کیلوبایت باشد؛ این رسانه قابل فشرده‌سازی کافی نبود.");
    }
    if (size > MAX_OUTPUT_BYTES) throw new UserError("فایل خروجی بیش از سقف ۱۰ مگابایت است.");
    if (state.pack) {
      const stickerSetUrl = await addToStickerPack(ctx, outputPath, state.kind, state.packName);
      await ctx.reply(`${action?.message ?? "استیکر به پک اضافه شد."}\n${stickerSetUrl}`);
    } else {
      await deliver(ctx, outputPath, state.kind);
      await ctx.reply(action?.message ?? "✅ تبدیل کامل شد.");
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

function userFacingError(error: unknown) {
  if (error instanceof UserError) return error.message;
  if (error instanceof GrammyError) {
    if (error.error_code === 413) return "📦 فایل برای ارسال از حد مجاز تلگرام بزرگ‌تر است.";
    if (error.error_code === 400) return "این قالب یا مشخصات فایل را تلگرام نپذیرفت؛ فایل دیگری را امتحان کن.";
  }
  return "⚠️ تبدیل رسانه انجام نشد. فایل را بررسی کن و دوباره تلاش کن.";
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
    await ctx.reply(selectedGuide.text, {
      parse_mode: "HTML",
      reply_markup: selectedGuide.keyboard,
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
          { kind: "video-note", label: "🔹 ویدئو مسیج", message: "ویدئو مسیج آماده شد." },
          { kind: "video-voice", label: "🔹 ویس", message: "ویس آماده شد." },
          { kind: "video-animation", label: "🔹 گیف", message: "گیف آماده شد." },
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

  bot.on("message:video_note", async (ctx) => {
    const mode = await getMode(ctx.from.id);
    if (mode === "media_stickers" || mode === "media_video_note") {
      await ctx.reply("برای تبدیل، یک ویدیو معمولی بفرست؛ پیام ویدیویی ورودی پشتیبانی نمی‌شود.");
    }
  });

  bot.on("message:animation", async (ctx) => {
    const animation = ctx.message.animation;
    await handleMediaInput(
      ctx,
      "media_stickers",
      { fileId: animation.file_id, size: animation.file_size },
      actions.animation,
      "برای تبدیل GIF، از منوی «استیکر و گیف» وارد شو.",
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
      "برای تبدیل عکس، از منوی «استیکر و گیف» وارد شو.",
      ctx.message.message_id
    );
  });

  bot.on("message:sticker", async (ctx) => {
    const sticker = ctx.message.sticker;
    const mode = await getMode(ctx.from.id);
    if (mode !== "media_stickers") {
      if (mode === "media_video_note") {
        await ctx.reply("برای این تبدیل، از منوی «استیکر و گیف» وارد شو.");
      }
      return;
    }
    if (sticker.is_animated && !sticker.is_video) {
      await ctx.reply("استیکرهای TGS فعلاً پشتیبانی نمی‌شوند.", {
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
    const preview = await getConversion(token, ctx.from.id);
    if (!preview) {
      await ctx.answerCallbackQuery({ text: "این گزینه منقضی یا قبلاً استفاده شده است.", show_alert: true });
      return;
    }
    if (preview.pack && !preview.packName) {
      await ctx.answerCallbackQuery();
      await showPackPicker(ctx, token, preview);
      return;
    }
    const state = await takeConversion(token, ctx.from.id);
    if (!state) {
      await ctx.answerCallbackQuery({ text: "این گزینه منقضی یا قبلاً استفاده شده است.", show_alert: true });
      return;
    }
    await ctx.answerCallbackQuery({ text: "در حال تبدیل رسانه…" });
    await processConversion(ctx, state);
  });

  bot.callbackQuery(/^p:(\w+):(new|\d+)$/, async (ctx) => {
    const token = ctx.match[1];
    const preview = await getConversion(token, ctx.from.id);
    if (!preview?.pack) {
      await ctx.answerCallbackQuery({ text: "این انتخاب منقضی شده است.", show_alert: true });
      return;
    }
    const format: "static" | "video" = preview.kind === "photo-sticker" ? "static" : "video";
    const packs = await getStickerPacks(ctx, format);
    const choice = ctx.match[2];
    const selected = choice === "new" ? undefined : packs[Number(choice)];
    if (choice !== "new" && !selected) {
      await ctx.answerCallbackQuery({ text: "پک انتخاب‌شده دیگر موجود نیست.", show_alert: true });
      return;
    }
    const state = await takeConversion(token, ctx.from.id);
    if (!state) {
      await ctx.answerCallbackQuery({ text: "این انتخاب منقضی شده است.", show_alert: true });
      return;
    }
    state.packName = selected?.name;
    await ctx.answerCallbackQuery({ text: "در حال تبدیل رسانه…" });
    await processConversion(ctx, state);
  });

  bot.callbackQuery(/^c:/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "گزینهٔ تبدیل نامعتبر است.", show_alert: true });
  });
}
