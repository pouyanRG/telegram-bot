import * as cheerio from "cheerio";
import {
  classifyUserInput,
  cleanMediaTitle,
  isPersianText,
  isSafeHttpUrl,
  normalizeMusicText,
  normalizeReleaseDate,
  parseArtistAndTitle,
  resolvePersianArtistAlias,
  toSmallCoverUrl,
  type SourcedMp3,
} from "./types";
import {
  emitMusicEvent,
  emitMusicFailure,
  emitProviderOutcome,
  withinMusicScope,
} from "./musicDiagnostics";
import type { DiagnosticAttempt } from "./spotifyMusicVideoDiagnostics";

const PERSIAN_SCRAPE_TIMEOUT_MS = 6_500;

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.8,en;q=0.7",
};

const PERSIAN_SITE_WAVES: readonly (readonly string[])[] = [
  ["https://music-fa.com", "https://upmusics.com", "https://ganja2music.com"],
  [
    "https://rozmusic.com",
    "https://tabamusic.com",
    "https://pop-music.ir",
    "https://musics-fa.com",
  ],
];

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let _fetchOverride: FetchLike | null = null;

/** فقط برای تست‌های خودکار */
export function setPersianFetchForTests(fn: FetchLike | null) {
  _fetchOverride = fn;
}

