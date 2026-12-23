const DEFS = {
  help: { emoji: "❓", text: "راهنما" },
  feedback: { emoji: "📮", text: "نظرت چیه؟" },
  prices: { emoji: "💰", text: "قیمت ارزها" },
  voice: { emoji: "🎙", text: "ویس ⟵ متن" },
  music: { emoji: "🎧", text: "دانلودر  Spotify & SoundCloud" },
  news: { emoji: "📰", text: "خبرهای امروز" },
  mediaStickers: { emoji: "✨", text: "Sticker | GIF" },
  mediaVideoNote: { emoji: "🪄", text: "ویدئو مسیج بساز" },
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
  downloader: "⚡️ دانلودر  Instagram & TikTok",
  news: label("news"),
  mediaStickers: label("mediaStickers"),
  mediaVideoNote: label("mediaVideoNote"),
  settings: label("settings"),
  menu: label("menu"),
  cancel: "✖️ لغو",
  musicQuality: "🎚 کیفیت موزیک",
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
 * برچسب قبلی دکمه‌ها ← برچسب فعلی. تلگرام کیبورد قبلی را تا وقتی ربات کیبورد تازه
 * نفرستد در چت کاربر نگه می‌دارد، پس دکمهٔ قدیمی باید همان کار دکمهٔ جدید را بکند.
 */
export const OLD_BTN_LABELS = new Map<string, string>([
  ["⚡️دانلودر  Insta & TikTok", BTN.downloader],
  ["🎧 دانلودر Spotify", BTN.music],
]);

/**
 * دستورهای /start، /help و /comment در منوی دستورهای تلگرام قرار دارند.
 * گزینهٔ پنل مدیریت فقط در کیبورد ادمین‌ها نمایش داده می‌شود.
 */
export function mainMenu(isAdmin = false) {
  const keyboard = [
    [BTN.downloader],
    [BTN.music],
    [BTN.mediaVideoNote, BTN.voice],
    [BTN.mediaStickers],
    [BTN.prices, BTN.news],
    ...(isAdmin ? [[BTN.settings]] : []),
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

/** منوی بخش موزیک — انتخاب «فقط ۳۲۰ واقعی» یا «بهترین نسخهٔ موجود» + لغو */
export function musicMenu(placeholder = "اسم آهنگ، شعر، ویس یا لینک بفرست 🎵") {
  return {
    keyboard: [[BTN.musicQuality], [BTN.cancel]],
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
