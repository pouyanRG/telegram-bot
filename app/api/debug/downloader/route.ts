import { timingSafeEqual } from "node:crypto";
import { parseDownloaderLink } from "@/lib/downloader/types";
import {
  fetchInstagramEmbed,
  fetchInstagramGraphQL,
  setDownloaderFetchForTests,
} from "@/lib/downloader/providers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * عیب‌یابی دانلودر از داخل خود Vercel.
 * هر منبع را جداگانه صدا می‌زند و کد وضعیت/دلیل شکست را برمی‌گرداند
 * تا معلوم شود مشکل از کد است یا از IP دیتاسنتر.
 * نیاز به هدر `Authorization: Bearer $DEBUG_PROBE_TOKEN` دارد.
 */
function isAuthorized(request: Request) {
  const secret = process.env.DEBUG_PROBE_TOKEN;
  if (!secret) return false;
  const supplied =
    new URL(request.url).searchParams.get("token") ??
    (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(supplied);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const FACEBOOK_PREVIEW_UA =
  "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";

type Probe = {
  name: string;
  url: string;
  method: "GET" | "POST";
  body?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
};

/** آیا پاسخ شامل مسیر رسانهٔ واقعی است؟ (بدون افشای خودِ لینک) */
function inspect(body: string) {
  const hasShortcodeMedia = /"?(shortcode_media|xdt_shortcode_media)"?\s*:/.test(body);
  const hasContextJSON = /contextJSON/.test(body);
  const hasVideoUrl = /video_url/.test(body);
  const hasEmbeddedMediaImage = /EmbeddedMediaImage/.test(body);
  const loginWall = /"?(login_required|LoginAndSignupPage|checkpoint)"?/i.test(body);
  const brokenNotice = /may be broken|isn't available|Unavailable/i.test(body);
  const ogImage = /property="og:image"\s+content="([^"]+)"/.exec(body)?.[1];
  const ogVideo = /property="og:video(?::secure_url)?"\s+content="([^"]+)"/.exec(body)?.[1];
  const bytes = body.length;

  // تلاش برای استخراج contextJSON و گزارش ساختار آن (بدون افشای آدرس‌ها)
  let ctx: Record<string, unknown> | null = null;
  const ctxMatch =
    body.match(/"contextJSON"\s*:\s*"((?:\\.|[^"\\])*)"/) ??
    body.match(/"gql_data"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (ctxMatch) {
    try {
      const unescaped = JSON.parse(`"${ctxMatch[1]}"`) as string;
      ctx = JSON.parse(unescaped) as Record<string, unknown>;
    } catch {
      ctx = { parseError: true };
    }
  }
  const gql = (ctx?.gql_data ?? ctx) as Record<string, unknown> | null | undefined;
  const sm = (gql?.shortcode_media ?? gql?.xdt_shortcode_media) as
    | Record<string, unknown>
    | undefined;
  const smKeys = sm ? Object.keys(sm).sort() : undefined;
  let apiType: string | undefined;
  let apiCode: string | undefined;
  let apiMessage: string | undefined;
  try {
    const json = JSON.parse(body) as Record<string, unknown>;
    apiType = typeof json.__typename === "string" ? json.__typename : undefined;
    apiCode = typeof json.code === "string" ? json.code : undefined;
    apiMessage =
      typeof json.message === "string"
        ? json.message.slice(0, 160)
        : typeof json.spam === "boolean"
          ? `spam=${json.spam}`
          : undefined;
  } catch {
    // پاسخ JSON نبود
  }
  return {
    bytes,
    hasShortcodeMedia,
    hasContextJSON,
    hasVideoUrl,
    hasEmbeddedMediaImage,
    loginWall,
    brokenNotice,
    ogImage: ogImage ? ogImage.split("?")[0] : undefined,
    ogVideo: ogVideo ? ogVideo.split("?")[0] : undefined,
    apiType,
    apiCode,
    apiMessage,
    ctxKeys: ctx ? Object.keys(ctx).sort() : undefined,
    smKeys,
    smIsVideo: sm?.is_video,
    smProductType: sm?.product_type,
    smVideoUrlScheme: typeof sm?.video_url === "string" ? (sm.video_url as string).split("?")[0].slice(0, 24) : undefined,
    smVideoDuration: sm?.video_duration,
    smHasSidecar: Boolean(sm?.edge_sidecar_to_children),
    smOwner: (sm?.owner as Record<string, unknown> | undefined)?.username,
  };
}

async function runProbe(probe: Probe) {
  const started = Date.now();
  try {
    const res = await fetch(probe.url, {
      method: probe.method,
      headers: { "User-Agent": BROWSER_UA, ...probe.headers },
      body: probe.body,
      redirect: "manual",
      signal: AbortSignal.timeout(probe.timeoutMs ?? 12_000),
    });
    const text = probe.method === "GET" ? await res.text() : await res.text();
    return {
      name: probe.name,
      status: res.status,
      location: res.headers.get("location")?.split("?")[0],
      ms: Date.now() - started,
      ...inspect(text.slice(0, 800_000)),
    };
  } catch (err) {
    return {
      name: probe.name,
      error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
      ms: Date.now() - started,
    };
  }
}

