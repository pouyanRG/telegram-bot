import { createHash } from "node:crypto";
import { isIP } from "node:net";

export const MAX_MUSIC_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_TELEGRAM_AUDIO_URL_BYTES = 50 * 1024 * 1024;

export type MusicAudioSource =
  /** MP3 320 که از مستر lossless تأییدشدهٔ خودمان انکود شده — تنها منبع مجاز حالت ۳۲۰ */
  | "master"
  | "soundcloud"
  | "persian";

export type MusicAudioExtension = "mp3" | "m4a" | "mp4" | "ogg" | "webm";

export type ParsedMusicLink =
  | { kind: "youtube"; url: string; originalUrl: string; videoId: string }
  | { kind: "spotify"; url: string; originalUrl: string; trackId?: string }
  | { kind: "spotify_artist"; url: string; originalUrl: string; artistId: string }
  | { kind: "soundcloud"; url: string; originalUrl: string; isShortLink: boolean }
  | { kind: "unsupported_playlist"; url: string; originalUrl: string; provider: string };

export interface IdentifiedTrack {
  title: string;
  artist: string;
  /** Structured primary-artist credit when a catalog exposes artist ordering. */
  primaryArtist?: string;
  /** Spotify collaborators credited after the ordered primary artist. */
  featuredArtists?: string[];
  cacheKey: string;
  isPersian: boolean;
  /** Spotify catalog ID, when identity was resolved against the catalog. */
  spotifyId?: string;
  /** شناسهٔ بین‌المللی ضبط؛ دقیق‌ترین کلید برای پیدا کردن مستر */
  isrc?: string;
  youtubeId?: string;
  youtubeUrl?: string;
  /** Raw YouTube upload title of the selected ID (not the parsed song title). */
  youtubeTitle?: string;
  /** Channel/byline name shown by YouTube search for the selected upload. */
  youtubeChannel?: string;
  /** Selected upload is a YouTube Music catalog/audio item, not a regular video. */
  youtubeMusicTrack?: boolean;
  durationSec?: number;
  coverUrl?: string;
  /** نسخهٔ کوچک کاور (معمولاً 300x300 JPEG) برای پارامتر thumbnail فایل صوتی */
  coverThumbUrl?: string;
  coverFileId?: string;
  /** تاریخ انتشار به فرمت YYYY-MM-DD (یا فقط سال) — از iTunes/Deezer/Spotify/SoundCloud/Shazam */
  releaseDate?: string;
  identifiedBy: "shazam" | "youtube" | "query" | "spotify" | "catalog" | "lrclib" | "filename_hint";
  confidence?: "high" | "medium" | "low";
  /** متن خام کاربر که با آن جستجو شد؛ برای نامی که خودِ فایل ساخته به‌جای متن کاربر */
  rawQuery?: string;
  /** آنچه منبع فایلِ انتخاب‌شده دربارهٔ هنرمندش گفته؛ برای بررسی شزم */
  credit?: SongCredit;
}

export interface SourcedMp3 {
  mp3Url: string;
  source: MusicAudioSource;
  qualityLabel?: string;
  title?: string;
  artist?: string;
  coverUrl?: string;
  coverThumbUrl?: string;
  coverFileId?: string;
  releaseDate?: string;
  durationSec?: number;
  requestHeaders?: Record<string, string>;
  fileExtension?: MusicAudioExtension;
  preferStreamUpload?: boolean;
  /**
   * بیت‌ریت برای انتخاب بین نسخه‌های درست: از هدر خود فایل یا مشخصات استریم.
   * در کپشن نمی‌آید؛ کپشن فقط از سنجش فایل نهایی ساخته می‌شود.
   */
  kbps?: number;
  /** چرا این فایل همان آهنگِ خواسته‌شده حساب شده */
  match?: SongVerdict;
  /** نتیجهٔ درستِ بعدیِ همان جستجو؛ وقتی لازم است که شزم بگوید این فایل آهنگ دیگری است */
  next?: () => Promise<SourcedMp3 | null>;
  /** فقط برای source = "master": مشخصات مستری که این فایل از آن انکود شده */
  master?: MasterDeliveryRef;
  /** آنچه آپلودکننده یا سایت دربارهٔ هنرمند و آهنگِ این فایل گفته؛ شزم نام خوانندهٔ نامعلوم را با آن می‌سنجد */
  credit?: SongCredit;
  /** مرز خواننده/آهنگ که از شواهد قفل‌شدهٔ کاتالوگ برای درخواستِ بدون هویت بازسازی شده است */
  queryIdentity?: Pick<IdentifiedTrack, "artist" | "title" | "durationSec">;
  /**
   * خواننده در متن کاربر نیست («Hello»، «Billie Jean») و خودِ خوانندهٔ این فایل معلوم نشد: فایل آهنگِ کس دیگری است.
   * پذیرفته می‌شود (همان آهنگ است، با نام متن کاربر) ولی «پیدا نشد» نیست: اگر هیچ فایلِ بی‌نامی نبود، متن پاسخ همین را می‌گوید.
   */
  uncredited?: boolean;
}

