import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import { isFeatureEnabled, sendButtonIntro } from "../adminControls";
import { isAdminUser } from "../admins";
import { UserError } from "../errors";
import { prepareTelegramVideoMetadata } from "../telegramVideoMetadata";
import { BTN, cancelMenu, downloaderMenu, mainMenu } from "../menu";
import { clearMode, getMode, setDownloaderMode } from "../mode";
import { logOperationalError } from "../operationalErrors";
import { getRedis } from "../rateLimit";
import {
  invalidateDownloaderCache,
  recordDownloaderCacheHit,
  saveDownloaderCache,
} from "./cache";
import {
  cacheEntryFromResolved,
  downloadFirstAvailable,
  resolveDownloaderFromText,
  type DownloadedMedia,
} from "./pipeline";
import {
  MAX_DOWNLOADER_CAPTION_CHARS,
  MAX_DOWNLOADER_TEXT_CHARS,
  parseDownloaderLink,
  type CachedDownloaderEntry,
  type DownloaderResolution,
  type DownloadedCacheItem,
  type ResolvedDownloaderMedia,
} from "./types";

const HTML = { parse_mode: "HTML" as const };
const LOCK_TTL_SEC = 120;
const localLocks = new Set<number>();

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function downloaderGuideText() {
  return [
    "📥 <b>دانلود ویدیوی اینستاگرام و تیک‌تاک</b>",
    "",
    "لینک رو برام بفرست تا خودِ ویدیو رو برات بفرستم:",
    "",
    "📸 <b>اینستاگرام</b>",
    "▫️ پست ویدیویی یا ریلز: <code>instagram.com/reel/...</code>",
    "",
    "🎵 <b>تیک‌تاک</b>",
    "▫️ لینک ویدیو: <code>tiktok.com/@user/video/...</code>",
    "▫️ لینک کوتاه: <code>vt.tiktok.com/...</code>",
    "",
    "برای خروج، دکمهٔ «✖️ لغو» رو بزن.",
  ].join("\n");
}

export async function sendDownloaderGuide(ctx: Context) {
  await ctx.reply(downloaderGuideText(), {
    ...HTML,
    reply_markup: downloaderMenu(),
  });
}

async function acquireDownloaderLock(userId: number): Promise<boolean> {
  const redis = getRedis();
  if (redis) {
    try {
      const res = await redis.set(`social:lock:${userId}`, "1", {
        nx: true,
        ex: LOCK_TTL_SEC,
      });
      return res === "OK";
    } catch {
      // در صورت خطای Redis به قفل محلی برمی‌گردیم
    }
  }
  if (localLocks.has(userId)) return false;
  localLocks.add(userId);
  return true;
}

async function releaseDownloaderLock(userId: number) {
  localLocks.delete(userId);
  const redis = getRedis();
  if (redis) await redis.del(`social:lock:${userId}`).catch(() => {});
}

async function ensureDownloaderEnabled(ctx: Context): Promise<boolean> {
  const uid = ctx.from?.id;
  if (!uid) return false;
  if ((await isFeatureEnabled("downloader")) || (await isAdminUser(uid))) return true;
  await ctx.reply("⏸ بخش دانلودر فعلاً غیرفعاله.", { reply_markup: mainMenu(false) });
  return false;
}

const OUTCOME_TEXT = {
  story: "📸 دانلود استوری پشتیبانی نمی‌شه.\nلینک یه پست یا ریلز عمومی رو بفرست.",
  live: "🔴 دانلود پخش زنده پشتیبانی نمی‌شه.\nلینک یه ویدیوی ضبط‌شده رو بفرست.",
  profile: "👤 این لینک صفحهٔ پروفایله، نه یه پست.\nلینک مستقیم پست، ریلز یا ویدیو رو بفرست.",
  unknown: "🤔 این نوع لینک رو نمی‌تونم باز کنم.\nلینک پست، ریلز یا ویدیو رو بفرست.",
  invalid_link:
    "🔗 لینک درست نیست یا شناسهٔ پست پیدا نشد.\nلینک کامل پست/ریلز/ویدیو رو از خود اپ کپی کن و بفرست.",
  media_not_found:
    "🔒 این پست رو نتونستم بگیرم.\nاحتمالاً پیج خصوصه، پست حذف شده، یا محدودیت سنی/کشوری داره.",
  timeout: "⏱ گرفتن این ویدیو کمی طول کشید و کامل نشد.\nیه بار دیگه امتحان کن.",
  too_large: "📦 حجم این ویدیو از سقف تلگرام (۵۰ مگابایت) بیشتره و نمی‌تونم بفرستمش.",
} as const;

