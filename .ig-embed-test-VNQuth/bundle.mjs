// lib/music/types.ts
import { createHash } from "node:crypto";
import { isIP } from "node:net";
var MAX_MUSIC_INPUT_BYTES = 20 * 1024 * 1024;
var MAX_TELEGRAM_AUDIO_URL_BYTES = 50 * 1024 * 1024;
function isPrivateIpAddress(host) {
  const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
  const ipVer = isIP(clean);
  if (ipVer === 4) {
    const parts = clean.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0)
      return true;
    if (parts[0] === 169 && parts[1] === 254)
      return true;
    if (parts[0] === 192 && parts[1] === 168)
      return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
      return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
      return true;
    return false;
  }
  if (ipVer === 6) {
    if (clean === "::1" || clean === "::")
      return true;
    if (clean.startsWith("fc") || clean.startsWith("fd") || clean.startsWith("fe80"))
      return true;
    if (clean.startsWith("::ffff:")) {
      return isPrivateIpAddress(clean.slice("::ffff:".length));
    }
    return false;
  }
  return false;
}
function isSafeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string")
    return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    return false;
  if (parsed.username || parsed.password)
    return false;
  const host = parsed.hostname.toLowerCase();
  if (!host)
    return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  if (isPrivateIpAddress(host))
    return false;
  return true;
}

// lib/downloader/types.ts
import { createHash as createHash2 } from "node:crypto";
var MAX_DOWNLOADER_OUTPUT_BYTES = 50 * 1024 * 1024;
var downloaderCacheKey = (platform, mediaId) => `video:${platform === "instagram" ? "ig" : "tt"}:${mediaId}`;

// lib/downloader/providers.ts
var BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
var FACEBOOK_PREVIEW_UA = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
var _fetchOverride = null;
function setDownloaderFetchForTests(fn) {
  _fetchOverride = fn;
}
function doFetch(input, init) {
  const fn = _fetchOverride ?? ((u, i) => fetch(u, i));
  return fn(input, init);
}
var safeUrl = (value) => typeof value === "string" && isSafeHttpUrl(value) ? value : void 0;
var toNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : void 0;
};
function makeMedia(platform, mediaId, items, extras) {
  if (!items.length)
    return null;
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
        ...rest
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
        ...rest
      };
    }
    default:
      return null;
  }
}
function igCaption(media) {
  return media?.edge_media_to_caption?.edges?.[0]?.node?.text;
}
function mapIgNode(node) {
  const width = toNumber(node.dimensions?.width);
  const height = toNumber(node.dimensions?.height);
  if (node.is_video) {
    const url2 = safeUrl(node.video_url);
    return url2 ? { type: "video", url: url2, width, height } : null;
  }
  const url = safeUrl(node.display_url);
  return url ? { type: "photo", url, width, height } : null;
}
function extractInstagramGqlData(html) {
  const marker = html.match(/"(contextJSON|gql_data)"\s*:\s*/);
  if (!marker || marker.index === void 0)
    return null;
  let current = readJsonValue(html, marker.index + marker[0].length);
  if (current === null)
    return null;
  for (let depth = 0; depth < 4; depth++) {
    if (current && typeof current === "object") {
      const obj = current;
      const candidate = obj.gql_data ?? obj;
      if (candidate?.shortcode_media || candidate?.xdt_shortcode_media)
        return candidate;
      return null;
    }
    if (typeof current !== "string")
      return null;
    let next;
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
function readJsonValue(source, start) {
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
      if (ch === '"')
        return out;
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
        if (ch === "\\")
          i++;
        else if (ch === '"')
          inString = false;
        continue;
      }
      if (ch === '"')
        inString = true;
      else if (ch === "{")
        depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0)
          return source.slice(start, i + 1);
      }
    }
  }
  return null;
}
async function fetchInstagramEmbed(shortcode, signal) {
  const url = `https://www.instagram.com/p/${shortcode}/embed/captioned/`;
  const userAgents = [BROWSER_UA, FACEBOOK_PREVIEW_UA];
  for (const ua of userAgents) {
    let html = "";
    try {
      const res = await doFetch(url, {
        headers: {
          "User-Agent": ua,
          Accept: "text/html",
          "Accept-Language": "en-US,en;q=0.9"
        },
        signal: signal ?? AbortSignal.timeout(7e3)
      });
      if (!res.ok)
        continue;
      html = await res.text();
    } catch {
      continue;
    }
    const gqlData = extractInstagramGqlData(html);
    if (!gqlData)
      continue;
    const built = buildInstagramResult(shortcode, gqlData, "ig-embed", 75);
    if (built)
      return built;
  }
  return null;
}
function buildInstagramResult(shortcode, gqlData, provider, rank) {
  const media = gqlData?.shortcode_media ?? gqlData?.xdt_shortcode_media;
  if (!media)
    return null;
  const meta = {
    authorHandle: media.owner?.username,
    authorName: media.owner?.full_name,
    caption: igCaption(media),
    coverUrl: safeUrl(media.display_url),
    provider,
    rank
  };
  const sidecar = media.edge_sidecar_to_children?.edges;
  if (Array.isArray(sidecar) && sidecar.length > 0) {
    const items = sidecar.map((edge) => edge?.node ? mapIgNode(edge.node) : null).filter((item) => Boolean(item));
    if (!items.length)
      return null;
    return makeMedia("instagram", shortcode, items, meta);
  }
  const single = mapIgNode(media);
  if (!single)
    return null;
  return makeMedia("instagram", shortcode, [single], {
    ...meta,
    durationSec: toNumber(Math.round(Number(media.video_duration) || 0))
  });
}
export {
  extractInstagramGqlData,
  fetchInstagramEmbed,
  setDownloaderFetchForTests
};
