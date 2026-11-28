import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { cache } from "./schema";
import { SETTINGS } from "./config";

const COINS = [
  { id: "bitcoin", symbol: "BTC" },
  { id: "ethereum", symbol: "ETH" },
  { id: "binancecoin", symbol: "BNB" },
  { id: "ripple", symbol: "XRP" },
  { id: "cardano", symbol: "ADA" },
  { id: "solana", symbol: "SOL" },
  { id: "dogecoin", symbol: "DOGE" },
  { id: "tron", symbol: "TRX" },
  { id: "sui", symbol: "SUI" },
  { id: "avalanche-2", symbol: "AVAX" },
  { id: "whitebit", symbol: "WBT" },
  { id: "leo-token", symbol: "LEO" },
  { id: "zcash", symbol: "ZEC" },
  { id: "hyperliquid", symbol: "HYPE" },
  { id: "monero", symbol: "XMR" },
  { id: "chainlink", symbol: "LINK" },
  { id: "the-open-network", symbol: "TON" },
];

const CACHE_KEY = "market";

export type Snapshot = {
  coins: Record<string, { usd: number; usd_24h_change?: number }>;
  global?: { marketCap: number; volume: number; btcDom: number; ethDom: number; active: number };
  fng?: { value: number; label: string };
  usdtToman?: number;
};

// ---------- کش دیتابیس ----------

async function readCache<T>(key: string) {
  const [row] = await getDb().select().from(cache).where(eq(cache.key, key));
  return row ? { data: row.data as T, updatedAt: row.updatedAt } : null;
}

async function writeCache(key: string, data: unknown, now = new Date()) {
  await getDb()
    .insert(cache)
    .values({ key, data, updatedAt: now })
    .onConflictDoUpdate({ target: cache.key, set: { data, updatedAt: now } });
}

// ---------- دریافت داده ----------

async function getJson(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(SETTINGS.fetchTimeoutMs) });
  if (!res.ok) throw new Error(`${url} -> ${res.status}`);
  return res.json();
}

function cgHeaders() {
  const h: Record<string, string> = {};
  if (process.env.COINGECKO_API_KEY) h["x-cg-demo-api-key"] = process.env.COINGECKO_API_KEY;
  return h;
}

async function fetchSnapshot(): Promise<Snapshot> {
  const headers = cgHeaders();
  const ids = COINS.map((c) => c.id).join(",");

  const [coins, glob, fng, nobitex] = await Promise.allSettled([
    getJson(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true`,
      headers
    ),
    getJson("https://api.coingecko.com/api/v3/global", headers),
    getJson("https://api.alternative.me/fng/"),
    getJson("https://api.nobitex.ir/market/stats?srcCurrency=usdt&dstCurrency=rls"),
  ]);

  if (coins.status === "rejected") throw coins.reason;

  const snap: Snapshot = { coins: coins.value };

  if (glob.status === "fulfilled") {
    const g = glob.value.data;
    snap.global = {
      marketCap: g.total_market_cap.usd,
      volume: g.total_volume.usd,
      btcDom: g.market_cap_percentage.btc,
      ethDom: g.market_cap_percentage.eth,
      active: g.active_cryptocurrencies,
    };
  }
  if (fng.status === "fulfilled") {
    const d = fng.value.data?.[0];
    if (d) snap.fng = { value: Number(d.value), label: d.value_classification };
  }
  if (nobitex.status === "fulfilled") {
    const rial = Number(nobitex.value.stats?.["usdt-rls"]?.latest);
    if (rial > 0) snap.usdtToman = Math.round(rial / 10);
  }
  return snap;
}

type PricesResult = { data: Snapshot; updatedAt: Date };

async function loadPrices(): Promise<PricesResult> {
  const row = await readCache<Snapshot>(CACHE_KEY);

  if (row && Date.now() - row.updatedAt.getTime() < SETTINGS.pricesTtlMs) {
    return { data: row.data, updatedAt: row.updatedAt };
  }

  try {
    const data = await fetchSnapshot();
    const now = new Date();
    await writeCache(CACHE_KEY, data, now);
    return { data, updatedAt: now };
  } catch (e) {
    console.error("Market fetch error:", e);
    if (row) return { data: row.data, updatedAt: row.updatedAt };
    throw e;
  }
}

// درخواست‌های همزمان در همین instance یک fetch مشترک دارند (ضد هجوم به CoinGecko)
let _pricesInflight: Promise<PricesResult> | null = null;

export function getPrices(): Promise<PricesResult> {
  return (_pricesInflight ??= loadPrices().finally(() => {
    _pricesInflight = null;
  }));
}

export async function getCoinPrices(ids: string[]) {
  const uniqueIds = [...new Set(ids.filter((id) => /^[a-z0-9-]+$/.test(id)))];
  const chunks = Array.from({ length: Math.ceil(uniqueIds.length / 50) }, (_, index) =>
    uniqueIds.slice(index * 50, (index + 1) * 50)
  );
  const results = await Promise.all(
    chunks.map((chunk) =>
      getJson(
        `https://api.coingecko.com/api/v3/simple/price?ids=${chunk.join(",")}&vs_currencies=usd`,
        cgHeaders()
      )
    )
  );
  return Object.assign({}, ...results) as Record<string, { usd: number }>;
}

