import { UserError } from "../errors";
import { isSafeHttpUrl } from "@/lib/music/types";
import {
  invalidateDownloaderCache,
  lookupDownloaderByQueryAlias,
  lookupDownloaderCache,
  saveDownloaderCache,
} from "./cache";
import {
  createInstagramPipelineDiagnostics,
  type InstagramDiagnosticsSession,
} from "./instagramDiagnostics";
import { fetchInstagramWebFallback } from "./instagramFallback";
import {
  fetchTikTokOembed,
  resolveMultiProviderMediaWithDiagnostics,
  resolveShortDownloaderUrlWithDiagnostics,
} from "./providers";
import {
  DOWNLOADER_RESOLVE_DEADLINE_MS,
  MAX_DOWNLOADER_ITEMS,
  MAX_DOWNLOADER_OUTPUT_BYTES,
  downloaderCacheKey,
  parseDownloaderLink,
  type CachedDownloaderEntry,
  type DownloaderMediaItem,
  type DownloaderResolution,
  type ParsedDownloaderLink,
  type ResolvedDownloaderMedia,
} from "./types";

function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  deadlineMs: number,
  fallback: () => T
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(fallback());
    }, deadlineMs);
  });
  return Promise.race([work(controller.signal), deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function resolveDownloaderFromText(
  rawQuery: string,
  options?: { bypassCache?: boolean; deadlineMs?: number }
): Promise<DownloaderResolution> {
  const igDiag = createInstagramPipelineDiagnostics();
  return withDeadline(
    (signal) => resolveDownloaderInternal(rawQuery, options, signal, igDiag),
    options?.deadlineMs ?? DOWNLOADER_RESOLVE_DEADLINE_MS,
    () => {
      igDiag.onDeadlineExceeded();
      return { kind: "not-found", reason: "timeout" } as DownloaderResolution;
    }
  );
}

async function resolveDownloaderInternal(
  rawQuery: string,
  options: { bypassCache?: boolean } | undefined,
  signal: AbortSignal,
  igDiag: ReturnType<typeof createInstagramPipelineDiagnostics>
): Promise<DownloaderResolution> {
  const bypassCache = Boolean(options?.bypassCache);

  let link = parseDownloaderLink(rawQuery);
  if (!link) return { kind: "not-found", reason: "invalid_link" };

  if (link.kind === "unsupported_downloader") {
    return { kind: "unsupported", reason: link.reason };
  }

  let igSession: InstagramDiagnosticsSession | null =
    link.kind === "instagram"
      ? igDiag.activate(link.mediaTypeHint, link.shortcode)
      : null;

  // لینک کوتاه (vt.tiktok / instagram/share) → resolve با گارد SSRF در هر هاپ
  if (
    (link.kind === "tiktok" && !link.videoId) ||
    (link.kind === "instagram" && !link.shortcode)
  ) {
    igSession?.setStage("short_url_resolve");
    const resolved = await resolveShortDownloaderUrlWithDiagnostics(
      link.url,
      signal,
      6,
      igSession
    );
    if (!resolved || resolved.kind === "unsupported_downloader") {
      igSession?.emitSummary({
        outcome: "failed",
        resolutionReason: "invalid_link",
        finalFailureReason: "short_url_resolve_failed",
      });
      return {
        kind: "not-found",
        reason: "invalid_link",
        platform: link.kind,
      };
    }
    link = resolved;
    if (link.kind === "instagram") {
      igSession?.updateMedia(link.mediaTypeHint, link.shortcode);
    } else {
      igDiag.deactivate();
      igSession = null;
    }
  }

  const platform = link.kind;
  const mediaId = platform === "instagram" ? link.shortcode : link.videoId;
  if (!mediaId) {
    igSession?.emitSummary({
      outcome: "failed",
      resolutionReason: "invalid_link",
      finalFailureReason: "short_url_resolve_failed",
    });
    return { kind: "not-found", reason: "invalid_link", platform };
  }

  const cacheKey = downloaderCacheKey(platform, mediaId);

  if (!bypassCache) {
    igSession?.setStage("cache_lookup");
    const aliased = await lookupDownloaderByQueryAlias(rawQuery);
    if (aliased) {
      igSession?.emitSummary({
        outcome: "cache_hit",
        resolutionReason: "cache_hit",
        finalFailureReason: null,
        winnerProvider: aliased.provider ?? null,
      });
      return { kind: "cache-hit", entry: aliased, rawQuery };
    }

    const cached = await lookupDownloaderCache(cacheKey, rawQuery);
    if (cached) {
      igSession?.emitSummary({
        outcome: "cache_hit",
        resolutionReason: "cache_hit",
        finalFailureReason: null,
        winnerProvider: cached.provider ?? null,
      });
      return { kind: "cache-hit", entry: cached, rawQuery };
    }
  }

  const typedLink = link as ParsedDownloaderLink & { kind: typeof platform };
  let media = await resolveMultiProviderMediaWithDiagnostics(
    typedLink,
    signal,
    igSession
  );
  if (!media && typedLink.kind === "instagram") {
    media = await fetchInstagramWebFallback(
      typedLink.url,
      mediaId,
      typedLink.mediaTypeHint,
      signal,
      igSession
    );
  }
  if (!media) {
    igSession?.emitSummaryFromRace("media_not_found");
    return {
      kind: "not-found",
      reason: "media_not_found",
      platform,
      pageUrl: link.url,
    };
  }
  igSession?.emitSummaryFromRace("resolved", media.provider);

  // تکمیل کپشن تیک‌تاک اگر منبع اصلی کپشن نداشت (oEmbed رسمی)
  if (platform === "tiktok" && !media.caption) {
    const oembed = await fetchTikTokOembed(link.url, mediaId, signal).catch(() => null);
    if (oembed?.caption) media.caption = oembed.caption;
    if (oembed?.coverUrl) media.coverUrl ||= oembed.coverUrl;
    if (oembed?.authorHandle) media.authorHandle ||= oembed.authorHandle;
    if (oembed?.authorName) media.authorName ||= oembed.authorName;
  }

  if (media.items.length > MAX_DOWNLOADER_ITEMS) {
    media.items = media.items.slice(0, MAX_DOWNLOADER_ITEMS);
  }

  return { kind: "resolved", media, rawQuery };
}

export type DownloadedMedia = {
  item: DownloaderMediaItem;
  buffer: Buffer;
  contentType: string;
  size: number;
  /** Actual upstream status; optional for backwards-compatible structural typing. */
  httpStatus?: number;
};

/** Optional, fail-open transport telemetry used by Spotify Music Video diagnostics. */
export type DownloadMediaItemObserver = {
  onResponse?: (trace: {
    httpStatus: number;
    contentType: string | null;
    declaredBytes: number | null;
  }) => void | Promise<void>;
  onFailure?: (trace: {
    httpStatus: number | null;
    contentType: string | null;
    declaredBytes: number | null;
    receivedBytes: number;
    failureReason: string;
    cause?: unknown;
  }) => void | Promise<void>;
};

const MEDIA_FETCH_TIMEOUT_MS = 22_000;

/** امضای باینری فایل ویدیو/عکس (جلوگیری از تحویل صفحهٔ HTML خطا به‌جای رسانه) */
export function hasValidVideoSignature(head: Uint8Array): boolean {
  if (head.length < 12) return false;
  // MP4 / MOV / M4V: بایت‌های ۴..۸ == "ftyp"
  if (head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
    return true;
  }
  // WebM / MKV: EBML 1A 45 DF A3
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return true;
  }
  // MPEG-TS: sync byte 0x47
  if (head[0] === 0x47 && (head.length < 189 || head[188] === 0x47)) {
    return true;
  }
  // JPEG
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return true;
  }
  // PNG
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    head[0] === 0x52 &&
    head[1] === 0x49 &&
    head[2] === 0x46 &&
    head[3] === 0x46 &&
    head.length >= 12 &&
    head[8] === 0x57 &&
    head[9] === 0x45 &&
    head[10] === 0x42 &&
    head[11] === 0x50
  ) {
    return true;
  }
  return false;
}

