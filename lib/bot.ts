import { UserError } from "./errors";
import {
  archiveNewsStory,
  changeNewsSelection,
  clearNewsReads,
  formatNewsItem,
  formatNewsTitle,
  getArchivedNewsStories,
  getNewsAlertsEnabled,
  getNewsFeed,
  getNewsSelection,
  getNewsUserState,
  getNewsUnreadSession,
  saveNewsUnreadSession,
  latinNewsDigits,
  markNewsRead,
  refreshNewsFeed,
  searchNewsStories,
  setNewsAlertsEnabled,
  toggleNewsFavorite,
  toggleNewsAlerts,
  type NewsCategory,
  type NewsFeed,
  type NewsStory,
} from "./news";
import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import { openAdminPanel, registerAdminPanel } from "./adminPanel";
import { registerMediaConvert } from "./mediaConvert";
import { SETTINGS, quotaExceededMessage } from "./config";
import { consumeQuota, refundQuota } from "./quota";
import {
  getCoinPrices,
  getPrices,
  formatPrices,
  formatTopMovers,
  findCoin,
  formatCoin,
  formatCryptoQuickView,
} from "./prices";
import {
  clearPendingPriceAlert,
  createPriceAlert,
  deletePriceAlert,
  getPendingPriceAlert,
  getPriceAlerts,
  getWatchlist,
  removeWatchlistCoin,
  setPendingPriceAlert,
  toggleWatchlist,
  type CryptoCoin,
  type PriceAlert,
} from "./crypto";
import {
  adminPanelEntryGuard,
  dedupeUpdates,
  featureGuard,
  normalizeOldButtons,
  userGuard,
  throttle,
} from "./middleware";
import { isFeatureEnabled, sendButtonIntro } from "./adminControls";
import { logOperationalError } from "./operationalErrors";
import { BTN, cancelMenu, cryptoMenu, mainMenu } from "./menu";
import { handleVoice, voiceGuide } from "./voice";
import { handleMusicText, registerMusic } from "./music/handler";
import { handleDownloaderText, registerDownloader } from "./downloader/handler";
import { parseDownloaderLink as parseDownloaderLinkShared } from "./downloader/types";
import { clearMode, getMode, setCryptoCalculatorMode, setMode, setVoiceMode } from "./mode";
import { getCtxIsAdmin, getCtxMode, setCtxIsAdmin, setCtxMode } from "./ctxCache";
import {
  clearAdminInput,
  isAdminUser,
  takePendingSticker,
} from "./admins";

const globalForBot = globalThis as typeof globalThis & { __telegramBot?: Bot | null };
let _bot: Bot | null = globalForBot.__telegramBot ?? null;

/** فقط برای تست‌های خودکار */
export function resetBotForTests() {
  _bot = null;
  globalForBot.__telegramBot = null;
}

// ---------- متن‌ها ----------

const WELCOME = "👋 <b>سلام!</b>\nاز منوی زیر انتخاب کن 👇";

const HELP_USER = [
  "🧭 <b>راهنما</b>",
  "",
  "👇 بخش‌ها با دکمه‌های پایین صفحه و منوی دستورها باز می‌شن.",
  "",
  "🎙 <b></b>",
  "ویس بفرست، متنش رو با اصلاح نگارشی تحویل بگیر.",
  "",
  "🎧 <b>دانلودر  Spotify &amp; SoundCloud</b>",
  "اسم آهنگ، بخشی از شعر، ویس یا لینک بفرست تا فایل MP3 اصلی رو بگیری. برای لینک Spotify، دکمه‌های دانلود، متن و موزیک ویدیو رو داری؛ اطلاعات خواننده فعلاً فقط برای مدیران فعال است.",
  "",
  "💰 <b>قیمت ارزها</b>",
  "وضعیت بازار رو ببین؛ اسم یا نماد هر ارز (<code>btc</code>، <code>solana</code>، <code>بیت‌کوین</code>) رو هم می‌تونی بفرستی.",
  "",
  "📰 <b>خبرهای امروز</b>",
  "دسته‌های دلخواهت رو انتخاب کن و خبرها رو بخون.",
  "",
  "✨ <b>Sticker | GIF</b> · 🪄 <b>ویدئو مسیج بساز</b>",
  "رسانه‌ات رو بفرست تا تبدیلش کنم.",
  "",
  "📮 <b>کامنت</b> — /comment",
  "انتقاد یا پیشنهادت رو بفرست تا به مدیریت برسه.",
  "",
  "<i>داریم بهتر می‌شیم؛ بخش‌های جدید تو راهه.</i>",
].join("\n");

const HELP_ADMIN = [
  "",
  "🛠 <b>بخش ادمین</b>",
  "⚙️ <b>تنظیمات</b> = پنل مدیریت ربات",
].join("\n");

const HTML = { parse_mode: "HTML" as const };
const NO_PREVIEW = { link_preview_options: { is_disabled: true } };

// ---------- نام فارسی ارزها ----------

// کلیدها بدون فاصله و نیم‌فاصله و با «ی/ک» فارسی (به normalizeFa نگاه کن)
const FA_COINS: Record<string, string> = {
  بیتکوین: "bitcoin",
  اتریوم: "ethereum",
  تتر: "tether",
  بایننسکوین: "binancecoin",
  ریپل: "ripple",
  کاردانو: "cardano",
  سولانا: "solana",
  دوجکوین: "dogecoin",
  ترون: "tron",
  آوالانچ: "avalanche-2",
  مونرو: "monero",
  چینلینک: "chainlink",
  تونکوین: "the-open-network",
  تون: "the-open-network",
  لایتکوین: "litecoin",
  پولکادات: "polkadot",
  شیبا: "shiba-inu",
  شیبااینو: "shiba-inu",
};

function normalizeFa(s: string) {
  return s
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/[\u200c\s]+/g, "");
}

// ---------- کیبوردهای داخل پیام ----------

const homeKb = new InlineKeyboard().text("🏠 منوی اصلی", "menu:home");

type NewsListKind = "all" | "unread" | "favorites" | "history" | "search" | `cat-${string}`;

const pricesKb = new InlineKeyboard()
  .text("🔄 تازه‌سازی", "prices:refresh")
  .row()
  .text("⭐ لیست من", "prices:watchlist")
  .text("🔔 هشدارهای من", "prices:alerts")
  .row()
  .text("🚀 رشدها", "prices:top:gainers")
  .text("📉 افت‌ها", "prices:top:losers")
  .row()
  .text("🏠 منوی اصلی", "menu:home");

function newsHomeKb() {
  return new InlineKeyboard()
    .text("🗞 همهٔ خبرها", "news:list:all:0")
    .text("🆕 تازه‌ها", "news:list:unread:0")
    .row()
    .text("⭐ ذخیره‌ها", "news:list:favorites:0")
    .text("📚 خونده‌شده‌ها", "news:list:history:0")
    .row()
    .text("🔄 بیار دوباره", "news:refresh")
    .row()
    .text("⚙️ تنظیمات", "news:settings")
    .row()
    .text("🏷 دسته‌بندی‌ها", "news:browse")
    .text("🔍 جست‌وجو", "news:search")
    .row()
    .text("🏠 منوی اصلی", "menu:home");
}

function newsSettingsKb(alertsEnabled: boolean) {
  return new InlineKeyboard()
    .text("🏷 دسته‌ها", "news:categories")
    .row()
    .text(
      `${alertsEnabled ? "🔔" : "🔕"} ارسال خودکار: ${alertsEnabled ? "روشن" : "خاموش"}`,
      "news:alerts"
    )
    .row()
    .text("🗑 پاک‌کردن تاریخچه", "news:reads:clear")
    .row()
    .text("⬅️ بازگشت", "menu:news");
}