/** گفتهٔ خودِ منبع فایل: تگ‌ها و هنرمندِ انتشار (soundcloud)، عنوان پست (سایت فارسی) یا تگ فایل */
export interface SongCredit {
  title?: string;
  artist?: string;
  claimedArtist?: string;
  publisher?: boolean;
  postTitle?: string;
}

export interface SongVerdict {
  /** با متن خود کاربر جور است، یا فقط با عنوان/متادیتای شناسایی‌شده */
  basis: "text" | "identity";
  /** ۲: خوانندهٔ رسمی یا همان مدت ضبط | ۱: نام و خواننده درست | ۰: مدت یا خواننده نامطمئن */
  confidence: 0 | 1 | 2;
  officialSinger: boolean;
  durationGapSec: number | null;
  sameAsIdentity: boolean;
}

/** ارجاع یک فایل تحویلی به مستر lossless تأییدشده‌اش */
export interface MasterDeliveryRef {
  deliveryId: number;
  /** کدک مستر برای کپشن، مثل FLAC */
  codec: string;
  /** منبع‌های Creative Commons ذکر منبع را الزامی می‌کنند */
  attribution?: string;
}

/** کیفیتِ اندازه‌گیری‌شده از خودِ فایل نهایی (نه از برچسب منبع) */
export interface DeliveredQuality {
  codec: string;
  kbps: number;
  constantBitrate: boolean;
  /**
   * lossless: از مستر تأییدشده انکود شده | reencoded: طیف نشان می‌دهد احتمالاً از
   * نسخهٔ کم‌کیفیت‌تر بازکدگذاری شده | unverified: منشأ قابل اثبات نیست
   */
  origin: "lossless" | "reencoded" | "unverified";
  masterCodec?: string;
}

export interface CachedMusicEntry {
  cacheKey: string;
  title: string;
  artist: string;
  source: string;
  spotifyId?: string | null;
  youtubeId?: string | null;
  youtubeUrl?: string | null;
  mp3Url?: string | null;
  telegramFileId: string;
  durationSec?: number | null;
  coverUrl?: string | null;
  coverThumbUrl?: string | null;
  coverFileId?: string | null;
  releaseDate?: string | null;
  /** Internal payload version; legacy cache entries are treated as untrusted. */
  cacheVersion?: number | null;
  /** Confidence rank for preserving a stronger cache result on conflict. */
  qualityScore?: number | null;
  /** کیفیت همان فایلی که telegramFileId به آن اشاره می‌کند */
  quality?: DeliveredQuality | null;
  /** فقط برای ورودی‌هایی که از مستر تأییدشده آمده‌اند (در music_cache ذخیره نمی‌شوند) */
  master?: MasterDeliveryRef;
}

/**
 * نرمال‌سازی تاریخ انتشار به `YYYY-MM-DD` (و در بدترین حالت فقط `YYYY`).
 * ورودی‌های پذیرفته‌شده: ISO، `YYYY-MM-DD`، `YYYY/MM/DD`، `DD/MM/YYYY`، `Mon DD, YYYY`، سال خالی.
 */
