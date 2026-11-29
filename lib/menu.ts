const DEFS = {
  help: { emoji: "❓", text: "راهنما" },
  feedback: { emoji: "📮", text: "انتقادات و پیشنهادات" },
  prices: { emoji: "💰", text: "رمزارزها" },
  voice: { emoji: "🎙", text: "ویس به متن" },
  music: { emoji: "🎵", text: "موزیک و شزم" },
  news: { emoji: "📰", text: "اخبار روز" },
  mediaStickers: { emoji: "🎨", text: "استیکر و گیف" },
  mediaVideoNote: { emoji: "📽️", text: "ویدیو مسیج" },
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
  news: label("news"),
  mediaStickers: label("mediaStickers"),
  mediaVideoNote: label("mediaVideoNote"),
  settings: label("settings"),
  menu: label("menu"),
  cryptoMarket: "وضعیت بازار 📈",
  cryptoFearGreed: "شاخص ترس و طمع 😨",
  cryptoMarketCap: "حجم کل مارکت 💰",
  cryptoDominance: "دامیننس بیت‌کوین 👑",
  cryptoGainers: "بیشترین رشد (24H) 📈",
  cryptoLosers: "بیشترین ریزش (24H) 📉",
  cryptoTop: "ارزهای برتر 🏆",
  cryptoTrending: "ارزهای ترند 🔥",
  cryptoPopular: "محبوب‌ترین‌ها 👀",
  cryptoUsdt: "قیمت تتر امروز 💲",
  cryptoCalculator: "محاسبه قیمت یک ارز 🧮",
} as const;

/**
 * همهٔ کارهای ربات فقط با همین دکمه‌ها انجام می‌شود؛
 * هیچ دستوری (/) به‌جز /start و /help وجود ندارد.
 * «تنظیمات» برای همه نمایش داده می‌شود تا ادمین‌ها همیشه راه ورود به پنل را داشته باشند.
 */
export function mainMenu(_isAdmin = false) {
  const keyboard = [
    [BTN.voice, BTN.music],
    [BTN.news, BTN.prices],
    [BTN.mediaVideoNote, BTN.mediaStickers],
    [BTN.feedback, BTN.help],
    [BTN.settings],
  ];

  return {
    keyboard,
    resize_keyboard: true,
    input_field_placeholder: "menu",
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
    input_field_placeholder: "نام یا نماد رمزارز را بنویس",
  };
}
