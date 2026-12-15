import { isSafeHttpUrl } from "@/lib/music/types";
import {
  classifyInstagramFetchError,
  detectInstagramLoginWallHint,
  safeContentType,
  safeHttpStatus,
  type InstagramAbortSource,
  type InstagramDiagnosticsSession,
  type InstagramFallbackAttemptDiagnostic,
  type InstagramFallbackAttemptName,
  type InstagramFallbackDiagnostic,
  type InstagramFallbackFailureReason,
  type InstagramFallbackPageInspection,
  type InstagramMediaTypeHint,
} from "./instagramDiagnostics";
import { downloaderFetch, extractInstagramGqlData } from "./providers";
import {
  downloaderCacheKey,
  type DownloaderMediaItem,
  type ResolvedDownloaderMedia,
} from "./types";

/**
 * Fallback مستقیم، بدون کلید، بدون VPS و بدون Cobalt برای دانلودر اینستاگرام.
 *
 * - فقط وقتی اجرا می‌شود که هر سه Provider فعلی (GraphQL، Embed، Mirror)
 *   نتیجه‌ای برنگردانده باشند.
 * - با تنظیم `IG_WEB_FALLBACK=0` (یا `false`) بلافاصله غیرفعال می‌شود.
 * - فقط با دامنه‌های رسمی `instagram.com` ارتباط برقرار می‌کند و از مسیرهای
 *   به‌روز ۲۰۲۶ (مشابه yt-dlp) استفاده می‌کند:
 *   ۱) GET صفحهٔ `/p/{shortcode}/` با UA `TelegramBot` (خواندن `data-sjs` و `og:video`)
 *   ۲) GET صفحهٔ `/p/{shortcode}/` با هدرهای ناوبری Chrome (خواندن `data-sjs` + `lsd`/`csrftoken`)
 *   ۳) GET `get_ruling_for_content` (دریافت `csrftoken` و تشخیص محتوای محدودشده)
 *   ۴) POST `/api/graphql` (کوئری جدید PolarisLoggedOut با `media_id`، `lsd` و `csrftoken`)
 *   ۵) POST `/graphql/query` با `lsd`/`csrftoken` تازه و `doc_id` جدیدتر
 *   ۶) GET `/reel/{shortcode}/embed/captioned/` با UA `facebookexternalhit` (فقط برای ریلز)
 * - هیچ URL، کوکی، توکن، `shortcode`، `mediaId` یا `doc_id` را در لاگ ثبت نمی‌کند.
 */

const FALLBACK_PROVIDER = "ig-web-fallback" as const;
const FALLBACK_RANK = 55;
const ATTEMPT_TIMEOUT_MS = 4_000;
const FALLBACK_TOTAL_BUDGET_MS = 12_000;
const MAX_REDIRECT_HOPS = 3;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_WALK_NODES = 15_000;
const MAX_WALK_DEPTH = 30;

const IG_WEB_APP_ID = "936619743392459";
const IG_ASBD_ID = "359341";
const IG_DEFAULT_POLARIS_DOC_ID = "27130156389949648";
const IG_DEFAULT_FALLBACK_DOC_ID = "27128499623469141";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const TELEGRAM_BOT_UA = "TelegramBot (like TwitterBot)";
const FACEBOOK_PREVIEW_UA =
  "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
const IG_CDN_HEADERS: Record<string, string> = {
  Referer: "https://www.instagram.com/",
};

const ALLOWED_IG_HOSTS = new Set([
  "instagram.com",
  "www.instagram.com",
  "m.instagram.com",
  "i.instagram.com",
]);
const ALLOWED_ANON_COOKIES = new Set(["csrftoken", "mid", "ig_did", "datr"]);
const SAFE_COOKIE_VALUE_RE = /^[A-Za-z0-9._~:+/=-]{1,256}$/;
const SHORTCODE_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const SJS_SCRIPT_RE = /<script\b[^>]*\bdata-sjs\b[^>]*>(\{[\s\S]*?\})<\/script>/gi;
const META_TAG_RE = /<meta\b[^>]*>/gi;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>;

type SessionTokens = {
  csrfToken?: string;
  lsd?: string;
  cookies: Map<string, string>;
};

