import { createHash } from "node:crypto";
import { isSafeHttpUrl } from "@/lib/music/types";

/**
 * سقف حجم فایل خروجی: Bot API تلگرام برای آپلود مستقیم از سرور ربات ۵۰ مگابایت است.
 * (سقف ۲ گیگابایت فقط با Local Bot API Server روی سرور شخصی ممکن است.)
 */
export const MAX_DOWNLOADER_OUTPUT_BYTES = 50 * 1024 * 1024;
/** سقف تعداد آیتم‌های یک پست (کاروسل اینستاگرام / اسلایدشوی تیک‌تاک) */
export const MAX_DOWNLOADER_ITEMS = 10;
export const MAX_DOWNLOADER_TEXT_CHARS = 2000;
/** سقف کپشن تلگرام برای video/photo */
export const MAX_DOWNLOADER_CAPTION_CHARS = 950;
export const DOWNLOADER_RESOLVE_DEADLINE_MS = 25_000;

export type DownloaderPlatform = "instagram" | "tiktok";

export type ParsedDownloaderLink =
  | {
      kind: "instagram";
      /** shortcode اینستاگرام case-sensitive است؛ هرگز lowercase نشود */
      shortcode?: string;
      mediaTypeHint: "reel" | "post" | "tv" | "share";
      url: string;
      originalUrl: string;
    }
  | {
      kind: "tiktok";
      videoId?: string;
      isPhotoHint?: boolean;
      url: string;
      originalUrl: string;
    }
  | {
      kind: "unsupported_downloader";
      platform: DownloaderPlatform;
      reason: "story" | "live" | "profile" | "unknown";
      originalUrl: string;
    };

export interface DownloaderMediaItem {
  type: "video" | "photo";
  url: string;
  width?: number;
  height?: number;
  /** هدرهای لازم برای دانلود از CDN (تیک‌تاک به کوکی/رفرر وابسته است) */
  headers?: Record<string, string>;
}

export interface DownloadedCacheItem {
  type: "video" | "photo";
  /** file_id تلگرام؛ در حالت کش‌هیت مستقیم قابل ارسال است */
  fileId: string;
  width?: number;
  height?: number;
}

export interface CachedDownloaderEntry {
  cacheKey: string;
  platform: DownloaderPlatform;
  mediaId: string;
  author?: string | null;
  caption?: string | null;
  durationSec?: number | null;
  coverUrl?: string | null;
  items: DownloadedCacheItem[];
  provider?: string | null;
}

export interface ResolvedDownloaderMedia {
  platform: DownloaderPlatform;
  mediaId: string;
  cacheKey: string;
  authorHandle?: string;
  authorName?: string;
  caption?: string;
  durationSec?: number;
  coverUrl?: string;
  /** صدا/موزیک پس‌زمینه (اسلایدشوی تیک‌تاک) — فعلاً فقط برای نمایش متادیتا */
  audioUrl?: string;
  items: DownloaderMediaItem[];
  fallbacks: DownloaderMediaItem[];
  provider: string;
  rank: number;
}

export type DownloaderResolution =
  | { kind: "cache-hit"; entry: CachedDownloaderEntry; rawQuery: string }
  | { kind: "resolved"; media: ResolvedDownloaderMedia; rawQuery: string }
  | { kind: "unsupported"; reason: "story" | "live" | "profile" | "unknown" }
  | {
      kind: "not-found";
      reason: "invalid_link" | "media_not_found" | "timeout" | "too_large";
      platform?: DownloaderPlatform;
      title?: string;
      pageUrl?: string;
    };

const URL_EXTRACT_RE = /https?:\/\/[^\s<>"'`]+/i;

/** اینستاگرام: /p/، /reel/، /reels/، /tv/ با یا بدون /{username}/ در ابتدا */
const IG_PATH_RE = /^\/(?:[A-Za-z0-9._]{1,30}\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,24})\/?$/i;
const IG_ANY_PATH_RE = /^\/(?:[A-Za-z0-9._]{1,30}\/)?(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,24})(?:\/|$)/i;

/** تیک‌تاک: /@user/video/123، /@user/photo/123، /v/123.html، /t/XXXX */
const TT_ITEM_RE = /^\/@([A-Za-z0-9._-]+)\/(video|photo)\/(\d{15,22})(?:\/|$)/i;
const TT_MOBILE_V_RE = /^\/v\/(\d{15,22})(?:\.html|\/|$)/i;
const TT_SHORT_PATH_RE = /^\/t\/([A-Za-z0-9_-]{5,24})(?:\/|$)/i;

const INSTAGRAM_HOSTS = new Set(["instagram.com", "m.instagram.com", "instagr.am"]);
const TIKTOK_HOSTS = new Set(["tiktok.com", "m.tiktok.com", "www.tiktok.com"]);
const TIKTOK_SHORT_HOSTS = new Set(["vt.tiktok.com", "vm.tiktok.com"]);