const NEWS_CATEGORY_PAGE_SIZE = 16;
function newsCategoriesKb(categories: NewsCategory[], selected: string[], page: number) {
  const kb = new InlineKeyboard();
  const active = new Set(selected);
  const pages = Math.max(1, Math.ceil(categories.length / NEWS_CATEGORY_PAGE_SIZE));
  const current = Math.max(0, Math.min(page, pages - 1));
  const visible = categories.slice(current * NEWS_CATEGORY_PAGE_SIZE, (current + 1) * NEWS_CATEGORY_PAGE_SIZE);
  visible.forEach((category) => {
    const mark = active.has(category.id) ? "✅" : "▫️";
    const label = Array.from(latinNewsDigits(category.label)).slice(0, 28).join("");
    kb.text(`${mark} ${label} (${category.count})`, `news:pref:toggle:${category.id}:${current}`);
    kb.row();
  });
  if (pages > 1) {
    if (current > 0) kb.text("⬅️ قبلی", `news:categories:page:${current - 1}`);
    kb.text(`${current + 1} / ${pages}`, "news:noop");
    if (current + 1 < pages) kb.text("بعدی ➡️", `news:categories:page:${current + 1}`);
    kb.row();
  }
  return kb.text("✅ انتخاب همه", `news:pref:all:${current}`).text("✖️ حذف همه", `news:pref:none:${current}`)
    .row().text("⬅️ بازگشت", "news:settings");
}

function newsHomeText() {
  return [
    "📰 <b>خبرهای امروز</b>",
    "",
    "شمارهٔ هر خبر رو بزن تا کاملش رو بخونی.",
    "تازه‌ها بر اساس دسته‌هایی میاد که انتخاب کرده‌ای.",
  ].join("\n");
}

function newsSettingsText(alertsEnabled: boolean) {
  return [
    "⚙️ <b>تنظیمات خبر</b>",
    "",
    `🔔 ارسال خودکار: <b>${alertsEnabled ? "روشن" : "خاموش"}</b>`,
    "از اینجا دسته‌ها و ارسال خودکار رو مدیریت کن.",
  ].join("\n");
}

function newsCategoriesText(selectedCount: number, total: number) {
  return [
    "🏷 <b>دسته‌های خبر</b>",
    "",
    "دسته‌های موردعلاقه‌ت رو انتخاب کن؛ تغییرات خودکار ذخیره می‌شن.",
    `✅ ${selectedCount.toLocaleString("fa-IR-u-nu-latn")} از ${total.toLocaleString("fa-IR-u-nu-latn")} انتخاب شد`,
  ].join("\n");
}

function newsCardKeyboard(
  index: number,
  stories: NewsStory[],
  storyId: string,
  isFavorite: boolean,
  listKind: NewsListKind
) {
  const kb = new InlineKeyboard();
  if (index > 0) kb.text("⬅️ قبلی", `news:open:${listKind}:${stories[index - 1].id}`);
  if (index + 1 < stories.length) {
    kb.text("بعدی ➡️", `news:open:${listKind}:${stories[index + 1].id}`);
  }
  if (index > 0 || index + 1 < stories.length) kb.row();
  kb.text(isFavorite ? "⭐ ذخیره شد" : "☆ ذخیره‌ش کن", `news:favorite:${storyId}`)
    .row()
    .text("🗞 فهرست خبرها", `news:list:${listKind}:${Math.floor(index / NEWS_PAGE_SIZE)}`)
    .text("⭐ ذخیره‌ها", "news:list:favorites:0")
    .row()
    .text("🏠 منو", "menu:home")
    .row()
    .text("📤 ارسال برای دیگران", `news:share:${storyId}`);
  return kb;
}

