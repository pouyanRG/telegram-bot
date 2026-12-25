import * as cheerio from "cheerio";
import { id3v2Size, readMp3Head } from "./deliveredQuality";
import {
  buildSongTarget,
  compareSongs,
  identitySearchQueries,
  judgeSong,
  matchSong,
  type SongTarget,
} from "./songMatch";
import {
  classifyUserInput,
  cleanMediaTitle,
  isPersianText,
  isSafeHttpUrl,
  normalizeMusicText,
  normalizeReleaseDate,
  parseArtistAndTitle,
  toSmallCoverUrl,
  type SongVerdict,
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
/** سقف هر سایت برای کل کارش (جستجو + صفحهٔ پست + هدر فایل)؛ سایت کند جلوی بقیه را نمی‌گیرد. */
export const PERSIAN_SITE_TIMEOUT_MS = 14_000;
/** بعد از این، اولین نسخهٔ درست کافی است و منتظر سایت‌های کندتر نمی‌مانیم */
export const PERSIAN_FIRST_HIT_AFTER_MS = 9_000;
const AUDIO_HEAD_BYTES = 64 * 1024;
const MAX_ID3_SKIP_BYTES = 3 * 1024 * 1024;

const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "fa-IR,fa;q=0.9,en-US;q=0.8,en;q=0.7",
};

const PERSIAN_SITES: readonly string[] = [
  "https://music-fa.com",
  "https://upmusics.com",
  "https://ganja2music.com",
  "https://rozmusic.com",
  "https://tabamusic.com",
  "https://pop-music.ir",
  "https://musics-fa.com",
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

const boundedSignal = (timeoutMs: number, signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);

async function fetchHtml(
  url: string,
  signal?: AbortSignal
): Promise<{ html: string; finalUrl: string } | null> {
  if (!isSafeHttpUrl(url)) return null;
  const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
  const startedAt = Date.now();
  try {
    const res = await doFetch(url, {
      headers: DEFAULT_HEADERS,
      redirect: "follow",
      signal: boundedSignal(PERSIAN_SCRAPE_TIMEOUT_MS, signal),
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
    if (signal?.aborted) return null; // خودمان متوقفش کردیم؛ خطای سایت نیست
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
  match: SongVerdict;
}

const targetFromQuery = (query: string): SongTarget =>
  buildSongTarget({ ...parseArtistAndTitle(query), identifiedBy: "query" }, query);

/** عنوان پست هم آهنگ را می‌گوید هم خواننده را؛ سایت خودش ناشر است نه کانال شخصی. */
const judgePost = (target: SongTarget, title: string, durationSec?: number) =>
  judgeSong(target, { title, artists: [title], durationSec, descriptiveTitle: true });

export function parseMusicFaSearchHtml(
  html: string,
  baseUrl: string,
  query: string,
  target: SongTarget = targetFromQuery(query)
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

      const match = judgePost(target, title);
      if (match) {
        seen.add(resolved);
        candidates.push({ url: resolved, title, match });
      }
    });
  }

  // با درستیِ یکسان، عنوان کوتاه‌تر چیز اضافه‌ای جز همین آهنگ ندارد
  return candidates.sort((a, b) => compareSongs(a, b) || a.title.length - b.title.length).slice(0, 5);
}

export function parseMusicFaPostHtml(
  html: string,
  postUrl: string,
  target?: SongTarget
): SourcedMp3 | null {
  const $ = cheerio.load(html);
  const links: { url: string; label: string; score: number; named: boolean }[] = [];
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

    // نام فایل («Moein - Kabe (Remix) 320.mp3») لینکِ آهنگ‌های پیشنهادی و نسخه‌های دیگر را لو می‌دهد
    let fileName = pathname.split("/").pop() ?? "";
    try { fileName = decodeURIComponent(fileName); } catch { /* همان نام خام */ }
    const matches = (target?.requests ?? []).map((request) =>
      matchSong(request, { title: fileName.replace(/\.(?:mp3|m4a)$/i, "") }));
    const named = matches.some((match) => match.ok);
    if (!named && matches.some((match) => !match.ok && match.reason === "unwanted_variant")) return;

    links.push({ url: resolved, label, score, named });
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

  const playable = links.filter((l) => l.score >= 0);
  const validLinks = playable.some((l) => l.named) ? playable.filter((l) => l.named) : playable;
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
    credit: { postTitle: rawHeading || undefined, title: parsedMeta?.title, artist: parsedMeta?.artist && parsedMeta.artist !== "Unknown Artist" ? parsedMeta.artist : undefined },
  };
}

