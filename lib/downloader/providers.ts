import { isSafeHttpUrl } from "@/lib/music/types";
import {
  downloaderCacheKey,
  parseDownloaderLink,
  type ParsedDownloaderLink,
  type ResolvedDownloaderMedia,
  type DownloaderMediaItem,
  type DownloaderPlatform,
} from "./types";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
/**
 * UA پیش‌نمایش لینک فیسبوک.
 * اینستاگرام به IPهای دیتاسنتر (Vercel) با UA مرورگر، «دیوار لاگین» می‌دهد؛
 * ولی این UA نسخهٔ سرور-رندرشدهٔ embed با contextJSON واقعی را می‌گیرد.
 */
const FACEBOOK_PREVIEW_UA =
  "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let _fetchOverride: FetchLike | null = null;

/** فقط برای تست‌های خودکار */
export function setDownloaderFetchForTests(fn: FetchLike | null) {
  _fetchOverride = fn;
}

function doFetch(input: string, init?: RequestInit) {
  const fn = _fetchOverride ?? ((u: string, i?: RequestInit) => fetch(u, i));
  return fn(input, init);
}

const safeUrl = (value: unknown): string | undefined =>
  typeof value === "string" && isSafeHttpUrl(value) ? value : undefined;

const toNumber = (value: unknown): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** رفع نسخهٔ کم‌کیفیت/با واترمارک از دامنه‌های شناخته‌شدهٔ تیک‌تاک */
function rankTikTokUrl(url: string): number {
  if (/playwm|watermark/i.test(url)) return 10;
  if (/bytevc|bytevc1/i.test(url)) return 20;
  return 100;
}

function makeMedia(
  platform: DownloaderPlatform,
  mediaId: string,
  items: DownloaderMediaItem[],
  extras: Partial<ResolvedDownloaderMedia> & { provider: string; rank: number }
): ResolvedDownloaderMedia | null {
  if (!items.length) return null;
  switch (platform) {
    case "tiktok": {
      const { provider, rank, fallbacks = [], ...rest } = extras;
      return {
        platform,
        mediaId,
        cacheKey: downloaderCacheKey(platform, mediaId),
        items,
        fallbacks,
        provider,
        rank,
        ...rest,
      };
    }
    case "instagram": {
      const { provider, rank, fallbacks = [], ...rest } = extras;
      return {
        platform,
        mediaId,
        cacheKey: downloaderCacheKey(platform, mediaId),
        items,
        fallbacks,
        provider,
        rank,
        ...rest,
      };
    }
    default:
      return null;
  }
}

// ═══════════════════════════════════════════════════════════════════
// تیک‌تاک — منبع ۱: oEmbed رسمی (رایگان، بدون کلید) برای متادیتا/کاور
// ═══════════════════════════════════════════════════════════════════