function coinKb(coin: CryptoCoin, isWatched: boolean) {
  return new InlineKeyboard()
    .text("🔄 تازه‌سازی", `coin:${coin.id}`)
    .url("🌐 CoinGecko", `https://www.coingecko.com/en/coins/${coin.id}`)
    .row()
    .text(`${isWatched ? "⭐ از لیستم دربیاد" : "☆ بذار تو لیستم"}`, `crypto:watch:${coin.id}`)
    .text("🔔 هشدار قیمت", `crypto:alert:${coin.id}`)
    .row()
    .text("📊 بازار", "menu:prices")
    .text("🏠 منو", "menu:home");
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function cryptoCoin(coin: { id: string; name: string; symbol: string }): CryptoCoin {
  return { id: coin.id, name: coin.name, symbol: coin.symbol };
}

function cryptoCoinText(coin: CryptoCoin) {
  return `${escapeHtml(coin.name)} (${escapeHtml(coin.symbol)})`;
}

function formatAlert(alert: PriceAlert) {
  const direction = alert.direction === "above" ? "بالاتر از" : "پایین‌تر از";
  return `${cryptoCoinText(alert.coin)} ${direction} $${alert.price.toLocaleString("en-US")}`;
}

function parsePriceInput(value: string) {
  const normalized = value
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[٬,\s]/g, "")
    .replace(/٫/g, ".");
  const price = Number(normalized);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function watchlistKeyboard(coins: CryptoCoin[]) {
  const keyboard = new InlineKeyboard();
  for (const coin of coins) {
    keyboard.text(`${coin.symbol} · ببین`, `coin:${coin.id}`)
      .text("🗑 حذف", `crypto:watchlist:remove:${coin.id}`)
      .row();
  }
  return keyboard.text("⬅️ بازار", "menu:prices").text("🏠 منو", "menu:home");
}

function alertsKeyboard(alerts: PriceAlert[]) {
  const keyboard = new InlineKeyboard();
  for (const alert of alerts) {
    keyboard
      .text(`🗑 ${alert.coin.symbol} · $${alert.price.toLocaleString("en-US")}`, `crypto:alert:delete:${alert.id}`)
      .row();
  }
  return keyboard.text("⬅️ بازار", "menu:prices").text("🏠 منو", "menu:home");
}

function topMoversKeyboard(direction: "gainers" | "losers") {
  return new InlineKeyboard()
    .text(
      direction === "gainers" ? "📉 افت‌ها رو ببین" : "🚀 رشدها رو ببین",
      `prices:top:${direction === "gainers" ? "losers" : "gainers"}`
    )
    .row()
    .text("⬅️ بازار", "menu:prices")
    .text("🏠 منو", "menu:home");
}

// ---------- ابزارهای کمکی ----------

const isNotModified = (e: unknown) =>
  e instanceof GrammyError && e.description.includes("message is not modified");

/** تلاش برای ویرایش پیام فعلی؛ اگر نشد (مثلاً پیام قدیمی)، پیام جدید می‌فرستد */
async function editOrReply(ctx: Context, text: string, reply_markup: InlineKeyboard) {
  try {
    await ctx.editMessageText(text, { ...HTML, reply_markup });
  } catch (e) {
    if (!isNotModified(e)) await ctx.reply(text, { ...HTML, reply_markup });
  }
}

/** منوی اصلی؛ گزینه‌های مدیریتی فقط برای ادمین‌ها نمایش داده می‌شوند */
async function menuFor(ctx: Context) {
  const uid = ctx.from?.id;
  if (!uid) return mainMenu(false);
  const cached = getCtxIsAdmin(ctx);
  if (cached !== undefined) return mainMenu(cached);
  const admin = await isAdminUser(uid);
  setCtxIsAdmin(ctx, admin);
  return mainMenu(admin);
}

/** هر بار که کاربر در منو جابه‌جا می‌شود، حالت‌های موقت پاک می‌شوند */
async function resetState(ctx: Context, nextMode?: string) {
  const uid = ctx.from?.id;
  if (!uid) return;
  setCtxMode(ctx, nextMode);
  await Promise.all([
    nextMode ? setMode(uid, nextMode) : clearMode(uid),
    takePendingSticker(uid),
    clearPendingPriceAlert(uid),
    clearAdminInput(uid),
  ]).catch((e) => console.error("resetState error:", e));
}

async function sendPrices(ctx: Context) {
  await ctx.reply("💰 قیمت ارزها فعال شد؛ از این منو انتخاب کن 👇", { reply_markup: cryptoMenu() });
  await ctx.replyWithChatAction("typing");
  try {
    const { data, updatedAt } = await getPrices();
    await ctx.reply(formatPrices(data, updatedAt), { ...HTML, reply_markup: pricesKb });
  } catch {
    await ctx.reply("😕 الان اطلاعات رو نمی‌تونم بگیرم.\nچند لحظه دیگه دوباره امتحان کن.");
  }
}

async function sendCryptoQuickView(ctx: Context, view: Parameters<typeof formatCryptoQuickView>[1]) {
  await ctx.replyWithChatAction("typing");
  try {
    const { data } = await getPrices();
    await ctx.reply(formatCryptoQuickView(data, view), { ...HTML, reply_markup: pricesKb });
  } catch {
    await ctx.reply("😕 الان وضعیت بازار رو ندارم.\nچند لحظه دیگه دوباره بزن.");
  }
}

async function renderWatchlist(ctx: Context) {
  const coins = await getWatchlist(ctx.from!.id);
  if (!coins.length) {
    await editOrReply(ctx, "⭐ لیستت خالیه.\nتو صفحهٔ هر ارز <b>☆ بذار تو لیستم</b> رو بزن.", watchlistKeyboard(coins));
    return;
  }
  try {
    const prices = await getCoinPrices(coins.map((coin) => coin.id));
    const rows = coins.map((coin) => {
      const price = prices[coin.id]?.usd;
      const value = price === undefined ? "داده نیست" : `$${price.toLocaleString("en-US", { maximumFractionDigits: 8 })}`;
      return `▫️ <b>${cryptoCoinText(coin)}</b> · ${value}`;
    });
    await editOrReply(ctx, [`⭐ <b>لیست من</b>`, "", ...rows].join("\n"), watchlistKeyboard(coins));
  } catch (error) {
    console.error("crypto watchlist error:", error);
    await editOrReply(ctx, "😕 قیمت لیستت الان نمی‌رسه.\nچند لحظه دیگه دوباره بزن.", watchlistKeyboard(coins));
  }
}

async function renderPriceAlerts(ctx: Context) {
  const alerts = await getPriceAlerts(ctx.from!.id);
  const text = alerts.length
    ? [`🔔 <b>هشدارهای فعال</b>`, "", ...alerts.map((alert) => `▫️ ${formatAlert(alert)}`)].join("\n")
    : "🔔 هنوز هشدار نداری.\nیه ارز رو باز کن و <b>🔔 هشدار قیمت</b> رو بزن.";
  await editOrReply(ctx, text, alertsKeyboard(alerts));
}

async function renderTopMovers(ctx: Context, direction: "gainers" | "losers") {
  try {
    const { data } = await getPrices();
    await editOrReply(ctx, formatTopMovers(data, direction), topMoversKeyboard(direction));
  } catch (error) {
    console.error("crypto top movers error:", error);
    await editOrReply(ctx, "😕 برترین‌های بازار الان نمی‌رسه.\nکمی دیگه صبر کن.", topMoversKeyboard(direction));
  }
}

async function renderNewsScreen(ctx: Context, text: string, keyboard: InlineKeyboard) {
  const message = ctx.callbackQuery?.message;
  if (message && "photo" in message && message.photo?.length) {
    await ctx.deleteMessage().catch(() => {});
    await ctx.reply(text, { ...HTML, reply_markup: keyboard });
    return;
  }
  await editOrReply(ctx, text, keyboard);
}

async function renderNewsHome(ctx: Context) {
  await renderNewsScreen(ctx, newsHomeText(), newsHomeKb());
}

async function renderNewsSettings(ctx: Context) {
  const alertsEnabled = await getNewsAlertsEnabled(ctx.from!.id);
  await renderNewsScreen(ctx, newsSettingsText(alertsEnabled), newsSettingsKb(alertsEnabled));
}

async function renderNewsCategories(ctx: Context, feed: NewsFeed, page = 0) {
  const selected = await getNewsSelection(ctx.from!.id, feed.categories);
  const available = new Set(feed.categories.map((c) => c.id));
  await renderNewsScreen(
    ctx,
    newsCategoriesText(selected.filter((id) => available.has(id)).length, feed.categories.length),
    newsCategoriesKb(feed.categories, selected, page)
  );
}

async function getNewsListStories(userId: number, feed: NewsFeed, kind: NewsListKind) {
  if (kind === "all") return feed.stories;
  if (kind.startsWith("cat-")) return feed.stories.filter((story) => (story.categoryIds ?? [story.categoryId]).includes(kind.slice(4)));
  if (kind === "search") {
    const mode = await getMode(userId);
    const query = mode?.startsWith("news_results:") ? decodeURIComponent(mode.slice(13)) : "";
    return searchNewsStories(query, feed.stories);
  }
  const state = await getNewsUserState(userId);
  if (kind === "favorites") {
    return getArchivedNewsStories(state.favoriteIds, feed.stories);
  }
  if (kind === "history") {
    return getArchivedNewsStories(state.readIds, feed.stories);
  }
  const selected = new Set(await getNewsSelection(userId, feed.categories));
  return feed.stories.filter(
    (story) => (!selected.size || (story.categoryIds ?? [story.categoryId]).some((id) => selected.has(id))) && !state.readIds.includes(story.id)
  );
}

const NEWS_PAGE_SIZE = 5;

function newsListTitle(kind: NewsListKind) {
  switch (kind) {
    case "all": return "📰 <b>همهٔ خبرها</b>";
    case "unread": return "🆕 <b>تازه‌ها</b>";
    case "favorites": return "⭐ <b>خبرهای ذخیره‌شده</b>";
    case "history": return "📚 <b>خونده‌شده‌ها</b>";
    case "search": return "🔍 <b>نتایج جست‌وجو</b>";
    default: return "🏷 <b>خبرهای دسته</b>";
  }
}

async function showNewsList(ctx: Context, feed: NewsFeed, kind: NewsListKind, page = 0) {
  const stories = await getNewsListStories(ctx.from!.id, feed, kind);
  if (kind === "unread") await saveNewsUnreadSession(ctx.from!.id, stories.map((story) => story.id));
  if (!stories.length) {
    await renderNewsScreen(
      ctx,
      `${newsListTitle(kind)}\n\n${kind === "unread" ? "✅ همهٔ خبرها رو خوندی!" : "🤷 این‌جا فعلاً خبری نیست."}`,
      new InlineKeyboard().text("🗞 همهٔ خبرها", "news:list:all:0")
        .text("⬅️ بازگشت", kind.startsWith("cat-") ? "news:browse" : "menu:news")
    );
    return;
  }

  const pageCount = Math.ceil(stories.length / NEWS_PAGE_SIZE);
  const currentPage = Math.min(Math.max(0, page), pageCount - 1);
  const start = currentPage * NEWS_PAGE_SIZE;
  const visibleStories = stories.slice(start, start + NEWS_PAGE_SIZE);
  const keyboard = new InlineKeyboard();
  const headlines = visibleStories.map((story, index) => {
    const number = (start + index + 1).toLocaleString("fa-IR-u-nu-latn");
    return `\u200f${number}. ${formatNewsTitle(story.title, 110)}`;
  });
  visibleStories.forEach((story, index) => {
    const number = (start + index + 1).toLocaleString("fa-IR-u-nu-latn");
    keyboard.text(`📰 خبر ${number}`, `news:open:${kind}:${story.id}`);
    if (index % 2 === 1 || index === visibleStories.length - 1) keyboard.row();
  });
  if (currentPage > 0) keyboard.text("⬅️ قبلی", `news:page:${kind}:${currentPage - 1}`);
  if (currentPage + 1 < pageCount) {
    keyboard.text("بعدی ➡️", `news:page:${kind}:${currentPage + 1}`);
  }
  if (currentPage > 0 || currentPage + 1 < pageCount) keyboard.row();
  keyboard
    .text("⬅️ بازگشت", kind.startsWith("cat-") ? "news:browse" : "menu:news")
    .text("⚙️ تنظیمات", "news:settings")
    .row()
    .text("🔄 بروزرسانی", `news:refresh:${kind}:${currentPage}`);

  const position = `صفحهٔ ${(currentPage + 1).toLocaleString("fa-IR-u-nu-latn")} از ${pageCount.toLocaleString("fa-IR-u-nu-latn")} · ${stories.length.toLocaleString("fa-IR-u-nu-latn")} خبر`;
  const staleNotice = feed.stale ? "\n\n⚠️ فید تازه نشد؛ خبرهای ذخیره‌شده را می‌بینی." : "";
  const listText = [
    newsListTitle(kind),
    position,
    "",
    headlines.join("\n\n"),
    "شمارهٔ هر خبر رو بزن تا چکیده‌ش رو بخونی 👇",
    staleNotice,
  ].filter(Boolean).join("\n\n");
  await renderNewsScreen(ctx, listText, keyboard);
}

async function reportNewsError(ctx: Context, error: unknown) {
  if (error instanceof UserError) {
    await ctx.reply(error.message);
    return;
  }
  console.error("news error:", error instanceof Error ? error.message : "unknown");
  await ctx.reply("😕 خبرها الان نمی‌رسن.\nچند لحظه دیگه دوباره امتحان کن.");
}

async function showNewsCard(
  ctx: Context,
  feed: NewsFeed,
  stories: NewsStory[],
  index: number,
  listKind: NewsListKind,
  sendAsNewMessage = false
) {
  const story = stories[index];
  if (!story) return;
  const staleNotice = feed.stale
    ? "\n\n⚠️ تازه نشد؛ این نسخهٔ ذخیره‌شده‌ست."
    : "";
  const captionLimit = story.imageUrl ? 1024 - (staleNotice ? 100 : 0) : 4096;
  const body = formatNewsItem(story, index, stories.length, captionLimit);
  const caption = `${body}${staleNotice}`;
  const userId = ctx.from!.id;
  const state = await getNewsUserState(userId);
  const keyboard = newsCardKeyboard(
    index,
    stories,
    story.id,
    state.favoriteIds.includes(story.id),
    listKind
  );
  const message = ctx.callbackQuery?.message;
  const hasPhoto = !!message && "photo" in message && !!message.photo?.length;

  if (sendAsNewMessage || !message) {
    await sendNewsCard(ctx, story, caption, keyboard);
  } else if (hasPhoto && story.imageUrl) {
    try {
      await ctx.editMessageMedia(
        { type: "photo", media: story.imageUrl, caption, parse_mode: "HTML" },
        { reply_markup: keyboard }
      );
    } catch (error) {
      if (isNotModified(error)) return;
      console.warn("news image edit failed:", error instanceof Error ? error.message : "unknown");
      await ctx.deleteMessage().catch(() => {});
      await ctx.reply(caption, { ...HTML, reply_markup: keyboard });
    }
  } else if (!hasPhoto && !story.imageUrl) {
    await editOrReply(ctx, caption, keyboard);
  } else {
    await ctx.deleteMessage().catch(() => {});
    await sendNewsCard(ctx, story, caption, keyboard);
  }
  await archiveNewsStory(story);
  await markNewsRead(userId, story.id);
}

async function sendNewsCard(
  ctx: Context,
  story: NewsStory,
  caption: string,
  keyboard: InlineKeyboard
) {
  if (story.imageUrl) {
    try {
      await ctx.replyWithPhoto(story.imageUrl, {
        caption,
        ...HTML,
        reply_markup: keyboard,
      });
      return;
    } catch (error) {
      console.warn("news image send failed:", error instanceof Error ? error.message : "unknown");
    }
  }
  await ctx.reply(caption, { ...HTML, reply_markup: keyboard });
}

// ---------- شروع و منوی اصلی ----------

/** دکمه‌ی پایین «منو»: نمایش کیبورد اصلی */
async function showHome(ctx: Context) {
  await resetState(ctx);
  await ctx.reply(WELCOME, { ...HTML, reply_markup: await menuFor(ctx) });
}

// ---------- ساخت ربات ----------

const DEFAULT_BOT_API_TIMEOUT_SECONDS = 30;
const MIN_BOT_API_TIMEOUT_SECONDS = 5;
const MAX_BOT_API_TIMEOUT_SECONDS = 120;

/**
 * Per-request Bot API timeout. grammY defaults to 500s, far beyond the 60s
 * serverless webhook limit: a stalled Telegram call would pin the invocation
 * until Vercel kills it (no error, no answer, no "update done" log).
 */
export function botApiTimeoutSeconds(): number {
  const raw = Number(process.env.BOT_API_TIMEOUT_SECONDS);
  if (
    Number.isFinite(raw) &&
    raw >= MIN_BOT_API_TIMEOUT_SECONDS &&
    raw <= MAX_BOT_API_TIMEOUT_SECONDS
  ) {
    return Math.round(raw);
  }
  return DEFAULT_BOT_API_TIMEOUT_SECONDS;
}

export function getBot() {
  if (_bot) return _bot;

  const token = process.env.BOT_TOKEN;
  if (!token) throw new Error("BOT_TOKEN must be set");

  const bot = new Bot(token, { client: { timeoutSeconds: botApiTimeoutSeconds() } });

  // باید پیش از همه باشد تا featureGuard و hearsها برچسب فعلی دکمه را ببینند.
  bot.use(normalizeOldButtons);

  // پنل را قبل از middlewareهای DB قفل/ack می‌کنیم تا update هم‌پوشان فشار نسازد.
  bot.use(adminPanelEntryGuard);

  // اول ضد تکرار، بعد بررسی کاربر
  bot.use(dedupeUpdates);
  bot.use(userGuard);
  bot.use(featureGuard);
  bot.use(throttle);

  // ================= دستورهای مجاز: /start، /help و /comment =================
  // بقیهٔ دستورها حذف شده‌اند.

  /** متن پیش‌فرض راهنما؛ بخش ادمین فقط برای ادمین‌ها */
  const defaultHelpText = async (id?: number) => {
    let text = HELP_USER;
    if (id && (await isAdminUser(id))) text += "\n" + HELP_ADMIN;
    return text;
  };

  /** متن سفارشی دکمهٔ راهنما (اگر تنظیم شده باشد) جای پاسخ راهنما را می‌گیرد. */
  const sendUserIntro = (ctx: Context) => sendButtonIntro(ctx, "help");

  const sendUserHelp = async (ctx: Context) => {
    await resetState(ctx);
    if (await sendUserIntro(ctx)) return;
    await ctx.reply(await defaultHelpText(ctx.from?.id), { ...HTML, reply_markup: await menuFor(ctx) });
  };

  bot.command("start", async (ctx) => {
    await resetState(ctx);
    await ctx.reply(WELCOME, { ...HTML, reply_markup: await menuFor(ctx) });
  });

  bot.command("help", sendUserHelp);

  // ================= کیبورد ثابت پایین =================

  bot.hears(BTN.menu, showHome);
  bot.hears(BTN.cancel, async (ctx) => {
    const cached = getCtxMode(ctx);
    const mode = cached.loaded ? cached.mode : ctx.from ? await getMode(ctx.from.id) : undefined;
    await resetState(ctx);
    if (mode === "crypto_calculator") {
      await ctx.reply("↩️ برگشتی به بخش قیمت ارزها.", { reply_markup: cryptoMenu() });
      return;
    }
    await ctx.reply("🏠 برگشتی به منوی اصلی.", { reply_markup: await menuFor(ctx) });
  });
  bot.hears(BTN.help, async (ctx) => {
    if (await sendUserIntro(ctx)) return;
    await sendUserHelp(ctx);
  });

  bot.hears(BTN.prices, async (ctx) => {
    if (await sendButtonIntro(ctx, "prices")) return;
    await resetState(ctx);
    await sendPrices(ctx);
  });

  bot.hears(BTN.cryptoMarket, async (ctx) => {
    await resetState(ctx);
    await sendPrices(ctx);
  });
  bot.hears(BTN.cryptoFearGreed, async (ctx) => {
    await resetState(ctx);
    await sendCryptoQuickView(ctx, "fear-greed");
  });
  bot.hears(BTN.cryptoMarketCap, async (ctx) => {
    await resetState(ctx);
    await sendCryptoQuickView(ctx, "market-cap");
  });
  bot.hears(BTN.cryptoDominance, async (ctx) => {
    await resetState(ctx);
    await sendCryptoQuickView(ctx, "bitcoin-dominance");
  });
  bot.hears(BTN.cryptoGainers, async (ctx) => {
    await resetState(ctx);
    await renderTopMovers(ctx, "gainers");
  });
  bot.hears(BTN.cryptoLosers, async (ctx) => {
    await resetState(ctx);
    await renderTopMovers(ctx, "losers");
  });
  bot.hears(BTN.cryptoTop, async (ctx) => {
    await resetState(ctx);
    await sendCryptoQuickView(ctx, "top");
  });
  bot.hears(BTN.cryptoTrending, async (ctx) => {
    await resetState(ctx);
    await sendCryptoQuickView(ctx, "trending");
  });
  bot.hears(BTN.cryptoPopular, async (ctx) => {
    await resetState(ctx);
    await sendCryptoQuickView(ctx, "popular");
  });
  bot.hears(BTN.cryptoUsdt, async (ctx) => {
    await resetState(ctx);
    await sendCryptoQuickView(ctx, "usdt");
  });
  bot.hears(BTN.cryptoCalculator, async (ctx) => {
    const userId = ctx.from?.id;
    if (userId === undefined) return;
    await resetState(ctx, "crypto_calculator");
    await ctx.reply("🧮 <b>🧮مقایسه دو ارز</b>\nمقدار و نماد رو بفرست:\n<code>2.5 BTC</code> · <code>100 usdt</code>", {
      ...HTML,
      reply_markup: cancelMenu("مقدار و اسم ارز رو بنویس (مثلاً 2 btc) 🧮"),
    });
  });

  bot.hears(BTN.news, async (ctx) => {
    await resetState(ctx);
    await ctx.reply(newsHomeText(), { ...HTML, reply_markup: newsHomeKb() });
  });

  bot.hears(BTN.voice, async (ctx) => {
    const id = ctx.from?.id;
    if (!id) return;
    await resetState(ctx, "voice");
    if (await sendButtonIntro(ctx, "voice", cancelMenu("ویس یا فایل صوتی بفرست 🎙"))) return;
    await voiceGuide(ctx);
  });

  registerAdminPanel(bot);
  registerMusic(bot, { beforeEnter: resetState });
  registerDownloader(bot, { beforeEnter: resetState });
  registerMediaConvert(bot);

  // ================= ناوبری منو (ویرایش همان پیام) =================

  bot.callbackQuery("menu:home", async (ctx) => {
    await ctx.answerCallbackQuery();
    await resetState(ctx);
    await ctx.reply(WELCOME, { ...HTML, reply_markup: await menuFor(ctx) });
  });

  bot.callbackQuery("menu:help", async (ctx) => {
    await ctx.answerCallbackQuery();
    await sendUserHelp(ctx);
  });

  // ================= قیمت‌ها =================

  bot.callbackQuery("menu:prices", async (ctx) => {
    await ctx.answerCallbackQuery();
    await resetState(ctx);
    await sendPrices(ctx);
  });

  bot.callbackQuery("prices:watchlist", async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderWatchlist(ctx);
  });

  bot.callbackQuery("prices:alerts", async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderPriceAlerts(ctx);
  });

  bot.callbackQuery(/^prices:top:(gainers|losers)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderTopMovers(ctx, ctx.match[1] as "gainers" | "losers");
  });

  bot.callbackQuery(/^crypto:watch:(.+)$/, async (ctx) => {
    try {
      const coin = await findCoin(ctx.match[1], { byId: true });
      if (!coin) return void (await ctx.answerCallbackQuery({ text: "🤷 ارزی پیدا نشد" }));
      const isWatched = await toggleWatchlist(ctx.from.id, cryptoCoin(coin));
      if (isWatched === null) return void (await ctx.answerCallbackQuery({ text: "لیستت پر شده (۲۰ تا)", show_alert: true }));
      await ctx.editMessageText(formatCoin(coin), {
        ...HTML,
        ...NO_PREVIEW,
        reply_markup: coinKb(cryptoCoin(coin), isWatched),
      });
      await ctx.answerCallbackQuery({ text: isWatched ? "⭐ به لیست اضافه شد" : "از لیست در اومد" });
    } catch (error) {
      if (!isNotModified(error)) console.error("crypto watchlist toggle error:", error);
      await ctx.answerCallbackQuery({ text: "😕 ذخیره نشد، دوباره بزن", show_alert: true });
    }
  });

  bot.callbackQuery(/^crypto:watchlist:remove:(.+)$/, async (ctx) => {
    await removeWatchlistCoin(ctx.from.id, ctx.match[1]);
    await renderWatchlist(ctx);
    await ctx.answerCallbackQuery({ text: "از لیست در اومد" });
  });

  bot.callbackQuery(/^crypto:alert:([^:]+)$/, async (ctx) => {
    try {
      const coin = await findCoin(ctx.match[1], { byId: true });
      if (!coin) return void (await ctx.answerCallbackQuery({ text: "🤷 ارزی پیدا نشد" }));
      const keyboard = new InlineKeyboard()
        .text("📈 از این قیمت بالاتر رفت", `crypto:alertdir:above:${coin.id}`)
        .row()
        .text("📉 از این قیمت پایین‌تر رفت", `crypto:alertdir:below:${coin.id}`)
        .row()
        .text("✖️ لغو", `coin:${coin.id}`);
      await editOrReply(ctx, `🔔 <b>هشدار ${cryptoCoinText(cryptoCoin(coin))}</b>\n\nکِی بهت خبر بدم؟`, keyboard);
      await ctx.answerCallbackQuery();
    } catch (error) {
      console.error("crypto alert setup error:", error);
      await ctx.answerCallbackQuery({ text: "😕 الان نمی‌تونم هشدار بسازم", show_alert: true });
    }
  });

  bot.callbackQuery(/^crypto:alertdir:(above|below):(.+)$/, async (ctx) => {
    try {
      const coin = await findCoin(ctx.match[2], { byId: true });
      if (!coin) return void (await ctx.answerCallbackQuery({ text: "🤷 ارزی پیدا نشد" }));
      const direction = ctx.match[1] as "above" | "below";
      await setPendingPriceAlert(ctx.from.id, { coin: cryptoCoin(coin), direction });
      const relation = direction === "above" ? "بالاتر" : "پایین‌تر";
      await ctx.reply(`💵 قیمت دلاری ${cryptoCoinText(cryptoCoin(coin))} رو بفرست\nهر وقت قیمت ${relation}ش رفت، بهت خبر می‌دم.\nنمونه: <code>65000</code>`, HTML);
      await ctx.answerCallbackQuery();
    } catch (error) {
      console.error("crypto alert direction error:", error);
      await ctx.answerCallbackQuery({ text: "😕 ذخیره نشد، دوباره بزن", show_alert: true });
    }
  });

  bot.callbackQuery(/^crypto:alert:delete:([a-z0-9]+)$/, async (ctx) => {
    await deletePriceAlert(ctx.from.id, ctx.match[1]);
    await renderPriceAlerts(ctx);
    await ctx.answerCallbackQuery({ text: "🗑 هشدار حذف شد" });
  });

  bot.callbackQuery("prices:refresh", async (ctx) => {
    try {
      const { data, updatedAt } = await getPrices();
      await ctx.editMessageText(formatPrices(data, updatedAt), {
        ...HTML,
        reply_markup: pricesKb,
      });
      await ctx.answerCallbackQuery({ text: "✅ تازه شد" });
    } catch (e) {
      if (!isNotModified(e)) console.error("prices:refresh error:", e);
      await ctx.answerCallbackQuery({
        text: isNotModified(e) ? "تازه‌تر از این نیست" : "😕 اطلاعات نیومد",
      });
    }
  });

  // ================= ویس به متن =================

  // فقط با زدن این دکمه فعال می‌شود؛ با «منوی اصلی» یا هر دکمه‌ی دیگر غیرفعال می‌شود
  bot.callbackQuery("menu:voice", async (ctx) => {
    await ctx.answerCallbackQuery();
    await resetState(ctx);
    await setVoiceMode(ctx.from.id);
    await voiceGuide(ctx);
  });

  bot.on("message:voice", handleVoice);
  bot.on("message:audio", handleVoice);
  bot.on("message:video_note", handleVoice);

  // ================= بخش‌های در دست ساخت =================
  // menu:news و menu:music عمداً مستثنی هستند (handler خودشان ثبت شده است)
  bot.callbackQuery(/^menu:(?!news$|music$)/, async (ctx) => {
    await resetState(ctx);
    await ctx.answerCallbackQuery({ text: "🚧 این بخش تو راهه" });
  });

  // ================= خبر شخصی از RSS =================

  bot.callbackQuery("menu:news", async (ctx) => {
    await ctx.answerCallbackQuery();
    await resetState(ctx);
    await renderNewsHome(ctx);
  });

  bot.callbackQuery(/^news:list:(all|unread|favorites|history|search|cat-[a-f0-9]{12}):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      await showNewsList(ctx, feed, ctx.match[1] as NewsListKind, Number(ctx.match[2]));
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery(/^news:page:(all|unread|favorites|history|search|cat-[a-f0-9]{12}):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      await showNewsList(ctx, feed, ctx.match[1] as NewsListKind, Number(ctx.match[2]));
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery(/^news:browse(?::page:(\d+))?$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      const pages = Math.max(1, Math.ceil(feed.categories.length / NEWS_CATEGORY_PAGE_SIZE));
      const page = Math.min(pages - 1, Number(ctx.match[1] ?? 0));
      const visible = feed.categories.slice(page * NEWS_CATEGORY_PAGE_SIZE, (page + 1) * NEWS_CATEGORY_PAGE_SIZE);
      const kb = new InlineKeyboard();
      visible.forEach((category, i) => {
        kb.text(`${latinNewsDigits(category.label).slice(0, 28)} (${category.count})`, `news:list:cat-${category.id}:0`);
        if (i % 2 === 1) kb.row();
      });
      if (visible.length % 2) kb.row();
      if (pages > 1) {
        if (page > 0) kb.text("⬅️ قبلی", `news:browse:page:${page - 1}`);
        kb.text(`${page + 1} / ${pages}`, "news:noop");
        if (page + 1 < pages) kb.text("بعدی ➡️", `news:browse:page:${page + 1}`);
        kb.row();
      }
      kb.text("⬅️ بازگشت", "menu:news");
      await renderNewsScreen(ctx, "🏷 <b>مرور دسته‌بندی‌ها</b>\n\nیک دسته رو انتخاب کن:", kb);
    } catch (error) { await reportNewsError(ctx, error); }
  });

  bot.callbackQuery("news:search", async (ctx) => {
    await ctx.answerCallbackQuery();
    await setMode(ctx.from.id, "news_search");
    await renderNewsScreen(ctx, "🔍 عبارت موردنظرت رو بفرست (حداقل ۲ نویسه).", new InlineKeyboard().text("⬅️ بازگشت", "menu:news"));
  });

  bot.callbackQuery(/^news:share:([a-f0-9]{16})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      const [story] = await getArchivedNewsStories([ctx.match[1]], feed.stories);
      if (!story) return void await ctx.reply("این خبر دیگه در دسترس نیست.");
      await ctx.reply(formatNewsItem(story, 0, 1, 4096, false), { ...HTML, reply_markup: new InlineKeyboard().text("🗑 بستن", "news:share:close") });
    } catch (error) { await reportNewsError(ctx, error); }
  });

  bot.callbackQuery("news:share:close", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.deleteMessage().catch(() => {});
  });

  bot.callbackQuery("news:noop", async (ctx) => { await ctx.answerCallbackQuery(); });
  bot.callbackQuery(/^news:refresh:(all|unread|favorites|history|search|cat-[a-f0-9]{12}):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "📰 در حال بروزرسانی…" });
    try { await showNewsList(ctx, await refreshNewsFeed(true), ctx.match[1] as NewsListKind, Number(ctx.match[2])); }
    catch (error) { await reportNewsError(ctx, error); }
  });

  bot.callbackQuery("news:refresh", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "📰 در حال تازه‌سازی…" });
    try {
      const feed = await refreshNewsFeed(true);
      await showNewsList(ctx, feed, "all");
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery("news:settings", async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderNewsSettings(ctx);
  });

  bot.callbackQuery("news:categories", async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      await renderNewsCategories(ctx, feed);
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery(/^news:categories:page:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try { await renderNewsCategories(ctx, await getNewsFeed(), Number(ctx.match[1])); }
    catch (error) { await reportNewsError(ctx, error); }
  });
  bot.callbackQuery(/^news:pref:(toggle:([a-f0-9]{12})|all|none):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      const action = ctx.match[1];
      if (action.startsWith("toggle:")) {
        if (!feed.categories.some((category) => category.id === ctx.match[2])) throw new UserError("این دسته فعلاً در فید نیست.");
        await changeNewsSelection(ctx.from.id, "toggle", [ctx.match[2]]);
      } else {
        await changeNewsSelection(ctx.from.id, action as "all" | "none", feed.categories.map((category) => category.id));
      }
      await renderNewsCategories(ctx, feed, Number(ctx.match[3]));
    } catch (error) { await reportNewsError(ctx, error); }
  });

  // Legacy category buttons are treated as instant-save actions.
  bot.callbackQuery(/^news:toggle:([a-f0-9]{12})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      if (!feed.categories.some((category) => category.id === ctx.match[1])) throw new UserError("این دسته فعلاً در فید نیست.");
      await changeNewsSelection(ctx.from.id, "toggle", [ctx.match[1]]);
      await renderNewsCategories(ctx, feed);
    } catch (error) { await reportNewsError(ctx, error); }
  });

  bot.callbackQuery(/^news:(?:all|show)$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "📥 خبرها دارن میان…" });
    try {
      const feed = await getNewsFeed();
      if (!feed.stories.length) {
        await renderNewsScreen(
          ctx,
          "🤷 فعلاً خبری تو فید نیست.",
          new InlineKeyboard().text("⬅️ بازگشت", "menu:news")
        );
        return;
      }
      await showNewsList(ctx, feed, "all");
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery(["news:categories:save", "news:categories:cancel"], async (ctx) => {
    await ctx.answerCallbackQuery({ text: "تغییرات دسته‌ها خودکار ذخیره می‌شن." });
    await renderNewsSettings(ctx);
  });

  bot.callbackQuery("news:unread", async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      await showNewsList(ctx, feed, "unread");
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery("news:favorites", async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      await showNewsList(ctx, feed, "favorites");
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery("news:history", async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      await showNewsList(ctx, feed, "history");
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery(/^news:open:(all|unread|favorites|history|search|cat-[a-f0-9]{12}):([a-f0-9]{16})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      const listKind = ctx.match[1] as NewsListKind;
      let stories = await getNewsListStories(ctx.from.id, feed, listKind);
      if (listKind === "unread") {
        const ids = await getNewsUnreadSession(ctx.from.id);
        if (ids) {
          const available = new Map(feed.stories.map((story) => [story.id, story]));
          stories = ids.flatMap((id) => available.has(id) ? [available.get(id)!] : []);
        }
      }
      const index = stories.findIndex((story) => story.id === ctx.match[2]);
      if (index < 0) {
        await showNewsList(ctx, feed, listKind);
        return;
      }
      await showNewsCard(ctx, feed, stories, index, listKind);
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery(/^news:open:([a-f0-9]{16})$/, async (ctx) => {
    await ctx.answerCallbackQuery();
    try {
      const feed = await getNewsFeed();
      const index = feed.stories.findIndex((item) => item.id === ctx.match[1]);
      if (index < 0) {
        await renderNewsHome(ctx);
        return;
      }
      await showNewsCard(ctx, feed, feed.stories, index, "all");
    } catch (error) {
      await reportNewsError(ctx, error);
    }
  });

  // ذخیره/حذف از ذخیره‌ها: فقط برچسب دکمه عوض می‌شود و بقیه‌ی کیبورد (قبلی/بعدی و ...) دست‌نخورده می‌ماند
  bot.callbackQuery(/^news:favorite:([a-f0-9]{16})$/, async (ctx) => {
    try {
      const storyId = ctx.match[1];
      const favorited = await toggleNewsFavorite(ctx.from.id, storyId);
      await ctx.answerCallbackQuery({ text: favorited ? "⭐ ذخیره شد" : "از ذخیره‌ها در اومد" });

      const message = ctx.callbackQuery.message;
      const rows =
        message && "reply_markup" in message ? message.reply_markup?.inline_keyboard : undefined;
      if (!rows) return;
      const target = `news:favorite:${storyId}`;
      const inline_keyboard = rows.map((row) =>
        row.map((button) =>
          "callback_data" in button && button.callback_data === target
            ? { ...button, text: favorited ? "⭐ ذخیره شد" : "☆ ذخیره‌ش کن" }
            : button
        )
      );
      await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard } }).catch((e) => {
        if (!isNotModified(e)) throw e;
      });
    } catch (error) {
      await ctx.answerCallbackQuery().catch(() => {});
      await reportNewsError(ctx, error);
    }
  });

  bot.callbackQuery("news:reads:clear", async (ctx) => {
    await ctx.answerCallbackQuery();
    await renderNewsScreen(ctx, "🗑 تاریخچهٔ خوانده‌ها پاک بشه؟ ذخیره‌ها حذف نمی‌شن.",
      new InlineKeyboard().text("✅ بله، پاک کن", "news:reads:clear:ok").text("✖️ انصراف", "news:settings"));
  });
  bot.callbackQuery("news:reads:clear:ok", async (ctx) => {
    await ctx.answerCallbackQuery({ text: "تاریخچه پاک شد." });
    try { await clearNewsReads(ctx.from.id); await renderNewsSettings(ctx); }
    catch (error) { await reportNewsError(ctx, error); }
  });

  bot.callbackQuery("news:alerts", async (ctx) => {
    try {
      const { enabled, noSelection } = await toggleNewsAlerts(ctx.from.id);
      await ctx.answerCallbackQuery(noSelection
        ? { text: "اول یه دسته رو انتخاب کن.", show_alert: true }
        : { text: enabled ? "🔔 ارسال خودکار روشن شد." : "🔕 ارسال خودکار خاموش شد." });
      await renderNewsSettings(ctx);
    } catch (error) {
      await ctx.answerCallbackQuery().catch(() => {});
      await reportNewsError(ctx, error);
    }
  });

  // @deprecated: numeric offsets in old messages no longer identify a stable story.
  bot.callbackQuery(/^news:view:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery({ text: "این دکمه قدیمیه؛ فهرست تازه رو باز کن." });
    await renderNewsHome(ctx);
  });

  // ================= جستجوی ارز =================

  // دستورهای حذف‌شده (مثل /menu، /prices، /admin، /user، /admins و ...) نباید
  // به اشتباه در جستجوی ارز پردازش شوند؛ ربات فقط /start، /help و /comment دارد.
  bot.on("message:text", async (ctx, next) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/") && !/^\/(start|help|comment)(?:@\w+)?(?:\s|$)/i.test(text)) {
      return void (await ctx.reply("⚠️ این دستور وجود ندارد.\nهمهٔ بخش‌ها از دکمه‌های پایین صفحه باز می‌شن.", {
        reply_markup: await menuFor(ctx),
      }));
    }
    return next();
  });

  // دکمه‌ی بروزرسانی کارت ارز
  bot.callbackQuery(/^coin:(.+)$/, async (ctx) => {
    try {
      const coin = await findCoin(ctx.match[1], { byId: true });
      if (!coin) return void (await ctx.answerCallbackQuery({ text: "🤷 ارزی پیدا نشد" }));
      const watchlist = await getWatchlist(ctx.from.id);
      await ctx.editMessageText(formatCoin(coin), {
        ...HTML,
        ...NO_PREVIEW,
        reply_markup: coinKb(cryptoCoin(coin), watchlist.some((item) => item.id === coin.id)),
      });
      await ctx.answerCallbackQuery({ text: "✅ تازه شد" });
    } catch (e) {
      if (!isNotModified(e)) console.error("coin refresh error:", e);
      await ctx.answerCallbackQuery({
        text: isNotModified(e) ? "تازه‌تر از این نیست" : "😕 اطلاعات نیومد",
      });
    }
  });

  // متن آزاد: نام یا نماد ارز (باید بعد از همه‌ی hears/commandها بیاید)
  bot.on("message:text", async (ctx) => {
    const userId = ctx.from.id;
    const mode = await getMode(userId);
    if (mode === "news_search") {
      const query = ctx.message.text.trim().slice(0, 100);
      if (Array.from(query).length < 2) return void await ctx.reply("حداقل ۲ نویسه برای جست‌وجو بفرست.");
      await setMode(userId, `news_results:${encodeURIComponent(query)}`);
      try { await showNewsList(ctx, await getNewsFeed(), "search"); }
      catch (error) { await reportNewsError(ctx, error); }
      return;
    }
    if (mode === "downloader") {
      return void (await handleDownloaderText(ctx));
    }
    if (mode === "music") {
      // در حالت موزیک، لینک اینستا/تیک‌تاک به دانلودر می‌رود
      if (parseDownloaderLinkShared(ctx.message.text.trim())) {
        return void (await handleDownloaderText(ctx));
      }
      return void (await handleMusicText(ctx));
    }
    // خارج از حالت‌ها: لینک اینستاگرام/تیک‌تاک مستقیم همان‌جا پردازش می‌شود
    if (parseDownloaderLinkShared(ctx.message.text.trim())) {
      if (await isFeatureEnabled("downloader")) {
        return void (await handleDownloaderText(ctx));
      }
    }
    if (mode === "crypto_calculator") {
      if (!(await isFeatureEnabled("coin")) && !(await isAdminUser(userId))) {
        await clearMode(userId);
        return void (await ctx.reply("⏸ بخش ارزها فعلاً غیرفعاله."));
      }
      const match = /^\s*(\d+(?:[.,]\d+)?)\s*([a-zA-Z]{2,20})\s*$/.exec(ctx.message.text);
      if (!match) {
        return void (await ctx.reply("⚠️ فرمت درست: <code>2.5 BTC</code> یا <code>100 usdt</code>\nبرای خروج: 🏠 <b>منوی اصلی</b>", HTML));
      }
      const amount = Number(match[1].replace(",", "."));
      const coin = await findCoin(match[2]);
      if (!coin || !Number.isFinite(amount) || amount <= 0) {
        return void (await ctx.reply("⚠️ مقدار یا نماد درست نیست.\nنمونه: <code>2.5 BTC</code>", HTML));
      }
      await clearMode(userId);
      const total = amount * coin.usd;
      return void (await ctx.reply(
        [
          "🧮 <b>🧮مقایسه دو ارز</b>",
          "",
          `${amount.toLocaleString("en-US", { maximumFractionDigits: 8 })} ${escapeHtml(coin.symbol)} × $${coin.usd.toLocaleString("en-US", { maximumFractionDigits: 8 })}`,
          `= <b>$${total.toLocaleString("en-US", { maximumFractionDigits: 8 })}</b>`,
        ].join("\n"),
        HTML
      ));
    }
    const pendingAlert = await getPendingPriceAlert(userId);
    if (pendingAlert) {
      if (!(await isFeatureEnabled("coin")) && !(await isAdminUser(userId))) {
        await clearPendingPriceAlert(userId);
        return void (await ctx.reply("⏸ بخش ارزها فعلاً غیرفعاله."));
      }
      const price = parsePriceInput(ctx.message.text.trim());
      if (price === null) {
        return void (await ctx.reply("⚠️ فقط یه عدد مثبت به دلار بفرست.\nنمونه: <code>65000</code>", HTML));
      }
      const alert = await createPriceAlert(userId, { ...pendingAlert, price });
      await clearPendingPriceAlert(userId);
      if (!alert) {
        return void (await ctx.reply("🔔 سقف هشدارها ۱۰ تاست.\nاول یکی رو حذف کن، بعد ادامه بده.", {
          ...HTML,
          reply_markup: new InlineKeyboard().text("🔔 مدیریت هشدارها", "prices:alerts"),
        }));
      }
      return void (await ctx.reply(`✅ هشدارت ثبت شد: ${formatAlert(alert)}`, {
        ...HTML,
        reply_markup: new InlineKeyboard().text("🔔 مدیریت هشدارها", "prices:alerts"),
      }));
    }

    const raw = ctx.message.text.trim();

    // 🛟 تور نجات: هر دکمهٔ منو باید همین‌جا جواب بگیرد.
    // اگر هندلرِ دکمه به هر دلیلی ثبت/اجرا نشود، این بلوک از سقوط به
    // «برای دیدن بخش‌ها از دکمه‌های پایین صفحه استفاده کن» جلوگیری می‌کند.
    // (باگ واقعی: دکمهٔ «⚙️ تنظیمات» بی‌صدا همین‌جا گم می‌شد)
    const MENU_SAFETY: Record<string, (c: Context) => Promise<void>> = {
      [BTN.settings]: openAdminPanel,
      [BTN.prices]: async (c) => {
        await resetState(c);
        await c.reply("💰 <b>قیمت ارزها</b>\nاسم یا نماد ارز رو بفرست یا از دکمه‌ها استفاده کن:", {
          ...HTML,
          reply_markup: cryptoMenu(),
        });
      },
      [BTN.feedback]: async (c) => {
        await resetState(c);
        await c.reply("📮 <b>نظرت چیه؟</b>\nانتقاد یا پیشنهادت رو همین‌جا بنویس:", {
          ...HTML,
          reply_markup: cancelMenu("نظرت رو بنویس و بفرست ✍️"),
        });
      },
      [BTN.news]: async (c) => {
        await resetState(c);
        await c.reply(newsHomeText(), { ...HTML, reply_markup: newsHomeKb() });
      },
      [BTN.menu]: async (c) => {
        await showHome(c);
      },
    };
    const safety = MENU_SAFETY[raw];
    if (safety) {
      return void (await safety(ctx));
    }

    // نام فارسی شناخته‌شده به شناسه‌ی CoinGecko تبدیل می‌شود
    const query = FA_COINS[normalizeFa(raw)] ?? raw;

    // فقط ورودی لاتین کوتاه (یا نام فارسی شناخته‌شده) را به‌عنوان ارز بررسی کن
    if (!SETTINGS.coinQueryPattern.test(query)) {
      return void (await ctx.reply("👇 برای دیدن بخش‌ها از دکمه‌های پایین صفحه استفاده کن.", {
        reply_markup: await menuFor(ctx),
      }));
    }

    // سهمیه‌ی روزانه‌ی جستجوی ارز (ادمین‌ها معاف)
    const uid = ctx.from.id;
    if (!(await isFeatureEnabled("coin")) && !(await isAdminUser(uid))) {
      return void (await ctx.reply("⏸ جستجوی ارز فعلاً غیرفعاله."));
    }
    let consumed = false;
    if (!(await isAdminUser(uid))) {
      const q = await consumeQuota(uid, "coin");
      if (!q.allowed) {
        return void (await ctx.reply(quotaExceededMessage("coin"), HTML));
      }
      consumed = true;
    }

    // اگر ارز پیدا نشد یا خطا شد، سهمیه برمی‌گردد
    const refund = async () => {
      if (consumed) await refundQuota(uid, "coin").catch((e) => console.error("refund error:", e));
    };

    await ctx.replyWithChatAction("typing");
    try {
      const coin = await findCoin(query);
      if (!coin) {
        await refund();
        return void (await ctx.reply("🔎 این ارز رو پیدا نکردم.\nاسم یا نماد رو دوباره بنویس.", {
          reply_markup: await menuFor(ctx),
        }));
      }
      await ctx.reply(formatCoin(coin), {
        ...HTML,
        ...NO_PREVIEW,
        reply_markup: coinKb(cryptoCoin(coin), (await getWatchlist(uid)).some((item) => item.id === coin.id)),
      });
    } catch (e) {
      console.error("coin lookup error:", e);
      await refund();
      await ctx.reply("😕 این ارز الان نمی‌رسه.\nچند لحظه دیگه دوباره بزن.");
    }
  });

  bot.catch(async (err) => {
    console.error("Bot error:", err);
    await logOperationalError("telegram.bot", err.error);
  });

  _bot = bot;
  globalForBot.__telegramBot = bot;
  return bot;
}