function resultTitle(media: { platform: string; authorHandle?: string; caption?: string }) {
  const platformLabel = media.platform === "instagram" ? "اینستاگرام" : "تیک‌تاک";
  const author = media.authorHandle ? `@${media.authorHandle}` : null;
  const caption = media.caption?.trim();
  const head = author ? `<b>${escapeHtml(author)}</b> · ${platformLabel}` : `<b>${platformLabel}</b>`;
  if (!caption) return head;
  const room = Math.max(0, MAX_DOWNLOADER_CAPTION_CHARS - head.length - 4);
  const clipped = caption.length > room ? `${caption.slice(0, Math.max(0, room - 1))}…` : caption;
  return `${head}\n${escapeHtml(clipped)}`;
}

// ────────────────────────────────────────────────
// تحویل فایل از کش (file_id تلگرام)
// ────────────────────────────────────────────────

async function sendCachedItems(
  ctx: Context,
  entry: CachedDownloaderEntry,
  replyToId?: number
): Promise<void> {
  const caption = entry.caption
    ? resultTitle({
        platform: entry.platform,
        authorHandle: entry.author ?? undefined,
        caption: entry.caption,
      }).slice(0, MAX_DOWNLOADER_CAPTION_CHARS)
    : undefined;

  const items = entry.items.slice(0, 10);
  if (items.length === 1) {
    const item = items[0];
    const reply_parameters = replyToId ? { message_id: replyToId } : undefined;
    if (item.type === "video") {
      // Telegram already knows canonical metadata for its own file_id; do not
      // override it with possibly stale provider/cache dimensions or duration.
      await ctx.replyWithVideo(item.fileId, {
        caption,
        parse_mode: "HTML",
        supports_streaming: true,
        reply_parameters,
      });
    } else {
      await ctx.replyWithPhoto(item.fileId, {
        caption,
        parse_mode: "HTML",
        reply_parameters,
      });
    }
    return;
  }

  // چند آیتم: پیام‌های جدا (file_id قابل استفاده در sendMediaGroup به شکل string نیست)
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const itemCaption = i === 0 ? caption : undefined;
    if (item.type === "video") {
      await ctx.replyWithVideo(item.fileId, {
        caption: itemCaption,
        parse_mode: "HTML",
        supports_streaming: true,
        reply_parameters: i === 0 ? (replyToId ? { message_id: replyToId } : undefined) : undefined,
      });
    } else {
      await ctx.replyWithPhoto(item.fileId, {
        caption: itemCaption,
        parse_mode: "HTML",
        reply_parameters: i === 0 ? (replyToId ? { message_id: replyToId } : undefined) : undefined,
      });
    }
  }
}

// ────────────────────────────────────────────────
// تحویل رسانهٔ تازه‌دانلودشده + ثبت کش
// ────────────────────────────────────────────────

async function sendFreshMedia(
  ctx: Context,
  media: ResolvedDownloaderMedia,
  downloads: DownloadedMedia[],
  replyToId?: number
): Promise<CachedDownloaderEntry> {
  const cachedItems: DownloadedCacheItem[] = [];
  const caption = resultTitle(media);
  const ext = (mime: string, type: "video" | "photo") => {
    if (type === "photo") return mime.includes("png") ? "png" : "jpg";
    return mime.includes("webm") ? "webm" : "mp4";
  };

  for (let i = 0; i < downloads.length; i++) {
    const { item, buffer, contentType } = downloads[i];
    const isFirst = i === 0;
    const fileExt = ext(contentType, item.type);
    const filename =
      item.type === "video"
        ? `${media.platform}-${media.mediaId}${downloads.length > 1 ? `-${i + 1}` : ""}.${fileExt}`
        : `${media.platform}-${media.mediaId}-${i + 1}.${fileExt}`;

    const file = new InputFile(buffer, filename);
    const common = {
      caption: isFirst ? caption : undefined,
      parse_mode: "HTML" as const,
      reply_parameters: isFirst && replyToId ? { message_id: replyToId } : undefined,
    };

    if (item.type === "video") {
      // Provider metadata may describe a different rendition or be absent. Probe
      // the exact buffer sent to Telegram and omit invalid fields instead.
      const videoMetadata = await prepareTelegramVideoMetadata(buffer);
      const sent = await ctx.replyWithVideo(file, {
        ...common,
        supports_streaming: true,
        width: videoMetadata.width,
        height: videoMetadata.height,
        duration: videoMetadata.duration,
        thumbnail: videoMetadata.thumbnail
          ? new InputFile(videoMetadata.thumbnail, "video-thumbnail.jpg")
          : undefined,
      });
      if (sent.video?.file_id) {
        cachedItems.push({
          type: "video",
          fileId: sent.video.file_id,
          width: videoMetadata.width ?? sent.video.width,
          height: videoMetadata.height ?? sent.video.height,
        });
      }
    } else {
      const sent = await ctx.replyWithPhoto(file, common);
      const fileId = sent.photo?.[sent.photo.length - 1]?.file_id;
      if (fileId) {
        cachedItems.push({
          type: "photo",
          fileId,
          width: sent.photo?.[sent.photo.length - 1]?.width,
          height: sent.photo?.[sent.photo.length - 1]?.height,
        });
      }
    }
  }

  return cacheEntryFromResolved(media, cachedItems);
}

