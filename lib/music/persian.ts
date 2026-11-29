import * as cheerio from "cheerio";
import {
  cleanMediaTitle,
  isSafeHttpUrl,
  normalizeMusicText,
  parseArtistAndTitle,
  type SourcedMp3,
} from "./types";

const PERSIAN_SCRAPE_TIMEOUT_MS = 8_000;

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.8,en;q=0.7",
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let _fetchOverride: FetchLike | null = null;

/** فقط برای تست‌های خودکار */
export function setPersianFetchForTests(fn: FetchLike | null) {
  _fetchOverride = fn;
}

function getBaseUrls(): string[] {
  const custom = process.env.MUSICFA_BASE_URL?.trim();
  const defaults = ["https://music-fa.com", "https://musics-fa.com"];
  if (custom && isSafeHttpUrl(custom)) {
    const clean = custom.replace(/\/+$/, "");
    return [clean, ...defaults.filter((u) => u !== clean)];
  }
  return defaults;
}

async function fetchHtml(url: string): Promise<string | null> {
  if (!isSafeHttpUrl(url)) return null;
  const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
  try {
    const res = await doFetch(url, {
      headers: DEFAULT_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(PERSIAN_SCRAPE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch (err) {
    console.warn("persian fetchHtml error:", err instanceof Error ? err.message : "unknown");
    return null;
  }
}

export interface PersianSearchCandidate {
  url: string;
  title: string;
  score: number;
}

const STOPWORDS = new Set(["آهنگ", "دانلود", "جدید", "موزیک", "اهنگ", "با", "کیفیت", "متن", "و"]);

function extractMeaningfulTokens(query: string): string[] {
  const tokens = normalizeMusicText(query)
    .toLowerCase()
    .split(/[\s\-–—_.,!؟?،]+/)
    .filter((t) => t.length >= 2);
  const meaningful = tokens.filter((t) => !STOPWORDS.has(t));
  return meaningful.length > 0 ? meaningful : tokens;
}

function scoreSearchPost(title: string, href: string, query: string): number {
  const titleNorm = normalizeMusicText(title).toLowerCase();
  const hrefLower = decodeURIComponent(href).toLowerCase();
  const tokens = extractMeaningfulTokens(query);

  let score = 0;
  let matched = 0;
  for (const token of tokens) {
    if (titleNorm.includes(token) || hrefLower.includes(token)) {
      matched++;
      score += 30;
    }
  }
  if (tokens.length > 0 && matched === 0) return -100;
  if (tokens.length > 0 && matched === tokens.length) score += 40;

  if (titleNorm.includes("ریمیکس") && !normalizeMusicText(query).includes("ریمیکس")) score -= 20;
  if (titleNorm.includes("آلبوم") && !normalizeMusicText(query).includes("آلبوم")) score -= 15;
  if (titleNorm.includes("موزیک ویدیو")) score -= 20;

  return score;
}

export function parseMusicFaSearchHtml(
  html: string,
  baseUrl: string,
  query: string
): PersianSearchCandidate[] {
  const $ = cheerio.load(html);
  const baseOrigin = new URL(baseUrl).origin;
  const seen = new Set<string>();
  const candidates: PersianSearchCandidate[] = [];

  const selectors = [
    "article h2 a[href]",
    "article h3 a[href]",
    ".mf-post a[href]",
    ".post-title a[href]",
    ".entry-title a[href]",
    "article a[href]",
    "h2 a[href]",
  ];

  for (const selector of selectors) {
    $(selector).each((_, el) => {
      const hrefRaw = $(el).attr("href")?.trim();
      if (!hrefRaw) return;

      let resolved: string;
      try {
        resolved = new URL(hrefRaw, baseUrl).toString();
      } catch {
        return;
      }
      if (!isSafeHttpUrl(resolved)) return;

      const parsed = new URL(resolved);
      if (parsed.origin !== baseOrigin) return;
      if (
        parsed.pathname === "/" ||
        parsed.pathname.includes("/category/") ||
        parsed.pathname.includes("/tag/") ||
        parsed.pathname.includes("/author/") ||
        parsed.pathname.includes("/page/") ||
        parsed.search.includes("?s=") ||
        parsed.search.includes("replytocom=") ||
        /\.mp3(?:$|\?)/i.test(parsed.pathname)
      ) {
        return;
      }
      if (seen.has(resolved)) return;

      const rawTitle =
        $(el).attr("title")?.trim() ||
        $(el).text().trim() ||
        $(el).closest("article").find("h1, h2, h3").first().text().trim();
      const title = normalizeMusicText(rawTitle);
      if (!title || title.length < 3) return;

      seen.add(resolved);
      const score = scoreSearchPost(title, resolved, query);
      if (score >= 0) {
        candidates.push({ url: resolved, title, score });
      }
    });
  }

  return candidates.sort((a, b) => b.score - a.score).slice(0, 5);
}

export function parseMusicFaPostHtml(html: string, postUrl: string): SourcedMp3 | null {
  const $ = cheerio.load(html);
  const links: { url: string; label: string; score: number }[] = [];
  const seen = new Set<string>();

  const considerUrl = (rawHref: string | undefined, rawLabel: string) => {
    if (!rawHref) return;
    let resolved: string;
    try {
      resolved = new URL(rawHref.trim(), postUrl).toString();
    } catch {
      return;
    }
    if (!isSafeHttpUrl(resolved)) return;
    if (!/\.mp3(?:$|\?|#)/i.test(resolved)) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);

    const label = normalizeMusicText(rawLabel).toLowerCase();
    const urlLower = resolved.toLowerCase();
    let score = 0;

    if (urlLower.includes("320") || label.includes("320") || label.includes("کیفیت عالی")) {
      score += 100;
    } else if (urlLower.includes("128") || label.includes("128") || label.includes("متوسط")) {
      score += 30;
    } else {
      score += 50;
    }

    if (/\.mp3$/i.test(new URL(resolved).pathname)) score += 10;
    if (
      urlLower.includes("demo") ||
      urlLower.includes("preview") ||
      urlLower.includes("teaser") ||
      label.includes("دمو") ||
      label.includes("پیش نمایش")
    ) {
      score -= 80;
    }

    links.push({ url: resolved, label, score });
  };

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    const label = [$(el).text(), $(el).attr("title"), $(el).attr("aria-label")]
      .filter(Boolean)
      .join(" ");
    considerUrl(href, label);
  });

  $("audio source[src], audio[src]").each((_, el) => {
    considerUrl($(el).attr("src"), "audio player");
  });

  if (links.length === 0) return null;

  links.sort((a, b) => b.score - a.score);
  const best = links[0];

  const rawHeading =
    $("h1").first().text().trim() ||
    $('meta[property="og:title"]').attr("content")?.trim() ||
    "";
  const cleanedHeading = cleanMediaTitle(rawHeading);
  const parsedMeta = cleanedHeading ? parseArtistAndTitle(cleanedHeading) : null;

  const rawCover =
    $('meta[property="og:image"]').attr("content")?.trim() ||
    $("article img").first().attr("src")?.trim() ||
    undefined;
  let coverUrl: string | undefined;
  if (rawCover) {
    try {
      const resolvedCover = new URL(rawCover, postUrl).toString();
      if (isSafeHttpUrl(resolvedCover)) coverUrl = resolvedCover;
    } catch {
      coverUrl = undefined;
    }
  }

  return {
    mp3Url: best.url,
    source: "persian",
    qualityLabel: best.score >= 100 ? "320kbps" : "MP3",
    title: parsedMeta?.title,
    artist: parsedMeta?.artist && parsedMeta.artist !== "Unknown Artist" ? parsedMeta.artist : undefined,
    coverUrl,
  };
}

export async function searchPersianMp3(query: string): Promise<SourcedMp3 | null> {
  const cleanQuery = normalizeMusicText(query);
  if (!cleanQuery) return null;

  for (const baseUrl of getBaseUrls()) {
    const searchUrl = `${baseUrl}/?s=${encodeURIComponent(cleanQuery)}`;
    const searchHtml = await fetchHtml(searchUrl);
    if (!searchHtml) continue;

    const candidates = parseMusicFaSearchHtml(searchHtml, baseUrl, cleanQuery);
    for (const candidate of candidates.slice(0, 2)) {
      const postHtml = await fetchHtml(candidate.url);
      if (!postHtml) continue;

      const parsed = parseMusicFaPostHtml(postHtml, candidate.url);
      if (parsed) return parsed;
    }
  }

  return null;
}