// ---------- ابزارهای قالب‌بندی ----------

// طبق مستندات تلگرام: < > & باید escape شوند
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const RLM = "\u200F"; // برای راست‌چین ماندن خط‌های فارسی

const fmtPrice = (n: number) =>
  n >= 10000
    ? n.toLocaleString("en-US", { maximumFractionDigits: 0 })
    : n >= 0.01
      ? n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : n.toFixed(6);

function fmtUsd(n: number) {
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} تریلیون دلار`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} میلیارد دلار`;
  return `${(n / 1e6).toFixed(1)} میلیون دلار`;
}

const pctText = (ch?: number) =>
  ch === undefined ? "" : `${ch >= 0 ? "+" : ""}${ch.toFixed(2)}%`;

function gauge(v: number) {
  const filled = Math.max(0, Math.min(10, Math.round(v / 10)));
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

const FNG_FA: Record<string, { text: string; icon: string }> = {
  "Extreme Fear": { text: "ترس شدید", icon: "🟥" },
  Fear: { text: "ترس", icon: "🟧" },
  Neutral: { text: "خنثی", icon: "🟨" },
  Greed: { text: "طمع", icon: "🟩" },
  "Extreme Greed": { text: "طمع شدید", icon: "🟩" },
};

// ---------- پیام بازار (parse_mode: HTML) ----------

export function formatPrices(s: Snapshot, updatedAt?: Date) {
  const rows = COINS.map((c) => ({ symbol: c.symbol, p: s.coins[c.id] })).filter(
    (r) => r.p
  );

  // جدول تراز‌شده (داخل <pre>)
  const table = rows
    .map(({ symbol, p }) => {
      const ch = p.usd_24h_change;
      const dot = ch === undefined ? "⚪️" : ch >= 0 ? "🟢" : "🔴";
      return `${dot} ${esc(symbol).padEnd(5)} ${("$" + fmtPrice(p.usd)).padStart(11)} ${pctText(ch).padStart(8)}`;
    })
    .join("\n");

  // برترین رشد و افت
  const sorted = rows
    .filter((r) => r.p.usd_24h_change !== undefined)
    .sort((a, b) => b.p.usd_24h_change! - a.p.usd_24h_change!);
  const best = sorted[0];
  const worst = sorted[sorted.length - 1];

  const time = (updatedAt ?? new Date()).toLocaleTimeString("fa-IR", {
    timeZone: "Asia/Tehran",
    hour: "2-digit",
    minute: "2-digit",
  });

  const out: string[] = [
    `${RLM}📊 <b>وضعیت بازار ارزهای دیجیتال</b>`,
    `${RLM}🕒 بروزرسانی: ${time}`,
    "",
    `<pre>${table}</pre>`,
  ];

  // اسپویلر: فقط مقدار مخفی است و برچسب دیده می‌شود
  if (best && worst && best.symbol !== worst.symbol) {
    const LRM = "\u200E"; // برای جلوگیری از به‌هم‌ریختگی متن انگلیسی داخل جمله‌ی فارسی
    const worstCh = worst.p.usd_24h_change!;
    const worstLabel = worstCh < 0 ? "بیشترین افت" : "کمترین رشد";
    const worstIcon = worstCh < 0 ? "🩸" : "🐢";

    out.push(
      "",
      `${RLM}🎯 <b>برترین‌های ۲۴ ساعت</b> <i>(برای دیدن لمس کن)</i>`,
      `${RLM}🚀 بیشترین رشد: <tg-spoiler>${LRM}${esc(best.symbol)} ${pctText(best.p.usd_24h_change)}${LRM}</tg-spoiler>`,
      `${RLM}${worstIcon} ${worstLabel}: <tg-spoiler>${LRM}${esc(worst.symbol)} ${pctText(worstCh)}${LRM}</tg-spoiler>`
    );
  }

  // نمای کلی بازار: بلاک‌کوت جمع‌شونده (داخل آن هیچ بلاک‌کوت یا pre دیگری نیست)
  if (s.global) {
    const g = s.global;
    out.push(
      "",
      [
        `<blockquote expandable>${RLM}🌐 <b>نمای کلی بازار</b>`,
        `${RLM}💰 مارکت‌کپ: ${fmtUsd(g.marketCap)}`,
        `${RLM}🪙 آلت‌کوین‌ها: ${fmtUsd(g.marketCap * (1 - g.btcDom / 100))}`,
        `${RLM}🔄 حجم معاملات: ${fmtUsd(g.volume)}`,
        `${RLM}🟠 دامیننس بیت‌کوین: ${g.btcDom.toFixed(2)}%`,
        `${RLM}⚪️ دامیننس اتریوم: ${g.ethDom.toFixed(2)}%`,
        `${RLM}🟡 ارزهای فعال: ${g.active.toLocaleString("en-US")}+</blockquote>`,
      ].join("\n")
    );
  }

  if (s.fng) {
    const f = FNG_FA[s.fng.label] ?? { text: esc(s.fng.label), icon: "⬜️" };
    out.push(
      "",
      `${RLM}${f.icon} <b>شاخص ترس و طمع:</b> ${s.fng.value} (${f.text})`,
      `<code>${gauge(s.fng.value)}</code>`
    );
  }

  if (s.usdtToman) {
    out.push("", `${RLM}💵 <b>قیمت تتر: ${s.usdtToman.toLocaleString("fa-IR")} تومان</b>`);
  }

  out.push(
    "",
    "<blockquote>برای دریافت اطلاعات و مشخصات و نمودار ارزهای دیجیتال، نام یا نماد آن را ارسال کنید</blockquote>"
  );
  return out.join("\n");
}

export function formatTopMovers(s: Snapshot, direction: "gainers" | "losers") {
  const rows = COINS.map((coin) => ({ symbol: coin.symbol, price: s.coins[coin.id] }))
    .filter((row) => row.price?.usd_24h_change !== undefined)
    .sort((a, b) =>
      direction === "gainers"
        ? b.price.usd_24h_change! - a.price.usd_24h_change!
        : a.price.usd_24h_change! - b.price.usd_24h_change!
    )
    .slice(0, 5);
  const title = direction === "gainers" ? "بیشترین رشد ۲۴ ساعت" : "بیشترین افت ۲۴ ساعت";
  const lines = rows.map(({ symbol, price }) =>
    `${RLM}${direction === "gainers" ? "🟢" : "🔴"} <b>${esc(symbol)}</b>  $${fmtPrice(price.usd)}  ${pctText(price.usd_24h_change)}`
  );
  return [`${RLM}🏆 <b>${title}</b>`, "", ...lines].join("\n");
}

export type CryptoQuickView =
  | "fear-greed"
  | "market-cap"
  | "bitcoin-dominance"
  | "top"
  | "trending"
  | "popular"
  | "usdt";

export function formatCryptoQuickView(snapshot: Snapshot, view: CryptoQuickView) {
  const rows = COINS.map((coin) => ({ ...coin, price: snapshot.coins[coin.id] })).filter(
    (coin) => coin.price
  );
  const global = snapshot.global;

  if (view === "fear-greed") {
    const fearGreed = snapshot.fng;
    if (!fearGreed) return "😨 <b>شاخص ترس و طمع</b>\n\nدادهٔ این شاخص فعلاً در دسترس نیست.";
    const translated = FNG_FA[fearGreed.label] ?? { text: esc(fearGreed.label), icon: "⬜️" };
    return [
      "😨 <b>شاخص ترس و طمع</b>",
      "",
      `${translated.icon} وضعیت فعلی: <b>${translated.text}</b>`,
      `امتیاز: <b>${fearGreed.value} از ۱۰۰</b>`,
      `<code>${gauge(fearGreed.value)}</code>`,
    ].join("\n");
  }

  if (view === "market-cap") {
    if (!global) return "💰 <b>حجم کل مارکت</b>\n\nدادهٔ بازار جهانی فعلاً در دسترس نیست.";
    return [
      "💰 <b>حجم کل مارکت</b>",
      "",
      `ارزش کل بازار: <b>${fmtUsd(global.marketCap)}</b>`,
      `حجم معاملات ۲۴ ساعت: <b>${fmtUsd(global.volume)}</b>`,
      `ارزهای فعال: <b>${global.active.toLocaleString("fa-IR")}</b>`,
    ].join("\n");
  }

  if (view === "bitcoin-dominance") {
    if (!global) return "👑 <b>دامیننس بیت‌کوین</b>\n\nدادهٔ بازار جهانی فعلاً در دسترس نیست.";
    return [
      "👑 <b>دامیننس بیت‌کوین</b>",
      "",
      `بیت‌کوین: <b>${global.btcDom.toFixed(2)}%</b>`,
      `اتریوم: <b>${global.ethDom.toFixed(2)}%</b>`,
      `آلت‌کوین‌ها: <b>${(100 - global.btcDom).toFixed(2)}%</b>`,
    ].join("\n");
  }

  if (view === "usdt") {
    return snapshot.usdtToman
      ? `💲 <b>قیمت تتر امروز</b>\n\nهر تتر: <b>${snapshot.usdtToman.toLocaleString("fa-IR")} تومان</b>`
      : "💲 <b>قیمت تتر امروز</b>\n\nدادهٔ تتر فعلاً در دسترس نیست.";
  }

  const ordered = [...rows].sort((left, right) => {
    const leftChange = left.price!.usd_24h_change ?? 0;
    const rightChange = right.price!.usd_24h_change ?? 0;
    if (view === "trending") return rightChange - leftChange;
    if (view === "popular") return Math.abs(rightChange) - Math.abs(leftChange);
    return COINS.findIndex((coin) => coin.id === left.id) - COINS.findIndex((coin) => coin.id === right.id);
  });
  const title = view === "top" ? "🏆 ارزهای برتر" : view === "trending" ? "🔥 ارزهای ترند" : "👀 محبوب‌ترین‌ها";
  const subtitle = view === "trending" ? "بر پایهٔ بیشترین رشد در میان ارزهای منتخب" : "";
  const list = ordered.slice(0, 8).map((coin, index) => {
    const change = coin.price!.usd_24h_change;
    return `${index + 1}. <b>${coin.symbol}</b> · $${fmtPrice(coin.price!.usd)}${change === undefined ? "" : ` · ${pctText(change)}`}`;
  });
  return [title, subtitle, "", ...list].filter(Boolean).join("\n");
}

// ---------- جستجوی تک‌ارز ----------

export type CoinInfo = {
  id: string;
  name: string;
  symbol: string;
  usd: number;
  change1h?: number;
  change24h?: number;
  change7d?: number;
  change30d?: number;
  high24h?: number;
  low24h?: number;
  marketCap?: number;
  volume24h?: number;
  rank?: number;
};

async function marketsById(id: string): Promise<CoinInfo | null> {
  const arr = await getJson(
    `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${encodeURIComponent(id)}&price_change_percentage=1h%2C24h%2C7d%2C30d`,
    cgHeaders()
  );
  const d = arr?.[0];
  if (!d) return null;
  return {
    id: d.id,
    name: d.name,
    symbol: String(d.symbol).toUpperCase(),
    usd: d.current_price,
    change1h: d.price_change_percentage_1h_in_currency ?? undefined,
    change24h: d.price_change_percentage_24h ?? undefined,
    change7d: d.price_change_percentage_7d_in_currency ?? undefined,
    change30d: d.price_change_percentage_30d_in_currency ?? undefined,
    high24h: d.high_24h ?? undefined,
    low24h: d.low_24h ?? undefined,
    marketCap: d.market_cap ?? undefined,
    volume24h: d.total_volume ?? undefined,
    rank: d.market_cap_rank ?? undefined,
  };
}

async function lookupCoin(q: string, byId: boolean): Promise<CoinInfo | null> {
  const key = `coin:${byId ? "id" : "q"}:${q}`;

  // کش در دیتابیس است تا بین instanceهای serverless مشترک باشد
  const hit = await readCache<{ value: CoinInfo | null }>(key).catch(() => null);
  if (hit && Date.now() - hit.updatedAt.getTime() < SETTINGS.coinTtlMs) {
    return hit.data.value;
  }

  let value: CoinInfo | null = null;

  if (byId) {
    value = await marketsById(q);
  } else {
    const known = COINS.find((c) => c.symbol.toLowerCase() === q || c.id === q);
    let id = known?.id;
    if (!id) {
      const r = await getJson(
        `https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(q)}`,
        cgHeaders()
      );
      id = r?.coins?.[0]?.id;
    }
    if (id) value = await marketsById(id);
  }

  await writeCache(key, { value }).catch((e) => console.error("coin cache write error:", e));
  return value;
}

// درخواست‌های همزمان برای یک ارز در همین instance یکی می‌شوند
const _coinInflight = new Map<string, Promise<CoinInfo | null>>();

export function findCoin(
  query: string,
  opts: { byId?: boolean } = {}
): Promise<CoinInfo | null> {
  const q = query.trim().toLowerCase();
  if (!q) return Promise.resolve(null);

  const key = `${opts.byId ? "id" : "q"}:${q}`;
  const running = _coinInflight.get(key);
  if (running) return running;

  const p = lookupCoin(q, !!opts.byId).finally(() => _coinInflight.delete(key));
  _coinInflight.set(key, p);
  return p;
}

export function formatCoin(c: CoinInfo) {
  const ch = c.change24h;
  const dot = ch === undefined ? "⚪️" : ch >= 0 ? "🟢" : "🔴";

  const out: string[] = [
    `${RLM}🪙 <b>${esc(c.name)}</b> (${esc(c.symbol)})${c.rank ? `  •  رتبه #${c.rank}` : ""}`,
    "",
    "<pre>" +
      [
        `Price : $${fmtPrice(c.usd)}`,
        c.change1h === undefined ? "" : `1h    : ${pctText(c.change1h)}`,
        ch === undefined ? "" : `24h   : ${pctText(ch)} ${dot}`,
        c.change7d === undefined ? "" : `7d    : ${pctText(c.change7d)}`,
        c.change30d === undefined ? "" : `30d   : ${pctText(c.change30d)}`,
        c.high24h !== undefined ? `High  : $${fmtPrice(c.high24h)}` : "",
        c.low24h !== undefined ? `Low   : $${fmtPrice(c.low24h)}` : "",
      ]
        .filter(Boolean)
        .join("\n") +
      "</pre>",
  ];

  const extra: string[] = [];
  if (c.marketCap) extra.push(`${RLM}💰 مارکت‌کپ: ${fmtUsd(c.marketCap)}`);
  if (c.volume24h) extra.push(`${RLM}🔄 حجم ۲۴ ساعت: ${fmtUsd(c.volume24h)}`);
  if (extra.length) out.push("", `<blockquote>${extra.join("\n")}</blockquote>`);

  return out.join("\n");
}