function stripWww(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

function isSameSiteHost(hostA: string, hostB: string): boolean {
  const a = stripWww(hostA);
  const b = stripWww(hostB);
  if (!a || !b) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function getCustomBaseUrls(): string[] {
  const urls: string[] = [];
  const primary = process.env.MUSICFA_BASE_URL?.trim();
  if (primary && isSafeHttpUrl(primary)) {
    urls.push(primary.replace(/\/+$/, ""));
  }
  const extras = process.env.PERSIAN_MUSIC_URLS?.split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter((s) => isSafeHttpUrl(s));
  if (extras?.length) {
    urls.push(...extras);
  }
  return [...new Set(urls)];
}

function safeHostLabel(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return /^[a-z0-9][a-z0-9.-]{0,63}$/.test(host) ? host : "unknown";
  } catch {
    return "unknown";
  }
}

async function fetchHtml(
  url: string
): Promise<{ html: string; finalUrl: string } | null> {
  if (!isSafeHttpUrl(url)) return null;
  const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
  const startedAt = Date.now();
  try {
    const res = await doFetch(url, {
      headers: DEFAULT_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(PERSIAN_SCRAPE_TIMEOUT_MS),
    });
    if (!res.ok) {
      emitMusicEvent({
        event: "music_provider",
        stage: "persian_fetch",
        status: "failure",
        failureReason: "http_error",
        startedAt,
        details: {
          provider: "persian",
          site: safeHostLabel(url),
          operation: "fetch_html",
          httpStatus: res.status,
          contentType: res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? null,
        },
      });
      return null;
    }
    const html = await res.text();
    const finalUrl = res.url && isSafeHttpUrl(res.url) ? res.url : url;
    return { html, finalUrl };
  } catch (err) {
    console.warn("persian fetchHtml error:", err instanceof Error ? err.message : "unknown");
    emitMusicFailure({
      event: "music_provider",
      stage: "persian_fetch",
      error: err,
      failureReason: "persian_fetch_failed",
      startedAt,
      details: {
        provider: "persian",
        site: safeHostLabel(url),
        operation: "fetch_html",
      },
    });
    return null;
  }
}

export interface PersianSearchCandidate {
  url: string;
  title: string;
  score: number;
}

const STOPWORDS = new Set([
  "آهنگ",
  "دانلود",
  "جدید",
  "موزیک",
  "اهنگ",
  "با",
  "کیفیت",
  "متن",
  "و",
  "از",
  "به",
  "نام",
  "song",
  "music",
  "mp3",
  "download",
]);

function extractMeaningfulTokens(query: string): string[] {
  const tokens = normalizeMusicText(query)
    .toLowerCase()
    .split(/[\s\-–—_.,!؟?،()[\]|]+/)
    .filter((t) => t.length >= 2);
  const meaningful = tokens.filter((t) => !STOPWORDS.has(t));
  return meaningful.length > 0 ? meaningful : tokens;
}

function scoreSearchPost(title: string, href: string, query: string): number {
  const titleNorm = normalizeMusicText(title).toLowerCase();
  let hrefDecoded = href.toLowerCase();
  try {
    hrefDecoded = decodeURIComponent(href).toLowerCase().replace(/[-_]+/g, " ");
  } catch {
    hrefDecoded = href.toLowerCase().replace(/[-_]+/g, " ");
  }

  const tokens = extractMeaningfulTokens(query);

  let score = 0;
  let matched = 0;
  for (const token of tokens) {
    if (titleNorm.includes(token) || hrefDecoded.includes(token)) {
      matched++;
      score += 30;
    }
  }
  if (tokens.length > 0 && matched === 0) {
    // برای کوئری شعری: کلمات شعر در عنوان پست نیستند ولی در متن کامل پست (که جستجوی
    // وردپرس سایت ایندکس می‌کند) هستند؛ پس نبودِ match عنوانی نباید پست را رد کند.
    // امتیاز ۰ یعنی «نامطمئن» — کاندیدا می‌ماند و در انتخاب نهایی با بقیه مقایسه می‌شود.
    return classifyUserInput(query).kind === "lyrics" ? 0 : -100;
  }
  if (tokens.length >= 2 && matched < Math.min(2, Math.ceil(tokens.length * 0.5))) {
    score -= 15;
  }
  if (tokens.length > 0 && matched === tokens.length) score += 40;

  const queryNorm = normalizeMusicText(query).toLowerCase();
  if (titleNorm.includes("ریمیکس") && !queryNorm.includes("ریمیکس") && !queryNorm.includes("remix")) {
    score -= 20;
  }
  if (titleNorm.includes("آلبوم") && !queryNorm.includes("آلبوم")) score -= 15;
  if (titleNorm.includes("موزیک ویدیو") || titleNorm.includes("تیزر")) score -= 25;
  if (titleNorm.includes("دمو") && !queryNorm.includes("دمو")) score -= 25;

  return score;
}

export function parseMusicFaSearchHtml(
  html: string,
  baseUrl: string,
  query: string
): PersianSearchCandidate[] {
  const $ = cheerio.load(html);
  const baseHost = new URL(baseUrl).hostname;
  const seen = new Set<string>();
  const candidates: PersianSearchCandidate[] = [];

  const selectors = [
    "article h2 a[href]",
    "article h3 a[href]",
    ".mf-post a[href]",
    ".post-title a[href]",
    ".entry-title a[href]",
    ".title-post a[href]",
    ".post h2 a[href]",
    ".post h3 a[href]",
    "article a[href]",
    "h2 a[href]",
    "h3 a[href]",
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
      // Accept www / subdomain variants and final redirect origin
      if (!isSameSiteHost(parsed.hostname, baseHost)) return;
      if (
        parsed.pathname === "/" ||
        parsed.pathname.includes("/category/") ||
        parsed.pathname.includes("/tag/") ||
        parsed.pathname.includes("/author/") ||
        parsed.pathname.includes("/page/") ||
        parsed.pathname.includes("/artist/") ||
        parsed.pathname.includes("/wp-login") ||
        parsed.pathname.includes("/wp-admin") ||
        parsed.pathname.includes("/contact") ||
        parsed.pathname.includes("/about") ||
        parsed.search.includes("?s=") ||
        parsed.search.includes("replytocom=") ||
        /\.(?:mp3|mp4|zip|jpg|jpeg|png|webp)(?:$|\?)/i.test(parsed.pathname)
      ) {
        return;
      }
      if (seen.has(resolved)) return;

      const rawTitle =
        $(el).attr("title")?.trim() ||
        $(el).text().trim() ||
        $(el).closest("article, .post").find("h1, h2, h3").first().text().trim();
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

export function parseMusicFaPostHtml(
  html: string,
  postUrl: string,
  matchScore?: number
): SourcedMp3 | null {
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
    if (!/\.(?:mp3|m4a)(?:$|\?|#)/i.test(resolved)) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);

    const label = normalizeMusicText(rawLabel).toLowerCase();
    const urlLower = resolved.toLowerCase();
    const pathname = new URL(resolved).pathname;
    let score = 0;

    if (urlLower.includes("320") || label.includes("320") || label.includes("کیفیت عالی")) {
      score += 100;
    } else if (urlLower.includes("128") || label.includes("128") || label.includes("متوسط")) {
      score += 30;
    } else {
      score += 50;
    }

    if (/\.mp3$/i.test(pathname)) score += 10;
    else if (/\.m4a$/i.test(pathname)) score += 5;

    if (
      urlLower.includes("demo") ||
      urlLower.includes("preview") ||
      urlLower.includes("teaser") ||
      label.includes("دمو") ||
      label.includes("پیش نمایش") ||
      label.includes("تیزر")
    ) {
      score -= 120;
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

  $("audio source[src], audio[src], [data-mp3], [data-audio], [data-src]").each((_, el) => {
    considerUrl(
      $(el).attr("src") || $(el).attr("data-mp3") || $(el).attr("data-audio") || $(el).attr("data-src"),
      "audio player"
    );
  });

  // Fallback for sites that inject direct MP3/M4A URLs inside inline JS players
  if (links.length === 0) {
    const inlineMatches =
      html.match(/https?:\/\/[^\s"'<>\\]+\.(?:mp3|m4a)(?:\?[^\s"'<>\\]*)?/gi) ?? [];
    for (const m of inlineMatches) {
      considerUrl(m, "inline audio");
    }
  }

  const validLinks = links.filter((l) => l.score >= 0);
  if (validLinks.length === 0) return null;

  validLinks.sort((a, b) => b.score - a.score);
  const best = validLinks[0];
  const isM4a = /\.m4a(?:$|\?|#)/i.test(best.url);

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

  // تاریخ انتشار: تگ استاندارد وردپرس و در صورت نبود، متن «تاریخ انتشار» صفحه
  const rawPublished =
    $('meta[property="article:published_time"]').attr("content")?.trim() ||
    $('meta[property="article:modified_time"]').attr("content")?.trim() ||
    $('time[datetime]').attr("datetime")?.trim() ||
    "";
  const metaReleaseDate =
    normalizeReleaseDate(rawPublished) ||
    normalizeReleaseDate(
      html
        .match(
          /(?:تاریخ\s*(?:انتشار|ارسال)|publication\s*date)[^0-9]{0,24}(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/i
        )
        ?.slice(1, 4)
        .join("-") ?? ""
    );

  return {
    mp3Url: best.url,
    source: "persian",
    qualityLabel: best.score >= 100 ? "320kbps" : isM4a ? "M4A" : "MP3",
    fileExtension: isM4a ? "m4a" : "mp3",
    title: parsedMeta?.title,
    artist:
      parsedMeta?.artist && parsedMeta.artist !== "Unknown Artist" ? parsedMeta.artist : undefined,
    coverUrl,
    coverThumbUrl: toSmallCoverUrl(coverUrl),
    releaseDate: metaReleaseDate,
    ...(matchScore !== undefined ? { matchScore } : {}),
  };
}

type WpRestPost = {
  link?: string;
  date?: string;
  modified?: string;
  title?: { rendered?: string };
  content?: { rendered?: string };
};

export async function searchSingleSiteWpRest(
  baseUrl: string,
  query: string
): Promise<SourcedMp3 | null> {
  const apiUrl = `${baseUrl}/wp-json/wp/v2/posts?search=${encodeURIComponent(query)}&per_page=5&_fields=link,date,modified,title,content`;
  if (!isSafeHttpUrl(apiUrl)) return null;

  const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
  try {
    const res = await doFetch(apiUrl, {
      headers: {
        "User-Agent": DEFAULT_HEADERS["User-Agent"],
        Accept: "application/json",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return null;
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("json")) return null;

    const posts = (await res.json()) as WpRestPost[];
    if (!Array.isArray(posts) || posts.length === 0) return null;

    const scored = posts
      .map((post) => {
        const link = typeof post.link === "string" ? post.link : "";
        const rawTitle = cheerio.load(post.title?.rendered ?? "").text().trim();
        if (!isSafeHttpUrl(link) || !rawTitle) return null;
        const score = scoreSearchPost(rawTitle, link, query);
        if (score < 0) return null;
        return { post, link, rawTitle, score };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .sort((a, b) => b.score - a.score);

    // فیلد date در WP REST API تاریخ انتشار را به فرمت ISO برمی‌گرداند
    for (const item of scored.slice(0, 2)) {
      const itemReleaseDate =
        normalizeReleaseDate(item.post.date) ?? normalizeReleaseDate(item.post.modified);
      const wpReleaseDate = itemReleaseDate;
      const renderedContent = item.post.content?.rendered ?? "";
      if (renderedContent.includes(".mp3") || renderedContent.includes(".m4a")) {
        const syntheticHtml = `<html><body><h1>${item.rawTitle}</h1><article>${renderedContent}</article></body></html>`;
        const directHit = parseMusicFaPostHtml(syntheticHtml, item.link, item.score);
        if (directHit) {
          return {
            ...directHit,
            matchScore: directHit.matchScore ?? item.score,
            releaseDate: directHit.releaseDate ?? itemReleaseDate ?? wpReleaseDate,
          };
        }
      }
      const postPage = await fetchHtml(item.link);
      if (postPage) {
        const parsed = parseMusicFaPostHtml(postPage.html, postPage.finalUrl, item.score);
        if (parsed) {
          return {
            ...parsed,
            matchScore: parsed.matchScore ?? item.score,
            releaseDate: parsed.releaseDate ?? itemReleaseDate ?? wpReleaseDate,
          };
        }
      }
    }
  } catch (error) {
    // Site may disable WP REST API; HTML search handles it
    emitMusicFailure({
      event: "music_provider",
      stage: "persian_wp_rest",
      error,
      failureReason: "persian_wp_rest_failed",
      details: { provider: "persian", site: safeHostLabel(baseUrl), operation: "search_wp_rest" },
    });
  }
  return null;
}

async function searchSinglePersianSite(baseUrl: string, query: string): Promise<SourcedMp3 | null> {
  const searchUrl = `${baseUrl}/?s=${encodeURIComponent(query)}`;
  const searchPage = await fetchHtml(searchUrl);

  if (searchPage) {
    const candidates = parseMusicFaSearchHtml(searchPage.html, searchPage.finalUrl, query);
    for (const candidate of candidates.slice(0, 2)) {
      const postPage = await fetchHtml(candidate.url);
      if (!postPage) continue;
      const parsed = parseMusicFaPostHtml(postPage.html, postPage.finalUrl, candidate.score);
      if (parsed) return parsed;
    }
  }

  const wpHit = await searchSingleSiteWpRest(baseUrl, query);
  if (wpHit) return wpHit;

  return null;
}

export function buildPersianSearchQueries(params: {
  artist?: string;
  title?: string;
  rawQuery?: string;
}): string[] {
  const queries: string[] = [];
  const pushUnique = (val?: string | null) => {
    if (!val) return;
    const clean = normalizeMusicText(val);
    if (clean.length < 2) return;
    if (!queries.includes(clean)) queries.push(clean);
  };

  const artist = params.artist && params.artist !== "Unknown Artist" ? params.artist : "";
  const title = params.title && params.title !== "Unknown Track" ? params.title : "";
  const raw = params.rawQuery ? normalizeMusicText(params.rawQuery) : "";

  if (artist && title && isPersianText(`${artist} ${title}`)) {
    pushUnique(`${artist} ${title}`);
  }

  // If Shazam/YouTube returned Latin artist name for an Iranian singer, add Persian alias + title
  const persianAlias = artist ? resolvePersianArtistAlias(artist) : null;
  if (persianAlias && title) {
    pushUnique(`${persianAlias} ${title}`);
  }

  if (raw && isPersianText(raw) && classifyUserInput(raw).kind !== "lyrics") {
    pushUnique(raw);
  }

  if (artist && title) {
    pushUnique(`${artist} ${title}`);
  }

  if (title && isPersianText(title)) {
    pushUnique(title);
  }

  if (raw && classifyUserInput(raw).kind !== "lyrics") {
    pushUnique(raw);
  }

  return queries.slice(0, 3);
}

export async function searchPersianMp3(
  queryOrQueries: string | string[]
): Promise<SourcedMp3 | null> {
  return withinMusicScope(async () => {
  const startedAt = Date.now();
  const rawList = Array.isArray(queryOrQueries) ? queryOrQueries : [queryOrQueries];
  const queries = [
    ...new Set(rawList.map((q) => normalizeMusicText(q)).filter((q) => q.length >= 2)),
  ];
  if (queries.length === 0) return null;

  // انتخاب بهترین هیت بین همهٔ کوئری‌ها/امواج/سایت‌ها بر اساس امتیاز تطابق عنوانی پست
  // (به‌جای First-Hit-Wins). در تساوی امتیاز، هیت زودتر (ترتیب کوئری/موج/سایت) برنده است.
  let best: SourcedMp3 | null = null;
  let bestScore = -Infinity;
  const consider = (hit: SourcedMp3 | null) => {
    if (!hit) return;
    const score = hit.matchScore ?? 0;
    if (score > bestScore) {
      best = hit;
      bestScore = score;
    }
  };

  // Deterministic sequential path when test mock is injected
  if (_fetchOverride) {
    const testBases = [
      ...getCustomBaseUrls(),
      "https://music-fa.com",
      "https://musics-fa.com",
    ];
    const uniqueTestBases = [...new Set(testBases)];
    for (const q of queries) {
      for (const baseUrl of uniqueTestBases) {
        consider(await searchSinglePersianSite(baseUrl, q));
      }
    }
    emitProviderOutcome({
      provider: "persian",
      startedAt,
      aggregate: true,
      result: best ? { source: "persian", qualityLabel: (best as SourcedMp3).qualityLabel, fileExtension: (best as SourcedMp3).fileExtension } : null,
      failureReason: best ? null : "persian_sites_no_match",
      details: { queryCount: queries.length, siteCount: uniqueTestBases.length, mockTransport: true },
    });
    return best;
  }

  const customUrls = getCustomBaseUrls();
  const waves: string[][] = customUrls.length
    ? [customUrls, ...PERSIAN_SITE_WAVES.map((w) => w.filter((u) => !customUrls.includes(u)))]
    : PERSIAN_SITE_WAVES.map((w) => [...w]);

  const rejectedSites: DiagnosticAttempt[] = [];
  for (const q of queries) {
    for (const wave of waves) {
      if (wave.length === 0) continue;
      const results = await Promise.allSettled(
        wave.map((baseUrl) => searchSinglePersianSite(baseUrl, q))
      );
      results.forEach((r, index) => {
        if (r.status === "fulfilled") {
          consider(r.value);
        } else {
          const site = safeHostLabel(wave[index] ?? "");
          rejectedSites.push({
            attempt: site,
            status: "failure",
            failureReason: "persian_site_rejected",
            errorName: r.reason instanceof Error ? r.reason.name : null,
          });
          emitMusicFailure({
            event: "music_provider",
            stage: "persian_search",
            error: r.reason,
            failureReason: "persian_site_rejected",
            details: { provider: "persian", site, operation: "search_single_site", queryIndex: queries.indexOf(q) },
          });
        }
      });
    }
  }

  emitProviderOutcome({
    provider: "persian",
    startedAt,
    aggregate: true,
    attempts: rejectedSites,
    result: best ? { source: "persian", qualityLabel: (best as SourcedMp3).qualityLabel, fileExtension: (best as SourcedMp3).fileExtension } : null,
    failureReason: best ? null : rejectedSites.length > 0 ? "persian_sites_failed" : "persian_sites_no_match",
    details: {
      queryCount: queries.length,
      waveCount: waves.length,
      rejectedSiteCount: rejectedSites.length,
    },
  });
  return best;
  });
}