export function isInstagramWebFallbackEnabled(): boolean {
  const raw = process.env.IG_WEB_FALLBACK?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

/** تبدیل shortcode اینستاگرام به media_id عددی (مشابه _id_to_pk در yt-dlp) */
export function shortcodeToMediaId(shortcode: string): string | null {
  const trimmed = shortcode.trim();
  if (!trimmed) return null;
  const code = trimmed.length > 28 ? trimmed.slice(0, -28) : trimmed;
  if (!/^[A-Za-z0-9_-]{1,28}$/.test(code)) return null;
  let id = BigInt(0);
  const base = BigInt(64);
  for (let i = 0; i < code.length; i++) {
    const idx = SHORTCODE_ALPHABET.indexOf(code[i]);
    if (idx < 0) return null;
    id = id * base + BigInt(idx);
  }
  return id.toString();
}

function isAllowedInstagramUrl(rawUrl: string): boolean {
  if (!isSafeHttpUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    return ALLOWED_IG_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isLoginPath(rawUrl: string): boolean {
  try {
    const { pathname } = new URL(rawUrl);
    return pathname === "/" || pathname.startsWith("/accounts/login");
  } catch {
    return false;
  }
}

function safeUrl(value: unknown): string | undefined {
  return typeof value === "string" && isSafeHttpUrl(value) ? value : undefined;
}

function toNumber(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function getSetCookieHeaders(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetSetCookie.getSetCookie === "function") {
    return withGetSetCookie.getSetCookie();
  }
  const combined = headers.get("set-cookie");
  return combined ? combined.split(/,(?=\s*[A-Za-z0-9_-]+=)/) : [];
}

function harvestCookiesFromHeaders(headers: Headers, tokens: SessionTokens) {
  for (const header of getSetCookieHeaders(headers)) {
    const firstPair = header.split(";")[0]?.trim();
    if (!firstPair) continue;
    const eq = firstPair.indexOf("=");
    if (eq <= 0) continue;
    const name = firstPair.slice(0, eq).trim().toLowerCase();
    const value = firstPair.slice(eq + 1).trim();
    if (!ALLOWED_ANON_COOKIES.has(name) || !SAFE_COOKIE_VALUE_RE.test(value)) continue;
    tokens.cookies.set(name, value);
    if (name === "csrftoken") {
      tokens.csrfToken = value;
    }
  }
}

function harvestTokensFromHtml(html: string, tokens: SessionTokens) {
  if (!tokens.lsd) {
    const eqmcMatch = html.match(/<script\b[^>]*\bid=["']__eqmc["'][^>]*>([\s\S]*?)<\/script>/i);
    if (eqmcMatch?.[1]) {
      try {
        const parsed = JSON.parse(eqmcMatch[1]) as { l?: unknown };
        if (typeof parsed?.l === "string" && parsed.l.trim().length > 0 && parsed.l.length <= 200) {
          tokens.lsd = parsed.l.trim();
        }
      } catch {
        // نادیده گرفتن JSON نامعتبر
      }
    }
  }
  if (!tokens.lsd) {
    const lsdMatch = html.match(/\["LSD",\[\],\{"token":"([^"\\]{1,200})"/);
    if (lsdMatch?.[1]) tokens.lsd = lsdMatch[1];
  }
  if (!tokens.csrfToken) {
    const csrfMatch = html.match(/"csrf_token"\s*:\s*"([^"\\]{1,256})"/);
    if (csrfMatch?.[1] && SAFE_COOKIE_VALUE_RE.test(csrfMatch[1])) {
      tokens.csrfToken = csrfMatch[1];
      tokens.cookies.set("csrftoken", csrfMatch[1]);
    }
  }
  if (!tokens.cookies.has("ig_did")) {
    const didMatch = html.match(/"device_id"\s*:\s*"([^"\\]{1,256})"/);
    if (didMatch?.[1] && SAFE_COOKIE_VALUE_RE.test(didMatch[1])) {
      tokens.cookies.set("ig_did", didMatch[1]);
    }
  }
  if (!tokens.cookies.has("mid")) {
    const midMatch = html.match(/"machine_id"\s*:\s*"([^"\\]{1,256})"/);
    if (midMatch?.[1] && SAFE_COOKIE_VALUE_RE.test(midMatch[1])) {
      tokens.cookies.set("mid", midMatch[1]);
    }
  }
}

function serializeCookies(tokens: SessionTokens): string | undefined {
  if (tokens.cookies.size === 0) return undefined;
  return [...tokens.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function readTextLimited(res: Response, maxBytes: number): Promise<{ text: string; bytes: number }> {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = await res.text();
    const bytes = Buffer.byteLength(text, "utf8");
    return { text: bytes > maxBytes ? text.slice(0, maxBytes) : text, bytes };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks, total).toString("utf8");
  return { text, bytes: total };
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, "&")
    .replace(/&#0*38;/g, "&")
    .replace(/&#x0*26;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'");
}

function readMetaContent(html: string, keys: readonly string[]): string | undefined {
  const wanted = new Set(keys.map((k) => k.toLowerCase()));
  META_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = META_TAG_RE.exec(html)) !== null) {
    const tag = match[0];
    const propMatch = tag.match(/\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const prop = (propMatch?.[1] ?? propMatch?.[2] ?? "").trim().toLowerCase();
    if (!prop || !wanted.has(prop)) continue;
    const contentMatch = tag.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const content = (contentMatch?.[1] ?? contentMatch?.[2] ?? "").trim();
    if (content) return decodeHtmlEntities(content);
  }
  return undefined;
}

type WalkFindings = {
  polarisMedia: AnyRecord | null;
  ifNotGated: AnyRecord | null;
  webInfoItem: AnyRecord | null;
  shortcodeMedia: AnyRecord | null;
  hasVideoVersions: boolean;
  hasVideoUrl: boolean;
  hasDashManifest: boolean;
};

function createEmptyFindings(): WalkFindings {
  return {
    polarisMedia: null,
    ifNotGated: null,
    webInfoItem: null,
    shortcodeMedia: null,
    hasVideoVersions: false,
    hasVideoUrl: false,
    hasDashManifest: false,
  };
}

function walkJsonForNodes(root: unknown, findings: WalkFindings) {
  if (!root || typeof root !== "object") return;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let visited = 0;

  while (stack.length > 0 && visited < MAX_WALK_NODES) {
    const current = stack.pop()!;
    const { value, depth } = current;
    if (!value || typeof value !== "object" || depth > MAX_WALK_DEPTH) continue;
    visited++;

    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        if (value[i] && typeof value[i] === "object") {
          stack.push({ value: value[i], depth: depth + 1 });
        }
      }
      continue;
    }

    const obj = value as AnyRecord;
    if (obj.xig_polaris_media && typeof obj.xig_polaris_media === "object") {
      findings.polarisMedia = obj.xig_polaris_media;
      const ungated = obj.xig_polaris_media.if_not_gated_logged_out;
      if (ungated && typeof ungated === "object") {
        findings.ifNotGated = ungated;
      }
    }
    const webItems = obj.xdt_api__v1__media__shortcode__web_info?.items;
    if (!findings.webInfoItem && Array.isArray(webItems) && webItems[0] && typeof webItems[0] === "object") {
      findings.webInfoItem = webItems[0];
    }
    const sc = obj.xdt_shortcode_media ?? obj.shortcode_media;
    if (!findings.shortcodeMedia && sc && typeof sc === "object") {
      findings.shortcodeMedia = sc;
    }
    if (Array.isArray(obj.video_versions) && obj.video_versions.length > 0) {
      findings.hasVideoVersions = true;
    }
    if (typeof obj.video_url === "string" && obj.video_url.trim().length > 0) {
      findings.hasVideoUrl = true;
    }
    if (typeof obj.video_dash_manifest === "string" && obj.video_dash_manifest.trim().length > 0) {
      findings.hasDashManifest = true;
    }

    const keys = Object.keys(obj);
    for (let i = keys.length - 1; i >= 0; i--) {
      const child = obj[keys[i]];
      if (child && typeof child === "object") {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
}

function collectSortedVideoVersions(node: AnyRecord): DownloaderMediaItem[] {
  const list = node?.video_versions;
  if (!Array.isArray(list) || list.length === 0) return [];
  const valid = list
    .map((v: AnyRecord) => {
      const url = safeUrl(v?.url);
      if (!url) return null;
      return {
        type: "video" as const,
        url,
        width: toNumber(v?.width) ?? toNumber(node?.original_width),
        height: toNumber(v?.height) ?? toNumber(node?.original_height),
        headers: IG_CDN_HEADERS,
      };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null);

  valid.sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0));
  const seen = new Set<string>();
  return valid.filter((v) => {
    if (seen.has(v.url)) return false;
    seen.add(v.url);
    return true;
  });
}

function bestImageCandidate(node: AnyRecord): DownloaderMediaItem | null {
  const list = node?.image_versions2?.candidates;
  if (!Array.isArray(list) || list.length === 0) return null;
  const valid = list
    .map((c: AnyRecord) => {
      const url = safeUrl(c?.url);
      if (!url) return null;
      return {
        type: "photo" as const,
        url,
        width: toNumber(c?.width) ?? toNumber(node?.original_width),
        height: toNumber(c?.height) ?? toNumber(node?.original_height),
        headers: IG_CDN_HEADERS,
      };
    })
    .filter((c): c is NonNullable<typeof c> => c !== null);
  if (valid.length === 0) return null;
  valid.sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0));
  return valid[0];
}

function buildMediaFromV1Node(
  node: AnyRecord,
  shortcode: string,
  mediaTypeHint: InstagramMediaTypeHint
): ResolvedDownloaderMedia | null {
  const items: DownloaderMediaItem[] = [];
  let fallbacks: DownloaderMediaItem[] = [];
  let coverUrl: string | undefined;

  if (Array.isArray(node.carousel_media) && node.carousel_media.length > 0) {
    for (const slide of node.carousel_media) {
      if (!slide || typeof slide !== "object") continue;
      const img = bestImageCandidate(slide);
      if (!coverUrl && img) coverUrl = img.url;
      const isSlideVideo =
        slide.media_type === 2 ||
        slide.is_video === true ||
        Array.isArray(slide.video_versions);
      if (isSlideVideo) {
        const videos = collectSortedVideoVersions(slide);
        if (videos[0]) items.push(videos[0]);
      } else if (img) {
        items.push(img);
      }
    }
  } else {
    const img = bestImageCandidate(node);
    coverUrl = img?.url;
    const isVideo =
      node.media_type === 2 ||
      node.is_video === true ||
      node.product_type === "clips" ||
      mediaTypeHint === "reel" ||
      (Array.isArray(node.video_versions) && node.video_versions.length > 0);
    if (isVideo) {
      const videos = collectSortedVideoVersions(node);
      if (videos[0]) {
        items.push(videos[0]);
        fallbacks = videos.slice(1);
      }
    } else if (img) {
      items.push(img);
    }
  }

  if (items.length === 0) return null;
  return {
    platform: "instagram",
    mediaId: shortcode,
    cacheKey: downloaderCacheKey("instagram", shortcode),
    authorHandle: typeof node.user?.username === "string" ? node.user.username : undefined,
    authorName: typeof node.user?.full_name === "string" ? node.user.full_name : undefined,
    caption: typeof node.caption?.text === "string" ? node.caption.text : undefined,
    coverUrl,
    durationSec: toNumber(node.video_duration),
    items,
    fallbacks,
    provider: FALLBACK_PROVIDER,
    rank: FALLBACK_RANK,
  };
}

function buildMediaFromGraphNode(
  node: AnyRecord,
  shortcode: string,
  mediaTypeHint: InstagramMediaTypeHint
): ResolvedDownloaderMedia | null {
  const items: DownloaderMediaItem[] = [];
  const edges = node?.edge_sidecar_to_children?.edges;
  if (Array.isArray(edges) && edges.length > 0) {
    for (const edge of edges) {
      const child = edge?.node;
      if (!child || typeof child !== "object") continue;
      const width = toNumber(child.dimensions?.width);
      const height = toNumber(child.dimensions?.height);
      if (child.is_video) {
        const url = safeUrl(child.video_url);
        if (url) items.push({ type: "video", url, width, height, headers: IG_CDN_HEADERS });
      } else {
        const url = safeUrl(child.display_url);
        if (url) items.push({ type: "photo", url, width, height, headers: IG_CDN_HEADERS });
      }
    }
  } else {
    const width = toNumber(node.dimensions?.width);
    const height = toNumber(node.dimensions?.height);
    const isVideo =
      node.is_video === true || node.product_type === "clips" || mediaTypeHint === "reel";
    if (isVideo) {
      const url = safeUrl(node.video_url);
      if (url) items.push({ type: "video", url, width, height, headers: IG_CDN_HEADERS });
    } else {
      const url = safeUrl(node.display_url);
      if (url) items.push({ type: "photo", url, width, height, headers: IG_CDN_HEADERS });
    }
  }

  if (items.length === 0) return null;
  return {
    platform: "instagram",
    mediaId: shortcode,
    cacheKey: downloaderCacheKey("instagram", shortcode),
    authorHandle: typeof node.owner?.username === "string" ? node.owner.username : undefined,
    authorName: typeof node.owner?.full_name === "string" ? node.owner.full_name : undefined,
    caption:
      typeof node.edge_media_to_caption?.edges?.[0]?.node?.text === "string"
        ? node.edge_media_to_caption.edges[0].node.text
        : undefined,
    coverUrl: safeUrl(node.display_url),
    durationSec: toNumber(node.video_duration),
    items,
    fallbacks: [],
    provider: FALLBACK_PROVIDER,
    rank: FALLBACK_RANK,
  };
}

function buildMediaFromFindings(
  findings: WalkFindings,
  shortcode: string,
  mediaTypeHint: InstagramMediaTypeHint
): ResolvedDownloaderMedia | null {
  if (findings.ifNotGated) {
    const m = buildMediaFromV1Node(findings.ifNotGated, shortcode, mediaTypeHint);
    if (m) return m;
  }
  if (findings.webInfoItem) {
    const m = buildMediaFromV1Node(findings.webInfoItem, shortcode, mediaTypeHint);
    if (m) return m;
  }
  if (findings.shortcodeMedia) {
    const m = buildMediaFromGraphNode(findings.shortcodeMedia, shortcode, mediaTypeHint);
    if (m) return m;
  }
  return null;
}

export function extractInstagramMediaFromJson(
  json: unknown,
  shortcode: string,
  mediaTypeHint: InstagramMediaTypeHint = "unknown"
): { media: ResolvedDownloaderMedia | null; findings: WalkFindings } {
  const findings = createEmptyFindings();
  walkJsonForNodes(json, findings);
  return {
    media: buildMediaFromFindings(findings, shortcode, mediaTypeHint),
    findings,
  };
}

export function extractInstagramMediaFromHtml(
  html: string,
  shortcode: string,
  mediaTypeHint: InstagramMediaTypeHint = "unknown",
  tokens?: SessionTokens
): {
  media: ResolvedDownloaderMedia | null;
  inspection: InstagramFallbackPageInspection;
} {
  const findings = createEmptyFindings();
  let sjsScriptCount = 0;

  SJS_SCRIPT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SJS_SCRIPT_RE.exec(html)) !== null) {
    sjsScriptCount++;
    const rawJson = match[1];
    if (!rawJson || rawJson.length > 1_500_000) continue;
    // سریع رد شدن از اسکریپت‌های data-sjs بی‌ربط برای صرفه‌جویی در CPU
    if (
      !rawJson.includes("xig_polaris_media") &&
      !rawJson.includes("xdt_api__v1__media__shortcode__web_info") &&
      !rawJson.includes("shortcode_media") &&
      !rawJson.includes("video_versions") &&
      !rawJson.includes("video_url")
    ) {
      continue;
    }
    try {
      const parsed = JSON.parse(rawJson);
      walkJsonForNodes(parsed, findings);
    } catch {
      // ادامه با اسکریپت بعدی
    }
  }

  let media = buildMediaFromFindings(findings, shortcode, mediaTypeHint);

  if (!media) {
    const gqlData = extractInstagramGqlData(html);
    if (gqlData) {
      walkJsonForNodes(gqlData, findings);
      media = buildMediaFromFindings(findings, shortcode, mediaTypeHint);
    }
  }

  const ogVideoRaw = readMetaContent(html, ["og:video:secure_url", "og:video", "og:video:url"]);
  const twitterStreamRaw = readMetaContent(html, ["twitter:player:stream"]);
  const ogVideo = safeUrl(ogVideoRaw);
  const twitterStream = safeUrl(twitterStreamRaw);

  if (!media && (ogVideo || twitterStream)) {
    const primaryUrl = (ogVideo ?? twitterStream)!;
    const width = toNumber(readMetaContent(html, ["og:video:width", "twitter:player:width"]));
    const height = toNumber(readMetaContent(html, ["og:video:height", "twitter:player:height"]));
    const fallbacks: DownloaderMediaItem[] =
      ogVideo && twitterStream && ogVideo !== twitterStream
        ? [{ type: "video", url: twitterStream, width, height, headers: IG_CDN_HEADERS }]
        : [];
    media = {
      platform: "instagram",
      mediaId: shortcode,
      cacheKey: downloaderCacheKey("instagram", shortcode),
      caption: readMetaContent(html, ["og:description", "twitter:description"]),
      coverUrl: safeUrl(readMetaContent(html, ["og:image", "twitter:image"])),
      items: [{ type: "video", url: primaryUrl, width, height, headers: IG_CDN_HEADERS }],
      fallbacks,
      provider: FALLBACK_PROVIDER,
      rank: FALLBACK_RANK,
    };
  }

  const inspection: InstagramFallbackPageInspection = {
    sjsScriptCount,
    hasPolarisMedia: findings.polarisMedia !== null,
    hasIfNotGated: findings.ifNotGated !== null,
    hasWebInfoItem: findings.webInfoItem !== null,
    hasShortcodeMedia: findings.shortcodeMedia !== null,
    hasVideoVersions: findings.hasVideoVersions,
    hasVideoUrl: findings.hasVideoUrl,
    hasDashManifest: findings.hasDashManifest || html.includes("video_dash_manifest"),
    hasOgVideo: Boolean(ogVideoRaw),
    hasTwitterPlayerStream: Boolean(twitterStreamRaw),
    hasMp4ReferenceInHtml: /\.mp4(?=[?"'&\\\s/]|$)/i.test(html),
    hasLsd: Boolean(tokens?.lsd),
    hasCsrf: Boolean(tokens?.csrfToken),
  };

  return { media, inspection };
}

type ManualFetchResult = {
  res: Response | null;
  httpStatus: number | null;
  contentType: string | null;
  redirectHops: number;
  redirectedToLogin: boolean;
  failureReason: InstagramFallbackFailureReason | null;
  timedOut: boolean;
  aborted: boolean;
  abortSource: InstagramAbortSource | null;
  errorName: string | null;
  errorCode: string | null;
};

async function fetchInstagramWithManualRedirects(
  initialUrl: string,
  init: RequestInit,
  opts: {
    timeoutMs: number;
    callerSignal: AbortSignal | undefined;
    deadlineExceeded: boolean;
    tokens: SessionTokens;
    followLoginPage: boolean;
  }
): Promise<ManualFetchResult> {
  const { timeoutMs, callerSignal, deadlineExceeded, tokens, followLoginPage } = opts;
  const ownTimeout = AbortSignal.timeout(Math.max(100, timeoutMs));
  const fetchSignal =
    callerSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([callerSignal, ownTimeout])
      : (callerSignal ?? ownTimeout);

  let currentUrl = initialUrl;
  let redirectHops = 0;
  let redirectedToLogin = false;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    if (!isAllowedInstagramUrl(currentUrl)) {
      return {
        res: null,
        httpStatus: null,
        contentType: null,
        redirectHops,
        redirectedToLogin,
        failureReason: hop === 0 ? "unsafe_url" : "unsafe_redirect_url",
        timedOut: false,
        aborted: false,
        abortSource: null,
        errorName: null,
        errorCode: null,
      };
    }

    let res: Response;
    try {
      const headers = new Headers(init.headers);
      const cookieHeader = serializeCookies(tokens);
      if (cookieHeader && !headers.has("cookie")) {
        headers.set("Cookie", cookieHeader);
      }
      res = await downloaderFetch(currentUrl, {
        ...init,
        method: hop === 0 ? (init.method ?? "GET") : "GET",
        body: hop === 0 ? init.body : undefined,
        headers,
        redirect: "manual",
        signal: fetchSignal,
      });
    } catch (err) {
      const classified = classifyInstagramFetchError(
        err,
        ownTimeout,
        callerSignal,
        deadlineExceeded
      );
      return {
        res: null,
        httpStatus: null,
        contentType: null,
        redirectHops,
        redirectedToLogin,
        failureReason: classified.failureReason,
        timedOut: classified.timedOut,
        aborted: classified.aborted,
        abortSource: classified.abortSource,
        errorName: classified.errorName,
        errorCode: classified.errorCode,
      };
    }

    harvestCookiesFromHeaders(res.headers, tokens);
    const status = safeHttpStatus(res.status);
    const contentType = safeContentType(res);

    if (status !== null && status >= 300 && status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) {
        return {
          res: null,
          httpStatus: status,
          contentType,
          redirectHops,
          redirectedToLogin,
          failureReason: "http_error",
          timedOut: false,
          aborted: false,
          abortSource: null,
          errorName: null,
          errorCode: null,
        };
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        return {
          res: null,
          httpStatus: status,
          contentType,
          redirectHops,
          redirectedToLogin,
          failureReason: "unsafe_redirect_url",
          timedOut: false,
          aborted: false,
          abortSource: null,
          errorName: null,
          errorCode: null,
        };
      }
      if (!isAllowedInstagramUrl(nextUrl)) {
        return {
          res: null,
          httpStatus: status,
          contentType,
          redirectHops,
          redirectedToLogin,
          failureReason: "unsafe_redirect_url",
          timedOut: false,
          aborted: false,
          abortSource: null,
          errorName: null,
          errorCode: null,
        };
      }
      redirectHops++;
      if (isLoginPath(nextUrl)) {
        redirectedToLogin = true;
        if (!followLoginPage) {
          return {
            res: null,
            httpStatus: status,
            contentType,
            redirectHops,
            redirectedToLogin: true,
            failureReason: "login_redirect",
            timedOut: false,
            aborted: false,
            abortSource: null,
            errorName: null,
            errorCode: null,
          };
        }
      }
      if (hop === MAX_REDIRECT_HOPS) {
        return {
          res: null,
          httpStatus: status,
          contentType,
          redirectHops,
          redirectedToLogin,
          failureReason: "too_many_redirects",
          timedOut: false,
          aborted: false,
          abortSource: null,
          errorName: null,
          errorCode: null,
        };
      }
      currentUrl = nextUrl;
      continue;
    }

    if (res.url && isLoginPath(res.url)) {
      redirectedToLogin = true;
    }

    return {
      res,
      httpStatus: status,
      contentType,
      redirectHops,
      redirectedToLogin,
      failureReason: null,
      timedOut: false,
      aborted: false,
      abortSource: null,
      errorName: null,
      errorCode: null,
    };
  }

  return {
    res: null,
    httpStatus: null,
    contentType: null,
    redirectHops,
    redirectedToLogin,
    failureReason: "too_many_redirects",
    timedOut: false,
    aborted: false,
    abortSource: null,
    errorName: null,
    errorCode: null,
  };
}

