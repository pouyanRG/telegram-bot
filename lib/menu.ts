const DEFS = {
  help: { emoji: "❓", text: "راهنما" },
  feedback: { emoji: "📮", text: "نظرت چیه؟" },
  prices: { emoji: "💰", text: "قیمت ارزها" },
  voice: { emoji: "🎙", text: "ویس ⟵ متن" },
  music: { emoji: "🎵", text: "موزیک یاب" },
  downloader: { emoji: "📥", text: "دانلودر" },
  news: { emoji: "📰", text: "خبرهای امروز" },
  mediaStickers: { emoji: "🎨", text: "استیکر و گیف بساز" },
  mediaVideoNote: { emoji: "📽️", text: "ویدیو مسیج بساز" },
  settings: { emoji: "⚙️", text: "تنظیمات" },
  menu: { emoji: "🏠", text: "منوی اصلی" },
} as const;

type Key = keyof typeof DEFS;

const label = (key: Key) => `${DEFS[key].emoji} ${DEFS[key].text}`;

export const BTN = {
  help: label("help"),
  feedback: label("feedback"),
  prices: label("prices"),
  voice: label("voice"),
  music: label("music"),
  downloader: label("downloader"),
  news: label("news"),
  mediaStickers: label("mediaStickers"),
  mediaVideoNote: label("mediaVideoNote"),
  settings: label("settings"),
  menu: label("menu"),
  cancel: "✖️ لغو",
  cryptoMarket: "📈 وضعیت بازار",
  cryptoFearGreed: "😨 ترس یا طمع؟",
  cryptoMarketCap: "💰 حجم بازار",
  cryptoDominance: "👑 سهم بازار بیت‌کوین",
  cryptoGainers: "🚀 چی بیشتر رشد کرد؟",
  cryptoLosers: "📉 چی بیشتر افت کرد؟",
  cryptoTop: "🏆 ارزهای برتر",
  cryptoTrending: "🔥 ترندها",
  cryptoPopular: "👀 محبوب‌ترین‌ها",
  cryptoUsdt: "💵 قیمت تتر",
  cryptoCalculator: "🧮مقایسه دو ارز",
} as const;

/**
 * همهٔ کارهای ربات فقط با همین دکمه‌ها انجام می‌شود؛
 * هیچ دستوری (/) به‌جز /start و /help وجود ندارد.
 * «تنظیمات» برای همه نمایش داده می‌شود تا ادمین‌ها همیشه راه ورود به پنل را داشته باشند.
 */
export function mainMenu(_isAdmin = false) {
  const keyboard = [
    [BTN.voice, BTN.music],
    [BTN.downloader],
    [BTN.news, BTN.prices],
    [BTN.mediaVideoNote, BTN.mediaStickers],
    [BTN.feedback, BTN.help],
    [BTN.settings],
  ];

  return {
    keyboard,
    resize_keyboard: true,
    input_field_placeholder: "یکی از دکمه‌ها رو بزن ✨",
  };
}

/** منوی تک‌دکمه‌ای لغو برای بخش‌های حالت‌دار (ویس، موزیک، نظرات، استیکر، ویدیو مسیج) */
export function cancelMenu(placeholder = "برای خروج، «✖️ لغو» رو بزن") {
  return {
    keyboard: [[BTN.cancel]],
    resize_keyboard: true,
    input_field_placeholder: placeholder,
  };
}

/** منوی بخش دانلودر (اینستاگرام / تیک‌تاک) — فقط دکمهٔ لغو برای بازگشت */
export function downloaderMenu(placeholder = "لینک اینستاگرام یا تیک‌تاک بفرست 📥") {
  return {
    keyboard: [[BTN.cancel]],
    resize_keyboard: true,
    input_field_placeholder: placeholder,
  };
}

/** منوی زمینه‌ای بخش رمزارزها؛ دقیقاً پس از ورود به این بخش جای منوی اصلی را می‌گیرد. */
export function cryptoMenu() {
  return {
    keyboard: [
      [BTN.cryptoMarket, BTN.cryptoFearGreed],
      [BTN.cryptoMarketCap, BTN.cryptoDominance],
      [BTN.cryptoLosers, BTN.cryptoGainers],
      [BTN.cryptoTop, BTN.cryptoTrending, BTN.cryptoPopular],
      [BTN.cryptoCalculator, BTN.cryptoUsdt],
      [BTN.menu],
    ],
    resize_keyboard: true,
    input_field_placeholder: "مثلاً btc یا سولانا رو بنویس 🔍",
  };
}