export async function GET(request: Request) {
  if (!process.env.DEBUG_PROBE_TOKEN) {
    return Response.json({ error: "DEBUG_PROBE_TOKEN is not configured" }, { status: 500 });
  }
  if (!isAuthorized(request)) return new Response("Unauthorized", { status: 401 });

  const target = new URL(request.url).searchParams.get("url")?.trim();
  if (!target) {
    return Response.json(
      { error: "پارامتر url لازم است", example: "/api/debug/downloader?url=https://www.instagram.com/p/CUbHfhpswxt/" },
      { status: 400 }
    );
  }

  const link = parseDownloaderLink(target);
  if (!link || link.kind === "unsupported_downloader") {
    return Response.json({ error: "لینک پشتیبانی نمی‌شود", link }, { status: 400 });
  }

  const platform = link.kind;
  const shortcode = platform === "instagram" ? link.shortcode : link.videoId;
  if (!shortcode) {
    return Response.json({ error: "شناسهٔ رسانه پیدا نشد", link }, { status: 400 });
  }

  const probes: Probe[] = [];

  if (platform === "instagram") {
    probes.push(
      {
        name: "ig-embed-captioned",
        url: `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
        method: "GET",
        headers: { Accept: "text/html", "Accept-Language": "en-US,en;q=0.9" },
      },
      {
        name: "ig-embed-captioned-fbpreview-ua",
        url: `https://www.instagram.com/p/${shortcode}/embed/captioned/`,
        method: "GET",
        headers: { "User-Agent": FACEBOOK_PREVIEW_UA, Accept: "text/html" },
      },
      {
        name: "ig-post-page-og",
        url: `https://www.instagram.com/p/${shortcode}/`,
        method: "GET",
        headers: { Accept: "text/html" },
      },
      {
        name: "ig-reel-page-og",
        url: `https://www.instagram.com/reel/${shortcode}/`,
        method: "GET",
        headers: { Accept: "text/html" },
      },
      {
        name: "ig-graphql",
        url: "https://www.instagram.com/graphql/query",
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "X-IG-App-ID": "936619743392459",
          "X-FB-LSD": "AVqbxe3J_YA",
          "X-ASBD-ID": "129477",
          "Sec-Fetch-Site": "same-origin",
          Referer: `https://www.instagram.com/p/${shortcode}/`,
        },
        body: new URLSearchParams({
          av: "0",
          __d: "www",
          __user: "0",
          __a: "1",
          __req: "1",
          lsd: "AVqbxe3J_YA",
          fb_api_caller_class: "RelayModern",
          fb_api_req_friendly_name: "PolarisPostActionLoadPostQueryQuery",
          variables: JSON.stringify({ shortcode, fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null }),
          server_timestamps: "true",
          doc_id: process.env.IG_GRAPHQL_DOC_ID?.trim() || "8845758582119845",
        }).toString(),
      },
      {
        name: "ig-api-v1-media-info",
        url: `https://i.instagram.com/api/v1/media/${shortcode}/info/`,
        method: "GET",
        headers: {
          "X-IG-App-ID": "936619743392459",
          Accept: "*/*",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: `https://www.instagram.com/reel/${shortcode}/`,
        },
      },
      {
        name: "ddinstagram",
        url: `https://api.ddinstagram.com/v1/post/${shortcode}`,
        method: "GET",
        headers: { Accept: "application/json" },
      },
      {
        name: "kkinstagram",
        url: `https://kkinstagram.com/p/${shortcode}`,
        method: "GET",
        headers: { Accept: "text/html" },
      }
    );
  } else {
    probes.push(
      {
        name: "tikwm",
        url: "https://www.tikwm.com/api/",
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ url: target, hd: "1" }).toString(),
      },
      {
        name: "tiktok-embed",
        url: `https://www.tiktok.com/oembed?url=${encodeURIComponent(target)}`,
        method: "GET",
      }
    );
  }

  // اجرای مسیر واقعی تولید با setDownloaderFetchForTests:
  // همان کد، ولی fetch با origin مطلق اجرا می‌شود تا سقفِ ۳ ثانیه‌ای
  // «پایان بیلد» در waitUntil را رد کند.
  const origin = new URL(request.url).origin;
  setDownloaderFetchForTests((input, init) =>
    fetch(input.startsWith("http") ? input : origin + input, init)
  );
  let productionPath: Record<string, unknown> = {};
  try {
    const embedMedia = await fetchInstagramEmbed(shortcode);
    productionPath.embed = embedMedia
      ? {
          ok: true,
          provider: embedMedia.provider,
          author: embedMedia.authorHandle,
          caption: embedMedia.caption?.slice(0, 80),
          duration: embedMedia.durationSec,
          items: embedMedia.items.map((i) => ({
            type: i.type,
            host: new URL(i.url).host,
            path: new URL(i.url).pathname.slice(0, 30),
            width: i.width,
            height: i.height,
          })),
          fallbacks: embedMedia.fallbacks.length,
        }
      : { ok: false };
  } catch (err) {
    productionPath.embed = { error: err instanceof Error ? err.message : "unknown" };
  }
  setDownloaderFetchForTests(null);

  const results = await Promise.all(probes.map(runProbe));

  return Response.json({
    platform,
    mediaId: shortcode,
    pageUrl: link.url,
    node: process.version,
    region: process.env.VERCEL_REGION ?? "local",
    productionPath,
    verdict: results.map((r) => ({
      name: r.name,
      usable:
        "error" in r
          ? false
          : Boolean(
              (r as { hasVideoUrl?: boolean }).hasVideoUrl ||
                (r as { hasEmbeddedMediaImage?: boolean }).hasEmbeddedMediaImage
            ),
    })),
    results,
  });
}