/** فقط بایت‌های لازم؛ اگر سرور Range را نفهمد، بقیهٔ پاسخ خوانده نمی‌شود. */
async function fetchAudioBytes(
  url: string,
  start: number,
  signal?: AbortSignal
): Promise<{ bytes: Buffer; totalBytes: number } | null> {
  const doFetch: FetchLike = _fetchOverride ?? ((u, init) => fetch(u, init));
  const res = await doFetch(url, {
    headers: { "User-Agent": DEFAULT_HEADERS["User-Agent"], Range: `bytes=${start}-${start + AUDIO_HEAD_BYTES - 1}` },
    redirect: "follow",
    signal: boundedSignal(4_000, signal),
  });
  if (!res.ok || !res.body) return null;
  const skip = res.status === 206 ? 0 : start;
  const totalBytes = Number(
    res.headers.get("content-range")?.match(/\/(\d+)$/)?.[1] ??
    (res.status === 206 ? 0 : res.headers.get("content-length") ?? 0)
  );
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let received = 0;
  while (received < skip + AUDIO_HEAD_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    received += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return { bytes: Buffer.concat(chunks).subarray(skip), totalBytes };
}

/** بیت‌ریت و مدتِ واقعی از هدر خود فایل؛ برچسب «۳۲۰» سایت این‌جا هیچ اعتباری ندارد. */
async function probeRemoteMp3(url: string, signal?: AbortSignal): Promise<{ kbps: number; durationSec: number } | null> {
  try {
    const head = await fetchAudioBytes(url, 0, signal);
    if (!head?.totalBytes) return null;
    const tagBytes = id3v2Size(head.bytes);
    if (tagBytes > MAX_ID3_SKIP_BYTES) return null;
    const audio = tagBytes + 8_192 <= head.bytes.length
      ? head.bytes.subarray(tagBytes)
      : (await fetchAudioBytes(url, tagBytes, signal))?.bytes;
    return audio ? readMp3Head(audio, head.totalBytes - tagBytes) : null;
  } catch {
    return null; // بیت‌ریت نامعلوم می‌ماند و نامزد بعد از نسخه‌های سنجیده‌شده قرار می‌گیرد
  }
}

/** فایل پیداشده را با هدر خودش می‌سنجد و با مدت واقعی دوباره داوری می‌کند. */
async function verifyHit(
  hit: SourcedMp3 | null,
  postTitle: string,
  target: SongTarget,
  signal?: AbortSignal
): Promise<SourcedMp3 | null> {
  if (!hit) return null;
  const probe = hit.fileExtension === "mp3" ? await probeRemoteMp3(hit.mp3Url, signal) : null;
  const durationSec = probe ? Math.round(probe.durationSec) : hit.durationSec;
  const match = judgePost(target, postTitle, durationSec);
  return match ? { ...hit, durationSec, kbps: probe?.kbps, match, credit: { ...hit.credit, postTitle } } : null;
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
  query: string,
  target: SongTarget = targetFromQuery(query),
  signal?: AbortSignal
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
      signal: boundedSignal(5_000, signal),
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
        const match = judgePost(target, rawTitle);
        return match ? { post, link, rawTitle, match } : null;
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .sort((a, b) => compareSongs(a, b) || a.rawTitle.length - b.rawTitle.length);

    // فیلد date در WP REST API تاریخ انتشار را به فرمت ISO برمی‌گرداند
    for (const item of scored.slice(0, 2)) {
      const releaseDate = normalizeReleaseDate(item.post.date) ?? normalizeReleaseDate(item.post.modified);
      const renderedContent = item.post.content?.rendered ?? "";
      const inline = renderedContent.includes(".mp3") || renderedContent.includes(".m4a")
        ? parseMusicFaPostHtml(`<html><body><h1>${item.rawTitle}</h1><article>${renderedContent}</article></body></html>`, item.link, target)
        : null;
      const page = inline ? null : await fetchHtml(item.link, signal);
      const parsed = inline ?? (page && parseMusicFaPostHtml(page.html, page.finalUrl, target));
      const hit = await verifyHit(parsed, item.rawTitle, target, signal);
      if (hit) return { ...hit, releaseDate: hit.releaseDate ?? releaseDate };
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

/** یک سایت: برای هر کوئری اول جستجوی خود سایت، بعد WP REST؛ اولین فایلِ درست کافی است. */
async function searchSite(
  baseUrl: string,
  queries: string[],
  target: SongTarget,
  signal: AbortSignal
): Promise<SourcedMp3 | null> {
  for (const query of queries) {
    const searchPage = await fetchHtml(`${baseUrl}/?s=${encodeURIComponent(query)}`, signal);
    const posts = searchPage ? parseMusicFaSearchHtml(searchPage.html, searchPage.finalUrl, query, target) : [];
    for (const post of posts.slice(0, 2)) {
      const page = await fetchHtml(post.url, signal);
      const hit = await verifyHit(
        page && parseMusicFaPostHtml(page.html, page.finalUrl, target), post.title, target, signal
      );
      if (hit) return hit;
    }
    const wpHit = posts.length ? null : await searchSingleSiteWpRest(baseUrl, query, target, signal);
    if (wpHit) return wpHit;
    if (signal.aborted) return null;
  }
  return null;
}

/** حداکثر دو کوئری: متن خود کاربر، بعد عنوان شناسایی‌شده (اول نوشتار فارسی، چون سایت‌ها فارسی‌اند). */
export function buildPersianSearchQueries(params: {
  artist?: string;
  title?: string;
  rawQuery?: string;
}): string[] {
  const typed = params.rawQuery && !/https?:\/\//i.test(params.rawQuery) && classifyUserInput(params.rawQuery).kind !== "lyrics"
    ? classifyUserInput(params.rawQuery).cleanQuery || params.rawQuery
    : "";
  const identity = params.title && params.title !== "Unknown Track"
    ? identitySearchQueries({ artist: params.artist ?? "", title: params.title })
    : [];
  const persianFirst = [typed, ...identity.filter(isPersianText)].filter(isPersianText);
  // «-» در جستجوی وردپرس یعنی «بدون این واژه»
  const clean = (value: string) => normalizeMusicText(value.replace(/[-–—|]+/g, " ")).replace(/\s+/g, " ").trim();
  return [...new Set([...persianFirst, typed, ...identity].map(clean).filter((query) => query.length >= 2))].slice(0, 2);
}

/**
 * همهٔ سایت‌ها هم‌زمان، هر کدام با سقف زمان خودش. خروجی فقط نسخه‌های درست است، مرتب از
 * بهترین. با abort شدن signal هرچه تا همان لحظه پیدا شده برمی‌گردد.
 */
export async function findPersianSongs(
  target: SongTarget,
  queries: string[],
  signal?: AbortSignal
): Promise<SourcedMp3[]> {
  return withinMusicScope(async () => {
    if (queries.length === 0 || target.requests.length === 0) return [];
    const startedAt = Date.now();
    const sites = [...new Set([...getCustomBaseUrls(), ...PERSIAN_SITES])];
    const stop = new AbortController();
    const stopped = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const found: (SourcedMp3 | null)[] = sites.map(() => null);
    const failures: DiagnosticAttempt[] = [];

    const isSure = (hit: SourcedMp3 | null) => (hit?.match?.confidence ?? 0) > 0;
    const enoughTimer = setTimeout(() => {
      if (found.some(isSure)) stop.abort();
    }, PERSIAN_FIRST_HIT_AFTER_MS);
    const searches = sites.map(async (site, index) => {
      const siteStop = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          siteStop.abort();
          failures.push({ attempt: safeHostLabel(site), status: "failure", failureReason: "persian_site_timeout" });
          resolve(null);
        }, PERSIAN_SITE_TIMEOUT_MS);
      });
      try {
        const hit = await Promise.race([
          searchSite(site, queries, target, AbortSignal.any([stopped, siteStop.signal])),
          timedOut,
        ]);
        found[index] = hit;
        // نسخهٔ قطعی با ۳۲۰ پیدا شد؛ منتظر سایت‌های کندتر ماندن چیزی اضافه نمی‌کند
        const best = hit?.match?.confidence === 2 && hit.match.basis === target.requests[0].basis && (hit.kbps ?? 0) >= 320;
        if (best || (isSure(hit) && Date.now() - startedAt >= PERSIAN_FIRST_HIT_AFTER_MS)) stop.abort();
      } catch (error) {
        failures.push({
          attempt: safeHostLabel(site),
          status: "failure",
          failureReason: "persian_site_rejected",
          errorName: error instanceof Error ? error.name : null,
        });
      } finally {
        clearTimeout(timer);
      }
    });
    await Promise.race([
      Promise.all(searches),
      new Promise<void>((resolve) => {
        if (stopped.aborted) resolve();
        else stopped.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);
    clearTimeout(enoughTimer);

    const hits = found.filter((hit): hit is SourcedMp3 => hit !== null).sort(compareSongs);
    emitProviderOutcome({
      provider: "persian",
      startedAt,
      aggregate: true,
      attempts: failures,
      result: hits[0] ? { source: "persian", qualityLabel: hits[0].qualityLabel, fileExtension: hits[0].fileExtension } : null,
      failureReason: hits.length ? null : failures.length ? "persian_sites_failed" : "persian_sites_no_match",
      details: { queryCount: queries.length, siteCount: sites.length, hitCount: hits.length, bestKbps: hits[0]?.kbps ?? null },
    });
    return hits;
  });
}