const MONTH_ABBR: Readonly<Record<string, number>> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function normalizeReleaseDate(raw?: string | number | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;

  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (year >= 1800 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${pad2(month)}-${pad2(day)}`;
    }
  }

  const dayFirst = /^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/.exec(text);
  if (dayFirst) {
    const month = MONTH_ABBR[dayFirst[2].slice(0, 3).toLowerCase()];
    const day = Number(dayFirst[1]);
    const year = Number(dayFirst[3]);
    if (month && day >= 1 && day <= 31 && year >= 1800 && year <= 2100) {
      return `${year}-${pad2(month)}-${pad2(day)}`;
    }
  }

  const yearMonth = /^(\d{4})[-/.](\d{1,2})$/.exec(text);
  if (yearMonth) {
    const year = Number(yearMonth[1]);
    const month = Number(yearMonth[2]);
    if (year >= 1800 && year <= 2100 && month >= 1 && month <= 12) {
      return `${year}-${pad2(month)}`;
    }
  }

  const yearOnly = /^(\d{4})(?:\D|$)/.exec(text);
  if (yearOnly) {
    const year = Number(yearOnly[1]);
    if (year >= 1800 && year <= 2100) return String(year);
  }

  const parsed = Date.parse(text);
  if (!Number.isNaN(parsed)) {
    const d = new Date(parsed);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }

  return undefined;
}

/** برچسب تاریخ انتشار در کپشن؛ در نبود تاریخ «Unknown» */
export function formatReleaseDateLabel(value?: string | null): string {
  return value && value.trim() ? value.trim() : "Unknown";
}

/** نگاشت لینک کاور به نسخهٔ باکیفیت مربع (برای پیام تصویر) */
export function toLargeCoverUrl(url?: string | null): string | undefined {
  if (!url || !isSafeHttpUrl(url)) return undefined;
  let out = url;
  if (/itunes\.apple\.com|mzstatic\.com/i.test(out)) {
    out = out.replace(/\/\d+x\d+bb\./, "/600x600bb.");
    if (!/\/\d+x\d+bb\./.test(out)) {
      out = out.replace(/(\.jpg|\.jpeg)$/i, "") + "/600x600bb.jpg";
    }
    return out;
  }
  if (/deezer\.com/i.test(out)) {
    return out.replace(/cover_(medium|small|square)\b/i, "cover_xl");
  }
  if (/sndcdn\.com|soundcloud\.com/i.test(out)) {
    return out.replace(/-(large|crop\d+x\d+|t\d+x\d+)\b/i, "-t1000x1000");
  }
  return out;
}

/** نگاشت لینک‌های رایج کاور به نسخهٔ کوچک JPEG (برای thumbnail تلگرام) */
export function toSmallCoverUrl(url?: string | null): string | undefined {
  if (!url || !isSafeHttpUrl(url)) return undefined;
  let out = url;
  // iTunes / Apple Music: artworkUrl100 -> 300x300bb
  if (/itunes\.apple\.com|mzstatic\.com/i.test(out)) {
    out = out.replace(/\/\d+x\d+bb\./, "/300x300bb.").replace(/\/\d+x\d+100bb\./, "/300x300bb.");
    if (!/\/\d+x\d+bb\./.test(out)) {
      out = out.replace(/(\.jpg|\.jpeg)$/i, "") + "/300x300bb.jpg";
    }
    return out;
  }
  // Deezer: cover_xl / cover_big -> cover_medium (250x250 JPEG)
  if (/deezer\.com/i.test(out)) {
    return out.replace(/cover_(xl|big|square(_big)?)\b/i, "cover_medium");
  }
  // SoundCloud: -large / -t500x500 -> -t300x300
  if (/sndcdn\.com|soundcloud\.com/i.test(out)) {
    return out.replace(/-(large|t\d+x\d+)\b/i, "-t300x300");
  }
  // Spotify: i.scdn.co/image/<hash> — نسخهٔ کوچک در دسترس نیست
  return undefined;
}

export function normalizeMusicText(input: string): string {
  return input
    .replace(/[يى]/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/ة/g, "ه")
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/\u200c+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** ISRC معتبر (بدون خط تیره، حروف بزرگ) یا undefined */
export function normalizeIsrc(value: unknown): string | undefined {
  const compact = typeof value === "string" ? value.replace(/[\s-]/g, "").toUpperCase() : "";
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(compact) ? compact : undefined;
}

/** Normalization for identity comparison across Shazam and provider metadata. */
export function normalizeTrackIdentity(input: string): string {
  const digits = input
    .replace(/[يى]/g, "ی").replace(/ك/g, "ک")
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  return digits.normalize("NFKD")
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670]/g, "")
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ").trim();
}

/**
 * تطبیق سخت‌گیرانهٔ هویت (MUSIC_MATCH_STRICT=1): گیت مدت ۱۵ثانیه/۱۰٪ و گیت variant در
 * جست‌وجوی یوتیوب. دربارهٔ «همان آهنگ بودن» است و ربطی به حالت کیفیت ۳۲۰ ندارد.
 */
export function isStrictMatchEnabled(): boolean {
  return /^(?:1|true|on)$/i.test((process.env.MUSIC_MATCH_STRICT ?? "").trim());
}

/** Compare independently measured durations using caller-selected safety caps. */
export function isDurationWithinTolerance(
  actualDurationSec: number | null | undefined,
  expectedDurationSec: number | null | undefined,
  maxDifferenceSec: number,
  maxDifferenceRatio?: number
): boolean {
  if (
    typeof expectedDurationSec !== "number" ||
    !Number.isFinite(expectedDurationSec) ||
    expectedDurationSec <= 0
  ) return true;
  if (
    typeof actualDurationSec !== "number" ||
    !Number.isFinite(actualDurationSec) ||
    actualDurationSec <= 0
  ) return false;
  const difference = Math.abs(actualDurationSec - expectedDurationSec);
  return difference <= maxDifferenceSec &&
    (maxDifferenceRatio === undefined || difference / expectedDurationSec <= maxDifferenceRatio);
}

export function isPersianText(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

/**
 * نگاشت نام لاتین/فینگلیش خوانندگان مطرح ایرانی به معادل فارسی
 * برای زمانی که Shazam یا YouTube متادیتای آهنگ ایرانی را به انگلیسی برمی‌گرداند.
 */
const PERSIAN_ARTIST_LATIN_MAP: ReadonlyArray<readonly [string, string]> = [
  ["shadmehr aghili", "شادمهر عقیلی"],
  ["shadmehr", "شادمهر عقیلی"],
  ["mohsen yeganeh", "محسن یگانه"],
  ["mohsen chavoshi", "محسن چاوشی"],
  ["erfan tahmasbi", "عرفان طهماسبی"],
  ["shervin hajipour", "شروین حاجی پور"],
  ["reza bahram", "رضا بهرام"],
  ["majid razavi", "مجید رضوی"],
  ["haamim", "حامیم"],
  ["hamim", "حامیم"],
  ["behnam bani", "بهنام بانی"],
  ["aron afshar", "آرون افشار"],
  ["sirvan khosravi", "سیروان خسروی"],
  ["xaniar khosravi", "زانیار خسروی"],
  ["xaniar", "زانیار خسروی"],
  ["masih", "مسیح"],
  ["arash ap", "آرش ای پی"],
  ["ali yasini", "علی یاسینی"],
  ["farzad farzin", "فرزاد فرزین"],
  ["babak jahanbakhsh", "بابک جهانبخش"],
  ["mehdi ahmadvand", "مهدی احمدوند"],
  ["mohsen ebrahimzadeh", "محسن ابراهیم زاده"],
  ["ashvan", "اشوان"],
  ["mehraad jam", "مهراد جم"],
  ["mehrad jam", "مهراد جم"],
  ["homayoun shajarian", "همایون شجریان"],
  ["mohammadreza shajarian", "محمدرضا شجریان"],
  ["alireza ghorbani", "علیرضا قربانی"],
  ["ali zand vakili", "علی زند وکیلی"],
  ["parvaz homay", "پرواز همای"],
  ["garsha rezaei", "گرشا رضایی"],
  ["ragheb", "راغب"],
  ["naser zeynali", "ناصر زینالی"],
  ["hamid hiraad", "حمید هیراد"],
  ["hamid hirad", "حمید هیراد"],
  ["meysam ebrahimi", "میثم ابراهیمی"],
  ["sina shabankhani", "سینا شعبانخانی"],
  ["amirabbas golab", "امیرعباس گلاب"],
  ["macan band", "ماکان بند"],
  ["hoorosh band", "هوروش بند"],
  ["evan band", "ایوان بند"],
  ["puzzle band", "پازل بند"],
  ["chaartaar", "چارتار"],
  ["chartar", "چارتار"],
  ["kaveh yaghmaei", "کاوه یغمایی"],
  ["kourosh yaghmaei", "کوروش یغمایی"],
  ["farhad mehrad", "فرهاد مهراد"],
  ["fereydoon foroughi", "فریدون فروغی"],
  ["ebi", "ابی"],
  ["dariush eghbali", "داریوش"],
  ["dariush", "داریوش"],
  ["googoosh", "گوگوش"],
  ["hayedeh", "هایده"],
  ["haydeh", "هایده"],
  ["mahasti", "مهستی"],
  ["moein", "معین"],
  ["siavash ghomayshi", "سیاوش قمیشی"],
  ["mansour", "منصور"],
  ["habib mohebian", "حبیب"],
  ["bijan mortazavi", "بیژن مرتضوی"],
  ["leila forouhar", "لیلا فروهر"],
  ["shahram shabpareh", "شهرام شب پره"],
  ["sattar", "ستار"],
  ["omid", "امید"],
  ["kamran & hooman", "کامران و هومن"],
  ["shayea", "شایع"],
  ["yas", "یاس"],
  ["hichkas", "هیچکس"],
  ["reza pishro", "رضا پیشرو"],
  ["bahram nouraei", "بهرام"],
  ["ho3ein", "حصین"],
  ["sadegh", "صادق"],
  ["sogand", "سوگند"],
  ["koorosh", "کوروش"],
  ["behzad leito", "بهزاد لیتو"],
  ["mehrad hidden", "مهراد هیدن"],
  ["zedbazi", "زدبازی"],
  ["amir tataloo", "امیر تتلو"],
  ["tataloo", "امیر تتلو"],
  ["sepehr khalse", "سپهر خلسه"],
  ["alireza jj", "علیرضا جی جی"],
  ["sijal", "سیجل"],
  ["wantons", "وانتونز"],
  ["the wantons", "وانتونز"],
  ["arta", "آرتا"],
  ["chvrsi", "چرسی"],
  ["poori", "پوری"],
  ["hiphopologist", "هیپ هاپولوژیست"],
  ["arman garshasbi", "آرمان گرشاسبی"],
  ["bamdad", "بامداد"],
  ["sami beigi", "سامی بیگی"],
  ["tohi", "تهی"],
  ["hossein tohi", "حسین تهی"],
  ["morteza pashaei", "مرتضی پاشایی"],
  ["maziar fallahi", "مازیار فلاحی"],
  ["ehsan khaje amiri", "احسان خواجه امیری"],
  ["ehsan khajeh amiri", "احسان خواجه امیری"],
  ["reza sadeghi", "رضا صادقی"],
  ["mohammad alizadeh", "محمد علیزاده"],
  ["farzad farokh", "فرزاد فرخ"],
  ["masoud sadeghloo", "مسعود صادقلو"],
  ["mehdi jahani", "مهدی جهانی"],
  ["alireza talischi", "علیرضا طلیسچی"],
  ["ali lohrasbi", "علی لهراسبی"],
  ["sina sarlak", "سینا سرلک"],
  ["hojat ashrafzadeh", "حجت اشرف زاده"],
  ["salars aghili", "سالار عقیلی"],
  ["salar aghili", "سالار عقیلی"],
];

/** همهٔ نام‌های شناخته‌شدهٔ خواننده، لاتین و فارسی */
export function persianArtistNames(): string[] {
  return PERSIAN_ARTIST_LATIN_MAP.flat();
}

function cleanLatinLookup(value: string): string {
  return normalizeMusicText(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}&]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolvePersianArtistAlias(text: string): string | null {
  const cleaned = cleanLatinLookup(text);
  if (!cleaned) return null;
  for (const [latin, persian] of PERSIAN_ARTIST_LATIN_MAP) {
    if (
      cleaned === latin ||
      cleaned.startsWith(`${latin} `) ||
      cleaned.endsWith(` ${latin}`) ||
      cleaned.includes(` ${latin} `)
    ) {
      return persian;
    }
  }
  return null;
}

/** Reverse only known, exact artist aliases; never guess transliterations. */
export function resolveLatinArtistAlias(text: string): string | null {
  const cleaned = cleanLatinLookup(text);
  if (!cleaned || !isPersianText(cleaned)) return null;
  const match = PERSIAN_ARTIST_LATIN_MAP.find(([, persian]) => cleanLatinLookup(persian) === cleaned);
  return match?.[0] ?? null;
}

export function isLikelyPersianTrack(
  artist?: string | null,
  title?: string | null,
  rawQuery?: string | null
): boolean {
  const combined = [artist, title, rawQuery].filter(Boolean).join(" ");
  if (!combined) return false;
  if (isPersianText(combined)) return true;
  if (artist && resolvePersianArtistAlias(artist)) return true;
  if (rawQuery && resolvePersianArtistAlias(rawQuery)) return true;
  if (title && resolvePersianArtistAlias(title)) return true;
  return false;
}

const INSTRUMENTAL_RE =
  /(?:بی[\s\u200c]*کلام|اینسترومنتال|کارائوکه|\binstrumental\b|\bkaraoke\b|\bpiano\s+cover\b|\bguitar\s+cover\b|\bsoundtrack\b|\bbacking\s+track\b|\btype\s+beat\b)/i;

export function isLikelyInstrumental(text: string): boolean {
  return INSTRUMENTAL_RE.test(normalizeMusicText(text));
}

const NOISE_PATTERNS: RegExp[] = [
  /\[[^\]]*(?:official|music\s*video|lyric|lyrics|audio|hd|4k|hq|320|128|mp3|visualizer)[^\]]*\]/gi,
  /\([^)]*(?:official|music\s*video|lyric|lyrics|audio|hd|4k|hq|320|128|mp3|visualizer|video\s*clip)[^)]*\)/gi,
  /(?:دانلود\s+آهنگ\s*(?:جدید)?|موزیک\s+ویدیو\s*(?:رسمی)?|با\s+کیفیت\s*(?:عالی|320|128)|کیفیت\s*(?:320|128)|متن\s+آهنگ|پخش\s+آنلاین)/gi,
  /\b(?:official\s+(?:music\s+)?video|official\s+audio|lyric\s+video|audio\s+only|full\s+hd|4k\s+remaster)\b/gi,
];

/**
 * حذف نویزهای جستجو از متن خام کاربر، بدون نرمال‌سازی مخرب (ZWNJ و خط جدید حفظ می‌شوند
 * تا شمارش کلمات و تشخیص چندخطیِ طبقه‌بند دقیق باشد).
 * نمونه‌ها: «دانلود آهنگ»، «با کیفیت ۳۲۰»، Official Video، (Lyrics)، [Official Audio]
 */
function stripSearchNoise(text: string): string {
  let out = text;
  for (const re of NOISE_PATTERNS) {
    out = out.replace(re, " ");
  }
  out = out.replace(
    /(?:دانلود\s+آهنگ(?:\s+جدید)?|دانلود\s+موزیک|آهنگ\s+جدید|موزیک\s+ویدیو(?:\s+رسمی)?|متن\s+(?:آهنگ|ترانه)|با\s+کیفیت\s*(?:عالی|320|128|۳۲۰|۱۲۸)?|کیفیت\s*(?:320|128|۳۲۰|۱۲۸)|پخش\s+آنلاین)/gi,
    " "
  );
  out = out.replace(
    /\b(?:official\s+(?:music\s+)?video|official\s+audio|official\s+visualizer|lyric\s+video|lyrics?|visualizer|audio\s+only|full\s+hd|4k\s+remaster)\b/gi,
    " "
  );
  out = out.replace(/[\[\](){}]+/g, " ");
  return out;
}

export type UserInputKind = "exact_artist_title" | "search_phrase" | "lyrics" | "instrumental";

export interface UserInputClassification {
  rawQuery: string;
  /** متن پاک‌شده از نویز جستجو و نرمال‌شده — مناسب ارسال به موتورهای صوتی */
  cleanQuery: string;
  kind: UserInputKind;
  isPersian: boolean;
  hasNewlines: boolean;
  /** شمارش کلمات بدون شکستن نیم‌فاصله؛ توکن‌های صرفاً نشانه‌ای (مثل «-») شمرده نمی‌شوند */
  wordCount: number;
}

/**
 * طبقه‌بند واحد ورودی متنی کاربر — جایگزین هر دو تعریف قبلیِ شعر.
 * روی متن خام (قبل از normalizeMusicText مخرب) اجرا می‌شود تا `\n` و ZWNJ باقی بمانند.
 *
 * اولویت: instrumental ← الگوی «Artist - Title» (حتی با >۶ کلمه) ← lyrics ← search_phrase
 * lyrics یعنی متن چندخطی یا درخواست صریح شعر؛ جملهٔ تک‌خطی مبهم تلقی می‌شود.
 */
export function classifyUserInput(rawText: string): UserInputClassification {
  const raw = rawText ?? "";
  const hasNewlines = /\n/.test(raw);
  const stripped = stripSearchNoise(raw);
  // Explicit Persian "song TITLE by ARTIST" has the reverse order of dash queries.
  const persianBy = /^\s*(?:آهنگ|اهنگ|موزیک|ترانه)\s+(.+?)\s+از\s+(.+?)\s*$/i.exec(raw);
  const explicitLyrics = /(?:متن\s+(?:آهنگ|ترانه)|شعر\s+آهنگ|\blyrics?\b)/i.test(raw);

  const cleanQuery = normalizeMusicText(persianBy ? `${persianBy[2]} - ${persianBy[1]}` : stripped.replace(/^(?:آهنگ|اهنگ|موزیک|ترانه|song|music)\s+/i, ""))
    .replace(/\s*([-–—])\s*/g, " $1 ")
    .replace(/\s+/g, " ")
    .trim();

  const wordCount = stripped
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => /[\p{L}\p{N}]/u.test(t)).length;

  const isPersian = isPersianText(raw) || isLikelyPersianTrack(undefined, undefined, raw);

  // الگوی «Artist - Title» (یا برعکس) روی خط اول متنِ پاک‌شده: خط تیره با فاصله دو طرف
  const firstLine = stripped.split(/\n/)[0]?.trim() ?? "";
  const dashMatch = /^(.{2,80}?)\s+[-–—]\s+(.{2,120})$/.exec(firstLine);
  const hasArtistTitlePattern =
    !!dashMatch &&
    /[\p{L}\p{N}]/u.test(dashMatch[1]) &&
    /[\p{L}\p{N}]/u.test(dashMatch[2]);

  let kind: UserInputKind;
  if (isLikelyInstrumental(raw)) {
    kind = "instrumental";
  } else if (persianBy || hasArtistTitlePattern) {
    kind = "exact_artist_title";
  } else if ((hasNewlines || explicitLyrics) && wordCount >= 3) {
    kind = "lyrics";
  } else {
    kind = "search_phrase";
  }

  return { rawQuery: raw, cleanQuery, kind, isPersian, hasNewlines, wordCount };
}

export function cleanMediaTitle(rawTitle: string): string {
  let out = normalizeMusicText(rawTitle);
  for (const re of NOISE_PATTERNS) {
    out = out.replace(re, " ");
  }
  return out
    .replace(/[\[\]()]+/g, " ")
    .replace(/\s*[-–—|]+\s*$/g, "")
    .replace(/^\s*[-–—|]+\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanChannelArtist(channel?: string | null): string {
  if (!channel) return "";
  return normalizeMusicText(channel)
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/\s*VEVO$/i, "")
    .replace(/\s*Official$/i, "")
    .trim();
}

export function parseArtistAndTitle(
  rawTitle: string,
  fallbackChannel?: string | null
): { artist: string; title: string } {
  let candidate = cleanMediaTitle(rawTitle);
  if (candidate.includes("|")) {
    const segments = candidate
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);
    const persianSeg = segments.find((s) => isPersianText(s));
    candidate = persianSeg ?? segments[0] ?? candidate;
  }

  const dashMatch = /^(.{2,60}?)\s+[-–—]\s+(.{2,100})$/.exec(candidate);
  if (dashMatch) {
    return {
      artist: cleanMediaTitle(dashMatch[1]),
      title: cleanMediaTitle(dashMatch[2]),
    };
  }

  return {
    artist: cleanChannelArtist(fallbackChannel) || "Unknown Artist",
    title: candidate || normalizeMusicText(rawTitle) || "Unknown Track",
  };
}

function keySlug(value: string): string {
  return normalizeMusicText(value)
    // یکپارچه‌سازی ارقام فارسی/عربی با ارقام لاتین برای ثبات کلید کش (۱۲۳ == 123)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isGenericMusicArtist(value: string): boolean {
  const normalized = normalizeMusicText(value).trim();
  const identityChars = normalized.replace(/[^\p{L}\p{N}]/gu, "");
  return (
    !normalized ||
    [...identityChars].length <= 1 ||
    /^(?:unknown artist|various artists?|youtube(?: music)?|vevo|unknown|n\/?a)$/i.test(normalized) ||
    /(?:^|\s)topic$/i.test(normalized) ||
    /^(?:https?:\/\/|www\.|@)/i.test(value.trim()) ||
    /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(value.trim())
  );
}

export function buildTrackCacheKey(
  artist: string,
  title: string,
  youtubeId?: string,
  spotifyId?: string
): string {
  const cleanTitle = keySlug(title);
  const cleanArtist = keySlug(artist);
  const genericArtist = isGenericMusicArtist(artist);

  // Provider IDs identify exact recordings/links (including otherwise
  // indistinguishable editions), so prefer them over a normalized name key.
  if (spotifyId) return `track:spotify:${spotifyId}`;
  if (youtubeId) return `track:yt:${youtubeId}`;

  if (cleanTitle && cleanArtist && !genericArtist) {
    return `track:${cleanArtist} - ${cleanTitle}`;
  }
  if (cleanTitle) {
    // Never use a title-only key. Without an artist/provider ID, keep the raw
    // artist+title pair hashed; cache validation can reject this as unverified.
    const suffix = createHash("sha256").update(`${artist}:${title}`).digest("hex").slice(0, 24);
    return `track:unknown - ${cleanTitle}:${suffix}`;
  }
  return `q:${createHash("sha256").update(`${artist}:${title}`).digest("hex").slice(0, 24)}`;
}

export function buildQueryHashKey(query: string): string {
  const norm = keySlug(query);
  return createHash("sha256").update(norm || query.trim().toLowerCase()).digest("hex").slice(0, 32);
}

function isPrivateIpAddress(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  const ipVer = isIP(clean);
  if (ipVer === 4) {
    const parts = clean.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    if (clean === "::1" || clean === "::") return true;
    if (clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe80")) return true;
    if (clean.startsWith("::ffff:")) {
      return isPrivateIpAddress(clean.slice("::ffff:".length));
    }
    return false;
  }
  return false;
}

export function isSafeHttpUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  if (isPrivateIpAddress(host)) return false;
  return true;
}

const RECORDING_VARIANT_TAG_RE =
  /\b(?:live|remix(?:ed)?|acoustic|slowed|speed[\s-]*up|sped[\s-]*up|nightcore|reverb|remaster(?:ed)?|radio\s+edit|extended(?:\s+mix)?|instrumental|karaoke|cover|demo|version)\b/i;

function stripNonVariantBracketTags(text: string): string {
  return text
    .replace(/\(([^)]*)\)/g, (_whole, inner: string) => RECORDING_VARIANT_TAG_RE.test(inner) ? ` ${inner} ` : " ")
    .replace(/\[([^\]]*)\]/g, (_whole, inner: string) => RECORDING_VARIANT_TAG_RE.test(inner) ? ` ${inner} ` : " ")
    .replace(/\{([^}]*)\}/g, (_whole, inner: string) => RECORDING_VARIANT_TAG_RE.test(inner) ? ` ${inner} ` : " ");
}

export function cleanTrackQuery(artist: string, title = ""): string {
  const cleanPart = (raw: string, isArtist = false) => {
    let text = normalizeMusicText(raw);
    if (!text) return "";

    // Drop presentation noise but retain recording versions (Live, Remix,
    // Acoustic, Slowed, Remastered, etc.) in searches and identity matching.
    text = stripNonVariantBracketTags(text);

    // Remove YouTube auto-channel suffixes
    text = text.replace(/\s*-\s*Topic\b/gi, " ").replace(/\s*VEVO$/i, "");
    if (isArtist) {
      text = text.replace(/Official$/i, "").replace(/\bOfficial\b/gi, " ");
    }

    // Remove featuring / producer suffixes and stray quality markers
    text = text
      .replace(/(?:^|\s)(?:ft\.?|feat\.?|featuring)\s+[^|–—-]+/gi, " ")
      .replace(/(?:^|\s)prod\.?\s*by\s+[^|–—-]+/gi, " ")
      .replace(
        /\b(?:official\s+(?:music\s+)?video|official\s+audio|official\s+visualizer|lyric\s+video|lyrics?|visualizer|audio\s+only|full\s+hd|4k|8k|hd|hq|uhd)\b/gi,
        " "
      );

    return text
      .replace(/\s*[-–—|]+\s*$/g, "")
      .replace(/^\s*[-–—|]+\s*/g, "")
      .replace(/\s+/g, " ")
      .trim();
  };

  const rawArtist = artist && artist !== "Unknown Artist" ? cleanPart(artist, true) : "";
  const rawTitle = cleanPart(title, false);

  if (rawArtist && rawTitle) {
    const artistLower = rawArtist.toLowerCase();
    const titleLower = rawTitle.toLowerCase();
    const escapedArtist = artistLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const titleIncludesArtist = new RegExp(`(?:^|\\b)${escapedArtist}(?:\\b|$)`).test(titleLower);
    if (
      titleLower === artistLower ||
      titleLower.startsWith(`${artistLower} `) ||
      titleLower.startsWith(`${artistLower}-`) ||
      titleLower.startsWith(`${artistLower} -`) ||
      (titleIncludesArtist && /\s[-–—]\s/.test(rawTitle))
    ) {
      return rawTitle.replace(/\s*[-–—]\s*/g, " ").replace(/\s+/g, " ").trim();
    }
    return `${rawArtist} ${rawTitle}`.replace(/\s+/g, " ").trim();
  }
  return (rawTitle || rawArtist).replace(/\s*[-–—]\s*/g, " ").replace(/\s+/g, " ").trim();
}

export function extractYoutubeVideoId(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
    if (host === "youtu.be") {
      const id = parsed.pathname.split("/").filter(Boolean)[0];
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === "youtube.com" || host === "music.youtube.com" || host.endsWith(".youtube.com")) {
      const v = parsed.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const parts = parsed.pathname.split("/").filter(Boolean);
      const markerIdx = parts.findIndex((p) => ["shorts", "embed", "live", "v"].includes(p));
      if (markerIdx >= 0 && parts[markerIdx + 1] && /^[A-Za-z0-9_-]{11}$/.test(parts[markerIdx + 1])) {
        return parts[markerIdx + 1];
      }
    }
  } catch {
    // ignore invalid URL
  }
  const regexMatch = rawUrl.match(/(?:youtu\.be\/|[?&]v=|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/);
  return regexMatch?.[1] ?? null;
}

export function parseMusicLink(input: string): ParsedMusicLink | null {
  if (!input || typeof input !== "string") return null;
  const match = input.match(/https?:\/\/[^\s<>"'`]+/i);
  if (!match) return null;

  const rawUrl = match[0].replace(/[),.;!?]+$/, "");
  if (!isSafeHttpUrl(rawUrl)) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");

  // 1) YouTube & YouTube Music
  if (
    host === "youtu.be" ||
    host === "youtube.com" ||
    host === "music.youtube.com" ||
    host.endsWith(".youtube.com")
  ) {
    const videoId = extractYoutubeVideoId(rawUrl);
    if (!videoId) {
      // پلی‌لیست یوتیوب (list= بدون v=) یا مسیر /playlist — قطعهٔ تکی نیست
      const isPlaylistPath = parsed.pathname.split("/").filter(Boolean).includes("playlist");
      if (parsed.searchParams.has("list") || isPlaylistPath) {
        return {
          kind: "unsupported_playlist",
          url: rawUrl,
          originalUrl: rawUrl,
          provider: "youtube",
        };
      }
      return null;
    }
    return {
      kind: "youtube",
      url: `https://www.youtube.com/watch?v=${videoId}`,
      originalUrl: rawUrl,
      videoId,
    };
  }

  // 2) Spotify (open.spotify.com/track/..., /intl-xx/track/..., /artist/..., spotify.link/..., spoti.fi/...)
  if (host === "open.spotify.com") {
    const artistMatch = parsed.pathname.match(/^\/(?:intl-[a-z0-9-]+\/)?artist\/([A-Za-z0-9]{22})(?:\/|$)/i);
    if (artistMatch) {
      return {
        kind: "spotify_artist",
        url: `https://open.spotify.com/artist/${artistMatch[1]}`,
        originalUrl: rawUrl,
        artistId: artistMatch[1],
      };
    }
    const trackMatch = parsed.pathname.match(/^\/(?:intl-[a-z0-9-]+\/)?track\/([A-Za-z0-9]{22})(?:\/|$)/i);
    if (!trackMatch) {
      // آلبوم/پلی‌لیست اسپاتیفای قطعهٔ تکی نیست
      const segs = parsed.pathname.split("/").filter(Boolean).map((s) => s.toLowerCase());
      if (segs.includes("album") || segs.includes("playlist")) {
        return {
          kind: "unsupported_playlist",
          url: rawUrl,
          originalUrl: rawUrl,
          provider: "spotify",
        };
      }
      return null;
    }
    const trackId = trackMatch[1];
    return {
      kind: "spotify",
      url: `https://open.spotify.com/track/${trackId}`,
      originalUrl: rawUrl,
      trackId,
    };
  }
  if (host === "spotify.link" || host === "spoti.fi") {
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length === 0) return null;
    return {
      kind: "spotify",
      url: rawUrl,
      originalUrl: rawUrl,
    };
  }

  // 3) SoundCloud (soundcloud.com/<artist>/<track>, on.soundcloud.com/..., snd.sc/...)
  if (host === "on.soundcloud.com" || host === "snd.sc") {
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length === 0) return null;
    return {
      kind: "soundcloud",
      url: rawUrl,
      originalUrl: rawUrl,
      isShortLink: true,
    };
  }
  if (host === "soundcloud.com") {
    const segs = parsed.pathname.split("/").filter(Boolean);
    const nonTrackRoots = new Set([
      "discover",
      "search",
      "stream",
      "charts",
      "upload",
      "you",
      "settings",
      "stations",
      "people",
      "tags",
    ]);
    // ست ساندکلود (/user/sets/...) قطعهٔ تکی نیست
    if (segs.length >= 2 && segs[1].toLowerCase() === "sets") {
      return {
        kind: "unsupported_playlist",
        url: rawUrl,
        originalUrl: rawUrl,
        provider: "soundcloud",
      };
    }
    if (
      segs.length >= 2 &&
      !nonTrackRoots.has(segs[0].toLowerCase()) &&
      segs[1].toLowerCase() !== "sets"
    ) {
      const cleanUrl = `https://soundcloud.com/${segs[0]}/${segs[1]}`;
      return {
        kind: "soundcloud",
        url: cleanUrl,
        originalUrl: rawUrl,
        isShortLink: false,
      };
    }
  }

  return null;
}