/** تلاش برای دانلود با کاندیدهای اصلی و سپس fallbackها */
async function tryDownloadAll(media: ResolvedDownloaderMedia): Promise<DownloadedMedia[]> {
  const primary = [...media.items];
  try {
    return await downloadFirstAvailable(primary);
  } catch (err) {
    if (err instanceof UserError) throw err;
  }
  if (media.fallbacks.length) {
    return await downloadFirstAvailable(media.fallbacks, { maxItems: media.items.length });
  }
  throw new Error("all media candidates failed");
}

async function deliverResolution(
  ctx: Context,
  resolution: DownloaderResolution,
  replyToId: number,
  retryFresh?: () => Promise<DownloaderResolution>
): Promise<{ ok: boolean; errorText?: string }> {
  if (resolution.kind === "unsupported") {
    return { ok: false, errorText: OUTCOME_TEXT[resolution.reason] };
  }

  if (resolution.kind === "not-found") {
    if (resolution.reason === "timeout") return { ok: false, errorText: OUTCOME_TEXT.timeout };
    if (resolution.reason === "too_large") return { ok: false, errorText: OUTCOME_TEXT.too_large };
    if (resolution.reason === "invalid_link") {
      return { ok: false, errorText: OUTCOME_TEXT.invalid_link };
    }
    return { ok: false, errorText: OUTCOME_TEXT.media_not_found };
  }

  if (resolution.kind === "cache-hit") {
    try {
      await sendCachedItems(ctx, resolution.entry, replyToId);
      await recordDownloaderCacheHit(resolution.entry.cacheKey).catch(() => {});
      return { ok: true };
    } catch (err) {
      // file_id کهنه شده (فایل از سرور تلگرام پاک شده): کش باطل و یک بار تازه می‌گیریم
      if (err instanceof GrammyError) {
        await invalidateDownloaderCache(
          resolution.entry.cacheKey,
          resolution.rawQuery
        ).catch(() => {});
        if (retryFresh) {
          const fresh = await retryFresh();
          return await deliverResolution(ctx, fresh, replyToId);
        }
      }
      throw err;
    }
  }

  // resolved
  const media = resolution.media;
  await ctx.replyWithChatAction("upload_video").catch(() => {});

  let downloads: DownloadedMedia[];
  try {
    downloads = await tryDownloadAll(media);
  } catch (err) {
    if (err instanceof UserError) return { ok: false, errorText: err.message };
    throw err;
  }

  const entry = await sendFreshMedia(ctx, media, downloads, replyToId);
  if (entry.items.length > 0) {
    await saveDownloaderCache(entry, resolution.rawQuery).catch(() => {});
  }
  return { ok: true };
}

async function runWithDownloaderStatus(
  ctx: Context,
  replyToId: number,
  work: () => Promise<{ ok: boolean; errorText?: string }>
) {
  const statusMsg = await ctx
    .reply("📥 دارم ویدیو رو می‌گیرم…", { reply_parameters: { message_id: replyToId } })
    .catch(() => null);

  await ctx.replyWithChatAction("upload_video").catch(() => {});

  try {
    const outcome = await work();
    if (outcome.ok) {
      if (statusMsg && ctx.chat) {
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
      }
      return;
    }
    const text = outcome.errorText ?? "🤔 چیزی پیدا نشد.";
    if (statusMsg && ctx.chat) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, text, HTML)
        .catch(async () => {
          await ctx.reply(text, { ...HTML, reply_markup: downloaderMenu() });
        });
    } else {
      await ctx.reply(text, { ...HTML, reply_markup: downloaderMenu() });
    }
  } catch (err) {
    const isUserError = err instanceof UserError;
    if (!isUserError) {
      console.error(
        "downloader error:",
        err instanceof Error ? err.message : "unknown"
      );
      await logOperationalError("downloader.deliver", err).catch(() => {});
    }
    const text = isUserError
      ? (err as UserError).message
      : "😕 دانلود این ویدیو انجام نشد.\nیه بار دیگه یا با لینک دیگه‌ای امتحان کن.";
    if (statusMsg && ctx.chat) {
      await ctx.api
        .editMessageText(ctx.chat.id, statusMsg.message_id, text, HTML)
        .catch(async () => {
          await ctx.reply(text, { ...HTML, reply_markup: downloaderMenu() });
        });
    } else {
      await ctx.reply(text, { ...HTML, reply_markup: downloaderMenu() });
    }
  }
}