function makeAttemptDiag(
  attempt: InstagramFallbackAttemptName,
  tokens: SessionTokens,
  partial: Partial<InstagramFallbackAttemptDiagnostic>
): InstagramFallbackAttemptDiagnostic {
  return {
    attempt,
    ok: false,
    durationMs: 0,
    httpStatus: null,
    contentType: null,
    responseBytes: null,
    redirectHops: 0,
    redirectedToLogin: false,
    loginWallHint: false,
    isRestricted: false,
    hasLsd: Boolean(tokens.lsd),
    hasCsrf: Boolean(tokens.csrfToken),
    timedOut: false,
    aborted: false,
    abortSource: null,
    failureReason: null,
    errorName: null,
    errorCode: null,
    ...partial,
  };
}

function remainingAttemptBudget(budgetEndAt: number): number {
  return Math.min(ATTEMPT_TIMEOUT_MS, budgetEndAt - Date.now());
}

function makeSkippedDiag(
  enabled: boolean,
  failureReason: InstagramFallbackFailureReason,
  durationMs = 0
): InstagramFallbackDiagnostic {
  return {
    provider: FALLBACK_PROVIDER,
    enabled,
    attempted: false,
    ok: false,
    winningAttempt: null,
    durationMs,
    attemptCount: 0,
    isRestricted: false,
    failureReason,
    itemCount: null,
    hasVideo: null,
    attempts: [],
  };
}