function isBogusPayload(head: Uint8Array, contentType: string): boolean {
  if (head.length === 0) return true;
  if (hasValidVideoSignature(head)) return false;
  if (
    contentType.includes("text/html") ||
    contentType.includes("application/xhtml") ||
    contentType.includes("application/json")
  ) {
    return true;
  }
  const ascii = Buffer.from(head.subarray(0, Math.min(head.length, 256)))
    .toString("utf8")
    .trimStart()
    .toLowerCase();
  return (
    ascii.startsWith("<!doctype") ||
    ascii.startsWith("<html") ||
    ascii.startsWith("<head") ||
    ascii.startsWith("<body") ||
    ascii.startsWith('{"error"') ||
    ascii.startsWith('{"status":"error"') ||
    ascii.startsWith('{"success":false')
  );
}

/**
 * دانلود یک آیتم رسانه با سقف حجم مشخص.
 * نوع video/photo تعیین می‌کند سقف ۵۰MB (تلگرام) یا ۱۰MB (عکس) اعمال شود.
 */
export async function downloadMediaItem(
  item: DownloaderMediaItem,
  signal?: AbortSignal,
  observer?: DownloadMediaItemObserver
): Promise<DownloadedMedia> {
  const report = (work: () => void | Promise<void>) => {
    try {
      const pending = work();
      if (pending && typeof pending.then === "function") void Promise.resolve(pending).catch(() => {});
    } catch { /* telemetry is always fail-open, including async observers */ }
  };
  const safeMime = (value: string): string | null => {
    const essence = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    return essence.length <= 80 && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(essence) ? essence : null;
  };
  let httpStatus: number | null = null;
  let diagnosticContentType: string | null = null;
  let declaredBytes: number | null = null;
  let receivedBytes = 0;
  const reportFailure = (failureReason: string, cause?: unknown) => {
    report(() => observer?.onFailure?.({
      httpStatus,
      contentType: diagnosticContentType,
      declaredBytes,
      receivedBytes,
      failureReason,
      cause,
    }));
  };

  if (!isSafeHttpUrl(item.url)) {
    reportFailure("unsafe_url");
    throw new Error("unsafe media url");
  }
  const maxBytes = item.type === "video" ? MAX_DOWNLOADER_OUTPUT_BYTES : 10 * 1024 * 1024;
  const effectiveSignal = signal ?? AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS);

  const res = await fetch(item.url, {
    redirect: "follow",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
      ...(item.headers ?? {}),
    },
    signal: effectiveSignal,
  }).catch((cause: unknown) => {
    const name = cause && typeof cause === "object" && "name" in cause
      ? String((cause as { name?: unknown }).name)
      : "";
    const signalReason = effectiveSignal.aborted && effectiveSignal.reason && typeof effectiveSignal.reason === "object"
      ? String((effectiveSignal.reason as { name?: unknown }).name ?? "")
      : "";
    const reason = name === "TimeoutError" || signalReason === "TimeoutError"
      ? "timeout"
      : name === "AbortError" || effectiveSignal.aborted
        ? "aborted"
        : "network_error";
    reportFailure(reason, cause);
    throw new Error("media fetch failed");
  });

  httpStatus = res.status;
  diagnosticContentType = safeMime(res.headers.get("content-type") ?? "");
  const contentLengthHeader = res.headers.get("content-length");
  const declaredHeader = Number(contentLengthHeader ?? 0);
  declaredBytes = contentLengthHeader !== null && Number.isSafeInteger(declaredHeader) && declaredHeader >= 0
    ? declaredHeader
    : null;
  report(() => observer?.onResponse?.({
    httpStatus: res.status,
    contentType: diagnosticContentType,
    declaredBytes,
  }));

  if (!res.ok || !res.body) {
    reportFailure(res.ok ? "missing_response_body" : "http_error");
    throw new Error(`media fetch failed (${res.status})`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const declared = declaredBytes ?? 0;
  if (declared > maxBytes) {
    reportFailure("file_too_large");
    await res.body.cancel().catch(() => {});
    throw new UserError("📦 حجم این فایل از سقف تلگرام بیشتره.");
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let firstChunk: Uint8Array | null = null;
  let failureAlreadyReported = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (!firstChunk) {
        firstChunk = value;
        receivedBytes = value.byteLength;
        if (isBogusPayload(value, contentType)) {
          failureAlreadyReported = true;
          reportFailure("non_media_payload");
          throw new Error("upstream returned HTML/JSON instead of media");
        }
      }
      total += value.byteLength;
      receivedBytes = total;
      if (total > maxBytes) {
        failureAlreadyReported = true;
        reportFailure("file_too_large");
        throw new UserError("📦 حجم این فایل از سقف تلگرام بیشتره.");
      }
      chunks.push(Buffer.from(value));
    }
  } catch (cause) {
    if (!failureAlreadyReported) reportFailure("stream_read_error", cause);
    throw cause;
  } finally {
    await reader.cancel().catch(() => {});
  }

  if (!total) {
    reportFailure("empty_response");
    throw new Error("empty media payload");
  }

  return {
    item,
    buffer: Buffer.concat(chunks, total),
    contentType,
    size: total,
    httpStatus: res.status,
  };
}