export async function fetchTikTokOembed(
  canonicalUrl: string,
  videoId: string,
  signal?: AbortSignal
): Promise<Partial<ResolvedDownloaderMedia> & { provider: string; rank: number } | null> {
  try {
    const res = await doFetch(
      `https://www.tiktok.com/oembed?url=${encodeURIComponent(canonicalUrl)}`,
      {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        signal: signal ?? AbortSignal.timeout(6000),
      }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      title?: string;
      author_name?: string;
      author_unique_id?: string;
      thumbnail_url?: string;
    };
    void videoId;
    return {
      authorHandle: json.author_unique_id,
      authorName: json.author_name,
      caption: json.title,
      coverUrl: safeUrl(json.thumbnail_url),
      provider: "tiktok-oembed",
      rank: 40,
    };
  } catch {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════
// تیک‌تاک — منبع ۲: TikWM API (بدون کلید، بدون واترمارک، پشتیبانی اسلایدشو)
// ═══════════════════════════════════════════════════════════════════

type TikWmPayload = {
  code?: number;
  msg?: string;
  data?: {
    id?: string;
    title?: string;
    duration?: number;
    cover?: string;
    play?: string;
    hdplay?: string;
    wmplay?: string;
    music?: string;
    images?: string[];
    author?: { unique_id?: string; nickname?: string };
  };
};

export async function fetchTikTokViaTikWm(
  canonicalUrl: string,
  videoId: string,
  signal?: AbortSignal
): Promise<ResolvedDownloaderMedia | null> {
  let json: TikWmPayload | null = null;
  try {
    const res = await doFetch("https://www.tikwm.com/api/", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Accept: "application/json",
        "User-Agent": BROWSER_UA,
      },
      body: new URLSearchParams({ url: canonicalUrl, hd: "1" }).toString(),
      signal: signal ?? AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    json = (await res.json()) as TikWmPayload;
  } catch {
    return null;
  }
  if (!json || json.code !== 0 || !json.data) return null;
  const d = json.data;

  const meta = {
    authorHandle: d.author?.unique_id,
    authorName: d.author?.nickname,
    caption: d.title,
    coverUrl: safeUrl(d.cover),
    durationSec: toNumber(d.duration),
    provider: "tikwm",
    rank: 95,
  } as const;

  // اسلایدشو (Photo Mode): چند عکس + یک موزیک
  if (Array.isArray(d.images) && d.images.length > 0) {
    const photos: DownloaderMediaItem[] = d.images
      .map(safeUrl)
      .filter((u): u is string => Boolean(u))
      .map((url) => ({ type: "photo" as const, url }));
    if (!photos.length) return null;
    return makeMedia("tiktok", videoId, photos, {
      ...meta,
      audioUrl: safeUrl(d.music),
    });
  }

  // ویدیو: play (بدون واترمارک، H.264) > hdplay > wmplay
  const candidates = [d.play, d.hdplay, d.wmplay]
    .map(safeUrl)
    .filter((u): u is string => Boolean(u))
    .sort((a, b) => rankTikTokUrl(b) - rankTikTokUrl(a));

  if (!candidates.length) return null;
  return makeMedia("tiktok", videoId, [{ type: "video", url: candidates[0] }], {
    ...meta,
    fallbacks: candidates.slice(1).map((url) => ({ type: "video" as const, url })),
  });
}

// ═══════════════════════════════════════════════════════════════════
// تیک‌تاک — منبع ۳: اسکرپ مستقیم صفحهٔ وب (بدون سرویس ثالث)
// ═══════════════════════════════════════════════════════════════════

type TikTokItemStruct = {
  id?: string;
  desc?: string;
  video?: {
    duration?: number;
    playAddr?: string;
    downloadAddr?: string;
    cover?: string;
    originCover?: string;
    dynamicCover?: string;
    width?: number;
    height?: number;
    bitrateInfo?: {
      CodecType?: string;
      PlayAddr?: { UrlList?: string[] };
    }[];
  };
  author?: { uniqueId?: string; nickname?: string };
  imagePost?: { images?: { imageURL?: { urlList?: string[] } }[] };
};

function extractJsonScript(html: string, id: string): string | null {
  const re = new RegExp(
    `<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)<\\/script>`,
    "i"
  );
  const match = html.match(re);
  return match?.[1]?.trim() || null;
}

export async function fetchTikTokDirectWeb(
  canonicalUrl: string,
  videoId: string,
  signal?: AbortSignal
): Promise<ResolvedDownloaderMedia | null> {
  let html = "";
  let cookieHeader = "";
  try {
    const res = await doFetch(canonicalUrl, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: signal ?? AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;

    // کوکی‌های همان درخواست (tt_chain_token/ttwid) برای دانلود مجاز از CDN لازم‌اند
    const rawCookies =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    cookieHeader = rawCookies
      .map((c) => c.split(";")[0]?.trim())
      .filter((c): c is string => Boolean(c))
      .join("; ");

    html = await res.text();
  } catch {
    return null;
  }

  const raw =
    extractJsonScript(html, "__UNIVERSAL_DATA_FOR_REHYDRATION__") ??
    extractJsonScript(html, "SIGI_STATE") ??
    extractJsonScript(html, "__NEXT_DATA__");
  if (!raw) return null;

  let root: Record<string, unknown>;
  try {
    root = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }

  type AnyRecord = Record<string, any>;
  const r = root as AnyRecord;
  const item: TikTokItemStruct | undefined =
    r?.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct ??
    r?.ItemModule?.[videoId] ??
    r?.props?.pageProps?.itemInfo?.itemStruct;

  if (!item) return null;

  const cdnHeaders: Record<string, string> = {
    Referer: "https://www.tiktok.com/",
    "User-Agent": BROWSER_UA,
    ...(cookieHeader ? { Cookie: cookieHeader } : {}),
  };

  const width = toNumber(item.video?.width);
  const height = toNumber(item.video?.height);

  const meta = {
    authorHandle: item.author?.uniqueId,
    authorName: item.author?.nickname,
    caption: item.desc,
    coverUrl: safeUrl(item.video?.originCover ?? item.video?.cover),
    durationSec: toNumber(item.video?.duration),
    provider: "tiktok-web",
    rank: 90,
  } as const;

  // اسلایدشو (صفحات عکسی تیک‌تاک)
  const imageUrls: string[] =
    item.imagePost?.images
      ?.map((img) => img?.imageURL?.urlList?.[0])
      .filter((u): u is string => Boolean(safeUrl(u))) ?? [];
  if (imageUrls.length > 0) {
    return makeMedia(
      "tiktok",
      videoId,
      imageUrls.map((url) => ({ type: "photo" as const, url, headers: cdnHeaders })),
      meta
    );
  }

  // استریم‌های H.264 (ByteVC1/HEVC روی بعضی دستگاه‌ها صفحه سیاه می‌دهد → حذف)
  const h264Streams =
    item.video?.bitrateInfo
      ?.filter((b) => !String(b?.CodecType ?? "").toLowerCase().includes("bytevc"))
      .map((b) => b?.PlayAddr?.UrlList?.[0])
      .filter((u): u is string => Boolean(safeUrl(u))) ?? [];

  const ordered = [
    ...h264Streams,
    item.video?.playAddr,
    item.video?.downloadAddr,
  ]
    .map(safeUrl)
    .filter((u): u is string => Boolean(u));

  if (!ordered.length) return null;

  const deduped = [...new Set(ordered)];
  return makeMedia(
    "tiktok",
    videoId,
    [{ type: "video", url: deduped[0], width, height, headers: cdnHeaders }],
    {
      ...meta,
      fallbacks: deduped.slice(1).map((url) => ({
        type: "video" as const,
        url,
        width,
        height,
        headers: cdnHeaders,
      })),
    }
  );
}

// ═══════════════════════════════════════════════════════════════════
// اینستاگرام — منبع ۱: صفحهٔ embed کپشن‌دار (بدون کلید)
// ═══════════════════════════════════════════════════════════════════

type IgMediaNode = {
  is_video?: boolean;
  video_url?: string;
  display_url?: string;
  video_duration?: number;
  dimensions?: { width?: number; height?: number };
  owner?: { username?: string; full_name?: string };
  edge_media_to_caption?: { edges?: { node?: { text?: string } }[] };
  edge_sidecar_to_children?: { edges?: { node?: IgMediaNode }[] };
};

function igCaption(media: IgMediaNode | undefined): string | undefined {
  return media?.edge_media_to_caption?.edges?.[0]?.node?.text;
}

function mapIgNode(node: IgMediaNode): DownloaderMediaItem | null {
  const width = toNumber(node.dimensions?.width);
  const height = toNumber(node.dimensions?.height);
  if (node.is_video) {
    const url = safeUrl(node.video_url);
    return url ? { type: "video", url, width, height } : null;
  }
  const url = safeUrl(node.display_url);
  return url ? { type: "photo", url, width, height } : null;
}

/**
 * استخراج gql_data از HTML اینستاگرام.
 * مقدار contextJSON در HTML یک رشتهٔ JSON است که خودش ممکن است یک یا دو بار
 * escape شده باشد (`"video_url"`، `\"video_url\"`، `\\\"video_url\\\"`).
 * چون regex نمی‌تواند عمق escape را بشمارد، رشته با یک اسکنر دستی خوانده
 * و سپس تا عمق لازم unescape می‌شود.
 */
export function extractInstagramGqlData(html: string): AnyJson | null {
  const marker = html.match(/"(contextJSON|gql_data)"\s*:\s*/);
  if (!marker || marker.index === undefined) return null;

  let current: unknown = readJsonValue(html, marker.index + marker[0].length);
  if (current === null) return null;

  for (let depth = 0; depth < 4; depth++) {
    if (current && typeof current === "object") {
      const obj = current as AnyJson;
      const candidate = (obj.gql_data ?? obj) as AnyJson;
      if (candidate?.shortcode_media || candidate?.xdt_shortcode_media) return candidate;
      return null;
    }
    if (typeof current !== "string") return null;

    // یک لایه unescape؛ اگر نشد، شاید از قبل JSON خالص بوده
    let next: unknown;
    try {
      next = JSON.parse(`"${current}"`);
    } catch {
      try {
        next = JSON.parse(current);
      } catch {
        return null;
      }
    }
    current = next;
  }
  return null;
}

/**
 * خواندن مقدار JSON از موقعیت داده‌شده.
 * رشته: تا `"` بستهٔ غیر-escape شده. آبجکت: تا بسته شدن آکولاد.
 * در حالت رشته، escapeها عیناً حفظ می‌شوند تا سطح escape در مرحلهٔ بعد شمرده شود.
 */
function readJsonValue(source: string, start: number): string | null {
  const first = source[start];

  if (first === '"') {
    let out = "";
    for (let i = start + 1; i < source.length; i++) {
      const ch = source[i];
      if (ch === "\\") {
        out += ch + (source[i + 1] ?? "");
        i++;
        continue;
      }
      if (ch === '"') return out;
      out += ch;
    }
    return null;
  }

  if (first === "{") {
    let depth = 0;
    let inString = false;
    for (let i = start; i < source.length; i++) {
      const ch = source[i];
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return source.slice(start, i + 1);
      }
    }
  }

  return null;
}

export async function fetchInstagramEmbed(
  shortcode: string,
  signal?: AbortSignal
): Promise<ResolvedDownloaderMedia | null> {
  const url = `https://www.instagram.com/p/${shortcode}/embed/captioned/`;
  // هر UA رفتار متفاوتی می‌گیرد؛ هر دو امتحان می‌شوند تا یکی contextJSON بدهد.
  const userAgents = [BROWSER_UA, FACEBOOK_PREVIEW_UA];

  for (const ua of userAgents) {
    let html = "";
    try {
      const res = await doFetch(url, {
        headers: {
          "User-Agent": ua,
          Accept: "text/html",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: signal ?? AbortSignal.timeout(7000),
      });
      if (!res.ok) continue;
      html = await res.text();
    } catch {
      continue;
    }

    const gqlData = extractInstagramGqlData(html);
    if (!gqlData) continue;

    const built = buildInstagramResult(shortcode, gqlData, "ig-embed", 75);
    if (built) return built;
  }

  return null;
}

type AnyJson = Record<string, any>;

function buildInstagramResult(
  shortcode: string,
  gqlData: AnyJson | null,
  provider: string,
  rank: number
): ResolvedDownloaderMedia | null {
  const media: IgMediaNode | undefined =
    gqlData?.shortcode_media ?? gqlData?.xdt_shortcode_media;
  if (!media) return null;

  const meta = {
    authorHandle: media.owner?.username,
    authorName: media.owner?.full_name,
    caption: igCaption(media),
    coverUrl: safeUrl(media.display_url),
    provider,
    rank,
  } as const;

  const sidecar = media.edge_sidecar_to_children?.edges;
  if (Array.isArray(sidecar) && sidecar.length > 0) {
    const items = sidecar
      .map((edge) => (edge?.node ? mapIgNode(edge.node) : null))
      .filter((item): item is DownloaderMediaItem => Boolean(item));
    if (!items.length) return null;
    return makeMedia("instagram", shortcode, items, meta);
  }

  const single = mapIgNode(media);
  if (!single) return null;
  return makeMedia("instagram", shortcode, [single], {
    ...meta,
    durationSec: toNumber(Math.round(Number(media.video_duration) || 0)),
  });
}

// ═══════════════════════════════════════════════════════════════════
// اینستاگرام — منبع ۲: GraphQL وب (بدون کلید، بهترین کیفیت)
// ═══════════════════════════════════════════════════════════════════

const IG_WEB_APP_ID = "936619743392459";
const IG_DEFAULT_DOC_ID = "8845758582119845";

export async function fetchInstagramGraphQL(
  shortcode: string,
  signal?: AbortSignal
): Promise<ResolvedDownloaderMedia | null> {
  const docId = process.env.IG_GRAPHQL_DOC_ID?.trim() || IG_DEFAULT_DOC_ID;
  const body = new URLSearchParams({
    av: "0",
    __d: "www",
    __user: "0",
    __a: "1",
    __req: "1",
    lsd: "AVqbxe3J_YA",
    fb_api_caller_class: "RelayModern",
    fb_api_req_friendly_name: "PolarisPostActionLoadPostQueryQuery",
    variables: JSON.stringify({
      shortcode,
      fetch_tagged_user_count: null,
      hoisted_comment_id: null,
      hoisted_reply_id: null,
    }),
    server_timestamps: "true",
    doc_id: docId,
  });

  let json: AnyJson | null = null;
  try {
    const res = await doFetch("https://www.instagram.com/graphql/query", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-IG-App-ID": IG_WEB_APP_ID,
        "X-FB-LSD": "AVqbxe3J_YA",
        "X-ASBD-ID": "129477",
        "Sec-Fetch-Site": "same-origin",
        Referer: `https://www.instagram.com/p/${shortcode}/`,
        "User-Agent": BROWSER_UA,
      },
      body: body.toString(),
      signal: signal ?? AbortSignal.timeout(7500),
    });
    if (!res.ok) return null;
    json = (await res.json().catch(() => null)) as AnyJson | null;
  } catch {
    return null;
  }

  return buildInstagramResult(shortcode, json?.data ?? null, "ig-graphql", 95);
}

// ═══════════════════════════════════════════════════════════════════
// اینستاگرام — منبع ۳: آینهٔ عمومی (بدون کلید) برای عبور از ریت‌لیمیت IP
// ═══════════════════════════════════════════════════════════════════

export async function fetchInstagramMirror(
  shortcode: string,
  signal?: AbortSignal
): Promise<ResolvedDownloaderMedia | null> {
  // آینه‌ی ddinstagram/InstaFix: ریدایرکت به فایل رسانهٔ اینستاگرام
  try {
    const probe = await doFetch(`https://www.instagram.com/p/${shortcode}/`, {
      method: "HEAD",
      redirect: "manual",
      headers: { "User-Agent": "TelegramBot (like TwitterBot)" },
      signal: signal ?? AbortSignal.timeout(5500),
    });
    await probe.body?.cancel().catch(() => {});
    const location = probe.headers.get("location");
    const videoUrl = safeUrl(location);
    if (videoUrl && /\.mp4/i.test(videoUrl)) {
      return makeMedia("instagram", shortcode, [{ type: "video", url: videoUrl }], {
        provider: "ig-mirror",
        rank: 60,
      });
    }
  } catch {
    // ادامه با آینهٔ JSON
  }

  try {
    const res = await doFetch(
      `https://api.ddinstagram.com/v1/post/${shortcode}`,
      {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: signal ?? AbortSignal.timeout(6000),
      }
    );
    if (res.ok) {
      const json = (await res.json()) as AnyJson;
      const items: DownloaderMediaItem[] = [];
      const push = (url: unknown, type: "video" | "photo") => {
        const ok = safeUrl(url);
        if (ok) items.push({ type, url: ok });
      };
      for (const v of json?.videos ?? []) push(v?.url ?? v, "video");
      for (const p of json?.images ?? []) push(p?.url ?? p, "photo");
      if (items.length) {
        return makeMedia("instagram", shortcode, items, {
          authorHandle: json?.username,
          caption: json?.description,
          coverUrl: safeUrl(json?.thumbnail),
          provider: "ig-mirror",
          rank: 70,
        });
      }
    }
  } catch {
    // بدون نتیجه
  }

  return null;
}

// ═══════════════════════════════════════════════════════════════════
// سطح بالا: آبشار موازی با پنجرهٔ انتظار (الگوی resolveMultiProviderAudio)
// ═══════════════════════════════════════════════════════════════════

const RACE_WINDOW_MS = 8000;
const EARLY_WIN_RANK = 95;

const MEDIA_FETCH_UA = BROWSER_UA;
export const DOWNLOADER_MEDIA_UA = MEDIA_FETCH_UA;

function mediaRank(item: ResolvedDownloaderMedia): number {
  return item.rank;
}

function mergeFallbacks(
  primary: ResolvedDownloaderMedia,
  others: ResolvedDownloaderMedia[]
): ResolvedDownloaderMedia {
  const seen = new Set(primary.items.map((i) => i.url));
  const extra: DownloaderMediaItem[] = [];
  for (const other of others) {
    for (const item of [...other.items, ...other.fallbacks]) {
      if (seen.has(item.url)) continue;
      seen.add(item.url);
      extra.push(item);
    }
  }
  // متادیتای ناقص primary با بقیه کامل می‌شود (کپشن/کاور/نویسنده)
  const pick = <K extends keyof ResolvedDownloaderMedia>(key: K) =>
    (primary[key] ?? others.map((o) => o[key]).find((v) => v)) as
      | ResolvedDownloaderMedia[K]
      | undefined;

  return {
    ...primary,
    authorHandle: pick("authorHandle"),
    authorName: pick("authorName"),
    caption: pick("caption"),
    durationSec: pick("durationSec"),
    coverUrl: pick("coverUrl"),
    fallbacks: [...primary.fallbacks, ...extra],
  };
}

export async function resolveMultiProviderMedia(
  link: ParsedDownloaderLink & { kind: DownloaderPlatform },
  signal?: AbortSignal
): Promise<ResolvedDownloaderMedia | null> {
  const platform = link.kind;
  const mediaId = platform === "instagram" ? link.shortcode : link.videoId;
  if (!mediaId) return null;

  const tasks: Promise<ResolvedDownloaderMedia | null>[] =
    platform === "tiktok"
      ? [
          fetchTikTokViaTikWm(link.url, mediaId, signal),
          fetchTikTokDirectWeb(link.url, mediaId, signal),
        ]
      : [
          fetchInstagramGraphQL(mediaId, signal),
          fetchInstagramEmbed(mediaId, signal),
          fetchInstagramMirror(mediaId, signal),
        ];

  // متادیتای تکمیلی تیک‌تاک هم موازی اجرا می‌شود (کپشن/کاور/نویسنده)
  const metaTask =
    platform === "tiktok" ? fetchTikTokOembed(link.url, mediaId, signal) : Promise.resolve(null);

  return await new Promise<ResolvedDownloaderMedia | null>((resolve) => {
    const results: ResolvedDownloaderMedia[] = [];
    let settled = 0;
    let done = false;

    const finish = (winner: ResolvedDownloaderMedia | null) => {
      if (done) return;
      done = true;
      clearTimeout(windowTimer);
      resolve(winner);
    };

    const windowTimer = setTimeout(() => {
      if (!results.length) {
        finish(null);
        return;
      }
      const sorted = [...results].sort((a, b) => mediaRank(b) - mediaRank(a));
      finish(mergeFallbacks(sorted[0], sorted.slice(1)));
    }, RACE_WINDOW_MS);

    void metaTask.then((meta) => {
      if (meta && results.length) {
        const top = results[0];
        top.caption ||= meta.caption;
        top.coverUrl ||= meta.coverUrl;
        top.authorHandle ||= meta.authorHandle;
        top.authorName ||= meta.authorName;
      }
    });

    for (const task of tasks) {
      void task
        .then((result) => {
          settled++;
          if (!result) {
            if (settled === tasks.length && !done) finish(null);
            return;
          }
          results.push(result);
          if (mediaRank(result) >= EARLY_WIN_RANK) {
            finish(result);
          } else if (settled === tasks.length && !done) {
            const sorted = [...results].sort((a, b) => mediaRank(b) - mediaRank(a));
            finish(mergeFallbacks(sorted[0], sorted.slice(1)));
          }
        })
        .catch(() => {
          settled++;
          if (settled === tasks.length && !done) {
            finish(results.length ? results[0] : null);
          }
        });
    }
  });
}

/**
 * پارس لینک کوتاه (vt.tiktok.com / instagram.share) با دنبال‌کردن گام‌به‌گام redirect.
 * در هر هاپ گارد SSRF اجرا می‌شود؛ چون fetch با redirect:"manual" انجام می‌شود،
 * هیچ درخواستی بدون بررسی به مقصد خصوصی/لوکال نمی‌رود.
 */
export async function resolveShortDownloaderUrl(
  initialUrl: string,
  signal?: AbortSignal,
  maxHops = 6
): Promise<ParsedDownloaderLink | null> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop < maxHops; hop++) {
    if (!isSafeHttpUrl(currentUrl)) return null;

    let res: Response;
    try {
      res = await doFetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: signal ?? AbortSignal.timeout(6000),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
          Accept: "text/html,application/xhtml+xml",
        },
      });
    } catch {
      return parseDownloaderLink(currentUrl);
    }

    await res.body?.cancel().catch(() => {});

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) break;
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        break;
      }
      if (!isSafeHttpUrl(nextUrl)) return null;
      currentUrl = nextUrl;

      const parsed = parseDownloaderLink(currentUrl);
      if (
        (parsed?.kind === "instagram" && parsed.shortcode) ||
        (parsed?.kind === "tiktok" && parsed.videoId)
      ) {
        return parsed;
      }
      continue;
    }
    break;
  }

  return parseDownloaderLink(currentUrl);
}
