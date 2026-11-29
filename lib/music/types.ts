import { createHash } from "node:crypto";
import { isIP } from "node:net";

export const MAX_MUSIC_INPUT_BYTES = 20 * 1024 * 1024;
export const MAX_TELEGRAM_AUDIO_URL_BYTES = 50 * 1024 * 1024;
export const MUSIC_FETCH_TIMEOUT_MS = 12_000;

export type MusicInputKind = "text" | "voice" | "video" | "audio";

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
  source: "persian" | "cobalt";
  qualityLabel?: string;
  title?: string;
  artist?: string;
  coverUrl?: string;
  durationSec?: number;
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