/**
 * دانلود اولین آیتم موفق از میان چند کاندید (با درنظرگرفتن سقف حجم).
 * برای پست‌های چندرسانه‌ای، همه به ترتیب امتحان می‌شوند.
 */
export async function downloadFirstAvailable(
  candidates: DownloaderMediaItem[],
  options?: { signal?: AbortSignal; maxItems?: number }
): Promise<DownloadedMedia[]> {
  const limit = options?.maxItems ?? MAX_DOWNLOADER_ITEMS;
  const out: DownloadedMedia[] = [];
  let lastError: unknown = null;

  for (const item of candidates.slice(0, limit)) {
    try {
      out.push(await downloadMediaItem(item, options?.signal));
    } catch (err) {
      lastError = err;
      if (err instanceof UserError && out.length > 0) continue;
      // سقف حجم برای آیتم‌های بعدی هم تکرار می‌شود؛ ادامه می‌دهیم
      continue;
    }
  }

  if (!out.length) {
    if (lastError instanceof UserError) throw lastError;
    throw new Error("no downloadable media candidate");
  }
  return out;
}

export function cacheEntryFromResolved(
  media: ResolvedDownloaderMedia,
  items: { type: "video" | "photo"; fileId: string; width?: number; height?: number }[]
): CachedDownloaderEntry {
  return {
    cacheKey: media.cacheKey,
    platform: media.platform,
    mediaId: media.mediaId,
    author: media.authorHandle ?? media.authorName ?? null,
    caption: media.caption ?? null,
    durationSec: media.durationSec ?? null,
    coverUrl: media.coverUrl ?? null,
    items,
    provider: media.provider,
  };
}

export { saveDownloaderCache, invalidateDownloaderCache };