export async function fetchInstagramWebFallback(
  canonicalUrl: string,
  shortcode: string,
  mediaTypeHint: InstagramMediaTypeHint = "unknown",
  signal?: AbortSignal,
  session?: InstagramDiagnosticsSession | null
): Promise<ResolvedDownloaderMedia | null> {
  if (!isInstagramWebFallbackEnabled()) {
    session?.recordFallback(makeSkippedDiag(false, "disabled_by_env"));
    return null;
  }

  if (!isAllowedInstagramUrl(canonicalUrl) || !/^[A-Za-z0-9_-]{4,60}$/.test(shortcode)) {
    session?.recordFallback(makeSkippedDiag(true, "unsafe_url"));
    return null;
  }

  if (signal?.aborted) {
    const isDeadline = Boolean(session?.deadlineExceeded);
    session?.recordFallback(
      makeSkippedDiag(true, isDeadline ? "request_deadline_timeout" : "aborted")
    );
    return null;
  }

  session?.setStage("fallback_resolve");
  const startedAt = Date.now();
  const budgetEndAt = startedAt + FALLBACK_TOTAL_BUDGET_MS;
  const tokens: SessionTokens = { cookies: new Map() };
  const attempts: InstagramFallbackAttemptDiagnostic[] = [];
  let isRestricted = false;
  let budgetExceeded = false;

  const finishSuccess = (
    winningAttempt: InstagramFallbackAttemptName,
    media: ResolvedDownloaderMedia
  ): ResolvedDownloaderMedia => {
    session?.recordFallback({
      provider: FALLBACK_PROVIDER,
      enabled: true,
      attempted: true,
      ok: true,
      winningAttempt,
      durationMs: Date.now() - startedAt,
      attemptCount: attempts.length,
      isRestricted,
      failureReason: null,
      itemCount: media.items.length,
      hasVideo: media.items.some((i) => i.type === "video"),
      attempts,
    });
    return media;
  };

  const canContinue = (): boolean => {
    if (signal?.aborted) return false;
    if (Date.now() >= budgetEndAt - 100) {
      budgetExceeded = true;
      return false;
    }
    return true;
  };

  const runHtmlAttempt = async (
    attemptName: "page_crawler" | "page_browser" | "reel_embed",
    url: string,
    headers: Record<string, string>,
    followLoginPage: boolean
  ): Promise<ResolvedDownloaderMedia | null> => {
    const t0 = Date.now();
    const fetched = await fetchInstagramWithManualRedirects(
      url,
      { method: "GET", headers },
      {
        timeoutMs: remainingAttemptBudget(budgetEndAt),
        callerSignal: signal,
        deadlineExceeded: Boolean(session?.deadlineExceeded),
        tokens,
        followLoginPage,
      }
    );

    if (!fetched.res) {
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          redirectHops: fetched.redirectHops,
          redirectedToLogin: fetched.redirectedToLogin,
          timedOut: fetched.timedOut,
          aborted: fetched.aborted,
          abortSource: fetched.abortSource,
          failureReason: fetched.failureReason ?? "network_error",
          errorName: fetched.errorName,
          errorCode: fetched.errorCode,
        })
      );
      return null;
    }

    if (!fetched.res.ok) {
      await fetched.res.body?.cancel().catch(() => {});
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          redirectHops: fetched.redirectHops,
          redirectedToLogin: fetched.redirectedToLogin,
          failureReason: "http_error",
        })
      );
      return null;
    }

    let html = "";
    let bytes = 0;
    try {
      const read = await readTextLimited(fetched.res, MAX_BODY_BYTES);
      html = read.text;
      bytes = read.bytes;
    } catch (err) {
      const classified = classifyInstagramFetchError(
        err,
        undefined,
        signal,
        Boolean(session?.deadlineExceeded)
      );
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          redirectHops: fetched.redirectHops,
          redirectedToLogin: fetched.redirectedToLogin,
          timedOut: classified.timedOut,
          aborted: classified.aborted,
          abortSource: classified.abortSource,
          failureReason: classified.failureReason,
          errorName: classified.errorName,
          errorCode: classified.errorCode,
        })
      );
      return null;
    }

    if (!html.trim()) {
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          responseBytes: bytes,
          redirectHops: fetched.redirectHops,
          redirectedToLogin: fetched.redirectedToLogin,
          failureReason: "empty_response",
        })
      );
      return null;
    }

    // حتی اگر به صفحهٔ لاگین هدایت شده باشد، توکن‌های عمومی LSD و csrftoken را برای GraphQL برمی‌داریم
    harvestTokensFromHtml(html, tokens);

    if (fetched.redirectedToLogin) {
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          responseBytes: bytes,
          redirectHops: fetched.redirectHops,
          redirectedToLogin: true,
          loginWallHint: true,
          failureReason: "login_redirect",
        })
      );
      return null;
    }

    const { media, inspection } = extractInstagramMediaFromHtml(
      html,
      shortcode,
      mediaTypeHint,
      tokens
    );
    const loginWallHint = detectInstagramLoginWallHint(html);

    attempts.push(
      makeAttemptDiag(attemptName, tokens, {
        ok: Boolean(media),
        durationMs: Date.now() - t0,
        httpStatus: fetched.httpStatus,
        contentType: fetched.contentType,
        responseBytes: bytes,
        redirectHops: fetched.redirectHops,
        redirectedToLogin: false,
        loginWallHint,
        failureReason: media ? null : "no_valid_media_items",
        inspection,
      })
    );
    return media;
  };

  const runGraphqlAttempt = async (
    attemptName: "polaris_graphql" | "graphql_with_tokens",
    endpoint: string,
    friendlyName: string,
    docId: string,
    variables: AnyRecord
  ): Promise<ResolvedDownloaderMedia | null> => {
    const t0 = Date.now();
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      "Content-Type": "application/x-www-form-urlencoded",
      "X-IG-App-ID": IG_WEB_APP_ID,
      "X-ASBD-ID": IG_ASBD_ID,
      "X-IG-WWW-Claim": "0",
      "X-FB-Friendly-Name": friendlyName,
      "X-Requested-With": "XMLHttpRequest",
      Origin: "https://www.instagram.com",
      Referer: canonicalUrl,
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Dest": "empty",
    };
    if (tokens.lsd) headers["X-FB-LSD"] = tokens.lsd;
    if (tokens.csrfToken) headers["X-CSRFToken"] = tokens.csrfToken;

    const body = new URLSearchParams({
      fb_api_caller_class: "RelayModern",
      fb_api_req_friendly_name: friendlyName,
      server_timestamps: "true",
      variables: JSON.stringify(variables),
      doc_id: docId,
    });
    if (tokens.lsd) body.set("lsd", tokens.lsd);
    if (attemptName === "graphql_with_tokens") {
      body.set("av", "0");
      body.set("__d", "www");
      body.set("__user", "0");
      body.set("__a", "1");
    }

    const fetched = await fetchInstagramWithManualRedirects(
      endpoint,
      { method: "POST", headers, body: body.toString() },
      {
        timeoutMs: remainingAttemptBudget(budgetEndAt),
        callerSignal: signal,
        deadlineExceeded: Boolean(session?.deadlineExceeded),
        tokens,
        followLoginPage: false,
      }
    );

    if (!fetched.res) {
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          redirectHops: fetched.redirectHops,
          redirectedToLogin: fetched.redirectedToLogin,
          timedOut: fetched.timedOut,
          aborted: fetched.aborted,
          abortSource: fetched.abortSource,
          failureReason: fetched.failureReason ?? "network_error",
          errorName: fetched.errorName,
          errorCode: fetched.errorCode,
        })
      );
      return null;
    }

    if (!fetched.res.ok) {
      await fetched.res.body?.cancel().catch(() => {});
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          redirectHops: fetched.redirectHops,
          redirectedToLogin: fetched.redirectedToLogin,
          failureReason: "http_error",
        })
      );
      return null;
    }

    let rawText = "";
    let bytes = 0;
    try {
      const read = await readTextLimited(fetched.res, MAX_BODY_BYTES);
      rawText = read.text.replace(/^\uFEFF/, "").trim();
      bytes = read.bytes;
    } catch (err) {
      const classified = classifyInstagramFetchError(
        err,
        undefined,
        signal,
        Boolean(session?.deadlineExceeded)
      );
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          timedOut: classified.timedOut,
          aborted: classified.aborted,
          abortSource: classified.abortSource,
          failureReason: classified.failureReason,
          errorName: classified.errorName,
          errorCode: classified.errorCode,
        })
      );
      return null;
    }

    if (!rawText) {
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          responseBytes: bytes,
          failureReason: "empty_response",
        })
      );
      return null;
    }

    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          responseBytes: bytes,
          loginWallHint: detectInstagramLoginWallHint(rawText),
          failureReason: "json_parse_error",
        })
      );
      return null;
    }

    if (!json || typeof json !== "object") {
      attempts.push(
        makeAttemptDiag(attemptName, tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          responseBytes: bytes,
          failureReason: json === null ? "empty_response" : "json_parse_error",
        })
      );
      return null;
    }

    const obj = json as AnyRecord;
    const { media, findings } = extractInstagramMediaFromJson(obj, shortcode, mediaTypeHint);
    const failureReason: InstagramFallbackFailureReason | null = media
      ? null
      : obj.require_login === true
        ? "login_required"
        : isRestricted
          ? "restricted_content"
          : "no_valid_media_items";

    attempts.push(
      makeAttemptDiag(attemptName, tokens, {
        ok: Boolean(media),
        durationMs: Date.now() - t0,
        httpStatus: fetched.httpStatus,
        contentType: fetched.contentType,
        responseBytes: bytes,
        isRestricted,
        failureReason,
        inspection: {
          sjsScriptCount: 0,
          hasPolarisMedia: findings.polarisMedia !== null,
          hasIfNotGated: findings.ifNotGated !== null,
          hasWebInfoItem: findings.webInfoItem !== null,
          hasShortcodeMedia: findings.shortcodeMedia !== null,
          hasVideoVersions: findings.hasVideoVersions,
          hasVideoUrl: findings.hasVideoUrl,
          hasDashManifest: findings.hasDashManifest,
          hasOgVideo: false,
          hasTwitterPlayerStream: false,
          hasMp4ReferenceInHtml: false,
          hasLsd: Boolean(tokens.lsd),
          hasCsrf: Boolean(tokens.csrfToken),
        },
      })
    );
    return media;
  };

  // ۱) GET صفحهٔ اصلی با UA TelegramBot (در لاگ واقعی HEAD این مسیر 200 text/html داده بود)
  if (canContinue()) {
    const media = await runHtmlAttempt(
      "page_crawler",
      `https://www.instagram.com/p/${shortcode}/`,
      {
        "User-Agent": TELEGRAM_BOT_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      false
    );
    if (media) return finishSuccess("page_crawler", media);
  }

  // ۲) GET صفحهٔ اصلی با هدرهای ناوبری Chrome (مسیر بدون impersonation در yt-dlp ۲۰۲۶)
  if (canContinue()) {
    const media = await runHtmlAttempt(
      "page_browser",
      `https://www.instagram.com/p/${shortcode}/`,
      {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Sec-Fetch-User": "?1",
        "Upgrade-Insecure-Requests": "1",
      },
      !tokens.lsd || !tokens.csrfToken
    );
    if (media) return finishSuccess("page_browser", media);
  }

  // ۳) بررسی ruling برای دریافت csrftoken و تشخیص محتوای محدودشده (سنی/منطقه‌ای)
  const mediaId = shortcodeToMediaId(shortcode);
  if (mediaId && canContinue()) {
    const t0 = Date.now();
    const fetched = await fetchInstagramWithManualRedirects(
      `https://www.instagram.com/api/v1/web/get_ruling_for_content/?content_type=MEDIA&target_id=${mediaId}`,
      {
        method: "GET",
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "*/*",
          "X-IG-App-ID": IG_WEB_APP_ID,
          "X-ASBD-ID": IG_ASBD_ID,
          "X-IG-WWW-Claim": "0",
          Origin: "https://www.instagram.com",
          Referer: canonicalUrl,
        },
      },
      {
        timeoutMs: remainingAttemptBudget(budgetEndAt),
        callerSignal: signal,
        deadlineExceeded: Boolean(session?.deadlineExceeded),
        tokens,
        followLoginPage: false,
      }
    );

    if (!fetched.res) {
      attempts.push(
        makeAttemptDiag("ruling_check", tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          redirectHops: fetched.redirectHops,
          redirectedToLogin: fetched.redirectedToLogin,
          timedOut: fetched.timedOut,
          aborted: fetched.aborted,
          abortSource: fetched.abortSource,
          failureReason: fetched.failureReason ?? "network_error",
          errorName: fetched.errorName,
          errorCode: fetched.errorCode,
        })
      );
    } else if (!fetched.res.ok) {
      await fetched.res.body?.cancel().catch(() => {});
      attempts.push(
        makeAttemptDiag("ruling_check", tokens, {
          durationMs: Date.now() - t0,
          httpStatus: fetched.httpStatus,
          contentType: fetched.contentType,
          failureReason: "http_error",
        })
      );
    } else {
      let bytes = 0;
      try {
        const read = await readTextLimited(fetched.res, 64 * 1024);
        bytes = read.bytes;
        const parsed = JSON.parse(read.text.replace(/^\uFEFF/, "").trim()) as AnyRecord | null;
        const title = typeof parsed?.title === "string" ? parsed.title : "";
        const desc = typeof parsed?.description === "string" ? parsed.description : "";
        if (/restricted/i.test(title) || /restricted/i.test(desc)) {
          isRestricted = true;
        }
        attempts.push(
          makeAttemptDiag("ruling_check", tokens, {
            ok: parsed?.status === "ok" && !isRestricted,
            durationMs: Date.now() - t0,
            httpStatus: fetched.httpStatus,
            contentType: fetched.contentType,
            responseBytes: bytes,
            isRestricted,
            failureReason: isRestricted ? "restricted_content" : null,
          })
        );
      } catch {
        attempts.push(
          makeAttemptDiag("ruling_check", tokens, {
            durationMs: Date.now() - t0,
            httpStatus: fetched.httpStatus,
            contentType: fetched.contentType,
            responseBytes: bytes,
            failureReason: "json_parse_error",
          })
        );
      }
    }
  }

  // ۴) POST /api/graphql (کوئری جدید PolarisLoggedOut در yt-dlp ۲۰۲۶)
  if (mediaId && canContinue()) {
    const polarisDocId = process.env.IG_POLARIS_DOC_ID?.trim() || IG_DEFAULT_POLARIS_DOC_ID;
    const media = await runGraphqlAttempt(
      "polaris_graphql",
      "https://www.instagram.com/api/graphql",
      "PolarisLoggedOutDesktopWWWPostRootContentQuery",
      polarisDocId,
      { media_id: mediaId }
    );
    if (media) return finishSuccess("polaris_graphql", media);
  }

  // ۵) POST /graphql/query با توکن‌های تازه (فقط اگر lsd یا csrftoken واقعی گرفته شده باشد)
  if (canContinue()) {
    if (tokens.lsd || tokens.csrfToken) {
      const fallbackDocId = process.env.IG_FALLBACK_DOC_ID?.trim() || IG_DEFAULT_FALLBACK_DOC_ID;
      const media = await runGraphqlAttempt(
        "graphql_with_tokens",
        "https://www.instagram.com/graphql/query",
        "PolarisPostRootQuery",
        fallbackDocId,
        {
          shortcode,
          fetch_tagged_user_count: null,
          hoisted_comment_id: null,
          hoisted_reply_id: null,
        }
      );
      if (media) return finishSuccess("graphql_with_tokens", media);
    } else {
      attempts.push(
        makeAttemptDiag("graphql_with_tokens", tokens, {
          failureReason: "skipped_no_tokens",
        })
      );
    }
  }

  // ۶) GET /reel/{shortcode}/embed/captioned/ (فقط برای ریلز؛ مسیر فعلی فقط /p/ را می‌زند)
  if (mediaTypeHint === "reel" && canContinue()) {
    const media = await runHtmlAttempt(
      "reel_embed",
      `https://www.instagram.com/reel/${shortcode}/embed/captioned/`,
      {
        "User-Agent": FACEBOOK_PREVIEW_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      false
    );
    if (media) return finishSuccess("reel_embed", media);
  }

  const finalReason: InstagramFallbackFailureReason = signal?.aborted
    ? session?.deadlineExceeded
      ? "request_deadline_timeout"
      : "aborted"
    : budgetExceeded
      ? "budget_exceeded"
      : isRestricted
        ? "restricted_content"
        : (attempts.findLast((a) => a.failureReason !== null)?.failureReason ??
          "no_valid_media_items");

  session?.recordFallback({
    provider: FALLBACK_PROVIDER,
    enabled: true,
    attempted: true,
    ok: false,
    winningAttempt: null,
    durationMs: Date.now() - startedAt,
    attemptCount: attempts.length,
    isRestricted,
    failureReason: finalReason,
    itemCount: null,
    hasVideo: null,
    attempts,
  });

  return null;
}
