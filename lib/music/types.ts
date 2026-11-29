import { createHash } from "node:crypto";
import { isIP } from "node:net";

export const MAX_MUSIC_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_TELEGRAM_AUDIO_URL_BYTES = 50 * 1024 * 1024;
export const MUSIC_FETCH_TIMEOUT_MS = 12_000;

export type MusicInputKind = "text" | "voice" | "video" | "audio";

export type MusicAudioSource =
  | "persian"
  | "cobalt"
  | "savetube"
  | "soundcloud"
  | "jiosaavn"
  | "piped"
  | "cnvmp3"
  | "youtube-converter"
  | "youtube-direct";

export type MusicAudioExtension = "mp3" | "m4a" | "mp4" | "ogg" | "webm";

export type ParsedMusicLink =
  | { kind: "youtube"; url: string; originalUrl: string; videoId: string }
  | { kind: "spotify"; url: string; originalUrl: string; trackId?: string }
  | { kind: "soundcloud"; url: string; originalUrl: string; isShortLink: boolean };

export interface IdentifiedTrack {
  title: string;
  artist: string;
  cacheKey: string;
  isPersian: boolean;
  youtubeId?: string;
  youtubeUrl?: string;
  durationSec?: number;
  coverUrl?: string;
  identifiedBy: "shazam" | "youtube" | "query";
}

export interface SourcedMp3 {
  mp3Url: string;
  source: MusicAudioSource;
  qualityLabel?: string;
  title?: string;
  artist?: string;
  coverUrl?: string;
  durationSec?: number;
  requestHeaders?: Record<string, string>;
  fileExtension?: MusicAudioExtension;
  preferStreamUpload?: boolean;
}

export interface CachedMusicEntry {
  cacheKey: string;
  title: string;
  artist: string;
  source: string;
  youtubeId?: string | null;
  youtubeUrl?: string | null;
  mp3Url?: string | null;
  telegramFileId: string;
  durationSec?: number | null;
  coverUrl?: string | null;
}

export function normalizeMusicText(input: string): string {
  return input
    .replace(/ي/g, "ی")
    .replace(/ك/g, "ک")
    .replace(/ة/g, "ه")
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/\u200c+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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

export function isLikelyLyrics(text: string): boolean {
  const cleaned = normalizeMusicText(text);
  if (cleaned.includes("\n")) return true;
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length >= 6) return true;
  return cleaned.length >= 36 && !/[-–—]/.test(cleaned);
}

const NOISE_PATTERNS: RegExp[] = [
  /\[[^\]]*(?:official|music\s*video|lyric|lyrics|audio|hd|4k|hq|320|128|mp3|visualizer|live|remix\s*video)[^\]]*\]/gi,
  /\([^)]*(?:official|music\s*video|lyric|lyrics|audio|hd|4k|hq|320|128|mp3|visualizer|video\s*clip)[^)]*\)/gi,
  /(?:دانلود\s+آهنگ\s*(?:جدید)?|موزیک\s+ویدیو\s*(?:رسمی)?|با\s+کیفیت\s*(?:عالی|320|128)|کیفیت\s*(?:320|128)|متن\s+آهنگ|پخش\s+آنلاین)/gi,
  /\b(?:official\s+(?:music\s+)?video|official\s+audio|lyric\s+video|audio\s+only|full\s+hd|4k\s+remaster)\b/gi,
];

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
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildTrackCacheKey(
  artist: string,
  title: string,
  youtubeId?: string
): string {
  const cleanTitle = keySlug(title);
  const cleanArtist = keySlug(artist);
  if (cleanTitle && cleanArtist && cleanArtist !== "unknown artist") {
    return `track:${cleanArtist} - ${cleanTitle}`;
  }
  if (cleanTitle) {
    return `track:${cleanTitle}`;
  }
  if (youtubeId) {
    return `yt:${youtubeId}`;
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

export function cleanTrackQuery(artist: string, title = ""): string {
  const cleanPart = (raw: string, isArtist = false) => {
    let text = normalizeMusicText(raw);
    if (!text) return "";

    // Remove all bracketed / parenthesized / curly segments such as (Official Video), [Lyrics], (Visualizer)
    text = text.replace(/\([^)]*\)/g, " ").replace(/\[[^\]]*\]/g, " ").replace(/\{[^}]*\}/g, " ");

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
    if (!videoId) return null;
    return {
      kind: "youtube",
      url: `https://www.youtube.com/watch?v=${videoId}`,
      originalUrl: rawUrl,
      videoId,
    };
  }

  // 2) Spotify (open.spotify.com/track/..., /intl-xx/track/..., spotify.link/..., spoti.fi/...)
  if (host === "open.spotify.com") {
    const trackMatch = parsed.pathname.match(/^\/(?:intl-[a-z0-9-]+\/)?track\/([A-Za-z0-9]{22})(?:\/|$)/i);
    if (!trackMatch) return null;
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