function stripTrailingPunctuation(raw: string): string {
  return raw.replace(/[),.;!?]+$/, "");
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

/**
 * تشخیص لینک اینستاگرام/تیک‌تاک از متن آزاد کاربر.
 * همهٔ URLها قبل از هر درخواستی با گارد SSRF بررسی می‌شوند.
 */
export function parseDownloaderLink(text: string): ParsedDownloaderLink | null {
  if (!text || typeof text !== "string") return null;
  const match = text.match(URL_EXTRACT_RE);
  if (!match) return null;

  const originalUrl = stripTrailingPunctuation(match[0]);
  if (!isSafeHttpUrl(originalUrl)) return null;

  let parsed: URL;
  try {
    parsed = new URL(originalUrl);
  } catch {
    return null;
  }

  const host = normalizeHost(parsed.hostname);
  const path = parsed.pathname;

  // ---------- اینستاگرام ----------
  if (INSTAGRAM_HOSTS.has(host)) {
    if (/^\/stories\//i.test(path)) {
      return { kind: "unsupported_downloader", platform: "instagram", reason: "story", originalUrl };
    }
    // لینک‌های /share/... توکن رسانه نیستند؛ قبل از الگوی عمومی بررسی می‌شوند
    if (/^\/share\//i.test(path)) {
      return {
        kind: "instagram",
        mediaTypeHint: "share",
        url: `https://www.instagram.com${path}`,
        originalUrl,
      };
    }

    const direct = path.match(IG_ANY_PATH_RE);
    if (direct) {
      const type = direct[1].toLowerCase();
      const shortcode = direct[2]; // case-sensitive
      const mediaTypeHint = type.startsWith("reel") ? "reel" : type === "tv" ? "tv" : "post";
      const canonicalKind = mediaTypeHint === "reel" ? "reel" : "p";
      return {
        kind: "instagram",
        shortcode,
        mediaTypeHint,
        url: `https://www.instagram.com/${canonicalKind}/${shortcode}/`,
        originalUrl,
      };
    }
    return { kind: "unsupported_downloader", platform: "instagram", reason: "profile", originalUrl };
  }

  // ---------- تیک‌تاک ----------
  if (TIKTOK_SHORT_HOSTS.has(host)) {
    return { kind: "tiktok", url: originalUrl, originalUrl };
  }

  if (TIKTOK_HOSTS.has(host) || host === "tiktok.com") {
    if (/\/live(?:\/|$)/i.test(path)) {
      return { kind: "unsupported_downloader", platform: "tiktok", reason: "live", originalUrl };
    }
    const item = path.match(TT_ITEM_RE);
    if (item) {
      const isPhotoHint = item[2].toLowerCase() === "photo";
      const videoId = item[3];
      return {
        kind: "tiktok",
        videoId,
        isPhotoHint,
        url: `https://www.tiktok.com/@${item[1]}/${isPhotoHint ? "photo" : "video"}/${videoId}`,
        originalUrl,
      };
    }
    const mobile = path.match(TT_MOBILE_V_RE);
    if (mobile) {
      return {
        kind: "tiktok",
        videoId: mobile[1],
        url: `https://www.tiktok.com/@_/video/${mobile[1]}`,
        originalUrl,
      };
    }
    if (TT_SHORT_PATH_RE.test(path)) {
      return { kind: "tiktok", url: `https://www.tiktok.com${path}`, originalUrl };
    }
    return { kind: "unsupported_downloader", platform: "tiktok", reason: "profile", originalUrl };
  }

  return null;
}

/** آیا متن اصلاً لینک اینستاگرام/تیک‌تاک است؟ (برای تصمیم‌گیری در روتر متن) */
export function looksLikeDownloaderLink(text: string): boolean {
  const match = text.match(URL_EXTRACT_RE);
  if (!match) return false;
  try {
    const host = normalizeHost(new URL(stripTrailingPunctuation(match[0])).hostname);
    if (INSTAGRAM_HOSTS.has(host) || TIKTOK_HOSTS.has(host) || TIKTOK_SHORT_HOSTS.has(host)) {
      return true;
    }
    return host.endsWith(".tiktok.com") || host.endsWith(".instagram.com");
  } catch {
    return false;
  }
}

export const downloaderCacheKey = (
  platform: DownloaderPlatform,
  mediaId: string
): string => `video:${platform === "instagram" ? "ig" : "tt"}:${mediaId}`;

export function buildDownloaderQueryHash(rawQuery: string): string {
  return createHash("sha256").update(rawQuery.trim()).digest("hex").slice(0, 32);
}

/** حداکثر طول کپشن امن برای تلگرام */
export function clampCaption(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const text = raw.replace(/\r/g, "").trim();
  if (!text) return undefined;
  if (text.length <= MAX_DOWNLOADER_CAPTION_CHARS) return text;
  return `${text.slice(0, MAX_DOWNLOADER_CAPTION_CHARS - 1).trimEnd()}…`;
}