/** ورودی متنی بخش دانلودر */
export async function handleDownloaderText(ctx: Context): Promise<void> {
  const msg = ctx.message;
  const userId = ctx.from?.id;
  if (!msg || !("text" in msg) || !msg.text || !userId) return;

  if (!(await ensureDownloaderEnabled(ctx))) {
    await clearMode(userId).catch(() => {});
    return;
  }

  const query = msg.text.trim();
  if (query.length < 5 || query.length > MAX_DOWNLOADER_TEXT_CHARS) {
    await ctx.reply(
      "📥 لینک اینستاگرام یا تیک‌تاک رو بفرست.\nبرای خروج، «✖️ لغو» رو بزن.",
      { reply_parameters: { message_id: msg.message_id } }
    );
    return;
  }

  const link = parseDownloaderLink(query);
  if (!link) {
    await ctx.reply(
      "🔗 این لینک اینستاگرام یا تیک‌تاک نیست.\nلینک پست/ریلز اینستاگرام یا ویدیوی تیک‌تاک رو بفرست.",
      { ...HTML, reply_parameters: { message_id: msg.message_id } }
    );
    return;
  }

  if (!(await acquireDownloaderLock(userId))) {
    await ctx.reply("⏳ دانلود قبلیت هنوز تموم نشده؛\nچند لحظه صبر کن.", {
      reply_parameters: { message_id: msg.message_id },
    });
    return;
  }

  try {
    await runWithDownloaderStatus(ctx, msg.message_id, async () => {
      const resolution = await resolveDownloaderFromText(query);
      return await deliverResolution(ctx, resolution, msg.message_id, () =>
        resolveDownloaderFromText(query, { bypassCache: true })
      );
    });
  } finally {
    await releaseDownloaderLock(userId);
  }
}

/** برای ورودی لینک از هر جای دیگر (حالت موزیک/حالت عادی) */
export function shouldRouteToDownloader(text: string): boolean {
  const link = parseDownloaderLink(text);
  return Boolean(link && link.kind !== "unsupported_downloader");
}

export function registerDownloader(
  bot: Bot,
  options?: { beforeEnter?: (ctx: Context) => Promise<void> }
) {
  const enterDownloaderMode = async (ctx: Context) => {
    const uid = ctx.from?.id;
    if (!uid) return;
    if (options?.beforeEnter) {
      await options.beforeEnter(ctx).catch(() => {});
    } else {
      await clearMode(uid).catch(() => {});
    }
    if (!(await ensureDownloaderEnabled(ctx))) return;
    await setDownloaderMode(uid);
    if (
      await sendButtonIntro(
        ctx,
        "downloader",
        downloaderMenu("لینک اینستاگرام یا تیک‌تاک بفرست 📥")
      )
    ) {
      return;
    }
    await sendDownloaderGuide(ctx);
  };

  bot.hears(BTN.downloader, enterDownloaderMode);

  bot.callbackQuery("menu:downloader", async (ctx) => {
    await ctx.answerCallbackQuery();
    await enterDownloaderMode(ctx);
  });

  bot.callbackQuery("downloader:cancel", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "✖️ لغو شد" });
    await clearMode(ctx.from.id).catch(() => {});
    await ctx.deleteMessage().catch(async () => {
      await ctx.reply("🏠 برگشتی به منوی اصلی.", {
        reply_markup: mainMenu(await isAdminUser(ctx.from.id)),
      });
    });
  });

  // راهنمای مجدد داخل حالت دانلودر
  bot.callbackQuery("downloader:help", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply(downloaderGuideText(), {
      ...HTML,
      reply_markup: downloaderMenu(),
    });
  });
}

/** کیبورد شیشه‌ای اختیاری برای دکمهٔ بازگشت */
export function downloaderBackKeyboard() {
  return new InlineKeyboard().text("🏠 منوی اصلی", "menu:home");
}
