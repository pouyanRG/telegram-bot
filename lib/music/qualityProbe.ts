/**
 * کیفیت‌سنج واقعی کاندیداهای صوتی (فاز ۲، گام ۱ — qualityProbe).
 *
 * به‌جای اعتماد به برچسب‌های «320kbps»، یک درخواست Range کوچک (پیش‌فرض ۲۵۶KB)
 * به URL صوتی می‌زند، سرِ فایل را با FFprobe می‌سنجد و در صورت شکست FFprobe
 * (moov انتهایی، نبود bit_rate) از اندازهٔ کل فایل و مدت‌زمان تخمین می‌زند.
 *
 * قوانین parse از آزمایش fixture واقعی استخراج شده‌اند (head در برابر فایل کامل):
 *  - `stream.bit_rate` روی سرِ فایل برای mp3/m4a قابل‌اعتماد است.
 *  - `format.bit_rate` روی فایل بریده‌شده = headBytes×8÷duration است و غلط؛
 *    فقط وقتی کل فایل خوانده شده معتبر است.
 *  - moov در انتهای m4a → ffprobe خطا می‌دهد → مسیر تخمین با Content-Length
 *    و durationSec الزامی است.
 *
 * امنیت: بدون shell (آرگومان‌های آرایه‌ای ffprobe در lib/ffmpeg)، اعتبارسنجی
 * isSafeHttpUrl روی هر هِوپ ریدایرکت پیش از درخواست، سقف خواندن بدن، پاک‌سازی
 * temp در finally، و fail-open کامل: هر خطا → null و هیچ تغییری در رفتار
 * انتخاب/تحویل قبلی.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFfprobeJson } from "../ffmpeg";
import { getRedis } from "../rateLimit";
import { emitMusicEvent } from "./musicDiagnostics";
import { isSafeHttpUrl, type SourcedMp3 } from "./types";

export type QualityProbeMode = "off" | "shadow" | "on";

export interface QualityProbeResult {
  codec: string | null;
  bitRateKbps: number;
  sampleRate: number | null;
  /** اندازهٔ کل فایل مقصد وقتی از هدر مشخص است (وگرنه null). */
  totalBytes: number | null;
  durationSec: number | null;
  /** true یعنی kbps از اندازه÷مدت تخمین زده شده، نه از هدر bit_rate. */
  estimated: boolean;
  probeMs: number;
  source: "ffprobe" | "estimate" | "cache";
}

const DEFAULT_PROBE_BYTES = 256 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
const PLAYLIST_MAX_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const CACHE_TTL_SEC = 48 * 3600;
const L1_MAX_ENTRIES = 500;
const MIN_KBPS = 8;
const MAX_KBPS = 10_000;
const MAX_DURATION_SEC = 86_400;
/** همان UAای که handler برای درخواست صوتی استفاده می‌کند (handler.ts — DEFAULT_AUDIO_FETCH_UA). */
const DEFAULT_AUDIO_FETCH_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

// ---------- قلاب‌های تست ----------
type ProbeFetch = (url: string, init?: RequestInit) => Promise<Response>;
let _fetchOverride: ProbeFetch | null = null;

/** فقط برای تست‌های خودکار: مسیر fetch داخلی را جایگزین می‌کند. */
export function setQualityProbeFetchForTests(fn: ProbeFetch | null): void {
  _fetchOverride = fn;
}

function probeFetch(url: string, init?: RequestInit): Promise<Response> {
  if (_fetchOverride) return _fetchOverride(url, init);
  // از method-call استفاده می‌کنیم تا `this` بایندر globalThis.fetch حفظ شود.
  return globalThis.fetch(url, init);
}

// ---------- کش دولایه (L1 Map + Upstash/KV) ----------
interface CachedProbeValue {
  codec: string | null;
  bitRateKbps: number;
  sampleRate: number | null;
  totalBytes: number | null;
  durationSec: number | null;
  estimated: boolean;
  exp: number;
}

const l1Cache = new Map<string, CachedProbeValue>();

/** فقط برای تست‌های خودکار: L1 را خالی می‌کند (Redis جداگانه با setRedisForTests). */
export function clearQualityProbeCacheForTests(): void {
  l1Cache.clear();
}

/**
 * پارامترهای امضا/انقضا که با هر resolve عوض می‌شوند از کلید حذف می‌شوند تا
 * امضای تازه hit بماند؛ پارامترهای محتوایی (id/itag/…) نگه داشته می‌شوند تا
 * دو محتوای متفاوت با pathname یکسان (مثل /videoplayback) به هم برخورد نکنند.
 * جاافتادن پارامتر پرنده در این فهرست فقط miss می‌دهد (پروب مجدد) — بی‌خطر است؛
 * برعکسش (حذف اشتباه پارامتر محتوایی) کش خراب می‌ساخت.
 */
const VOLATILE_QUERY_PARAMS = new Set([
  "policy", "signature", "sig", "s", "sp", "lsig", "token", "expires", "expire",
  "key", "key-pair-id", "keypairid", "hm", "st", "authparams", "n",
]);
const VOLATILE_QUERY_PREFIXES = ["x-amz-", "x-goog-"];

export function qualityProbeCacheKey(candidate: SourcedMp3): string | null {
  try {
    const url = new URL(candidate.mp3Url);
    const stable = [...url.searchParams.entries()]
      .filter(([key]) => {
        const lower = key.toLowerCase();
        return !VOLATILE_QUERY_PARAMS.has(lower) && !VOLATILE_QUERY_PREFIXES.some((p) => lower.startsWith(p));
      })
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `${key}=${value}`)
      .join("&");
    const material = `${candidate.source}|${url.origin}|${url.pathname}${stable ? `?${stable}` : ""}`;
    return `music_quality_probe:${createHash("sha256").update(material).digest("hex").slice(0, 32)}`;
  } catch {
    return null;
  }
}

function normalizeCached(raw: unknown): CachedProbeValue | null {
  let value: unknown = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const kbps = v.bitRateKbps;
  if (typeof kbps !== "number" || !Number.isFinite(kbps) || kbps < MIN_KBPS || kbps > MAX_KBPS) return null;
  if (typeof v.exp !== "number" || v.exp <= Date.now()) return null;
  return {
    codec: typeof v.codec === "string" ? v.codec : null,
    bitRateKbps: Math.round(kbps),
    sampleRate: typeof v.sampleRate === "number" && Number.isFinite(v.sampleRate) ? v.sampleRate : null,
    totalBytes: typeof v.totalBytes === "number" && Number.isFinite(v.totalBytes) && v.totalBytes > 0 ? v.totalBytes : null,
    durationSec: typeof v.durationSec === "number" && Number.isFinite(v.durationSec) && v.durationSec > 0 ? v.durationSec : null,
    estimated: v.estimated === true,
    exp: v.exp,
  };
}

async function readCache(key: string): Promise<CachedProbeValue | null> {
  const hit = l1Cache.get(key);
  if (hit) {
    if (hit.exp > Date.now()) return hit;
    l1Cache.delete(key);
  }
  try {
    const redis = getRedis();
    if (!redis) return null;
    const raw = await redis.get(key);
    const parsed = normalizeCached(raw);
    if (parsed) l1Cache.set(key, parsed);
    return parsed;
  } catch {
    return null; // کش fail-open است؛ خطای Redis نباید پروب را از بین ببرد.
  }
}

async function writeCache(key: string, value: Omit<CachedProbeValue, "exp">): Promise<void> {
  const entry: CachedProbeValue = { ...value, exp: Date.now() + CACHE_TTL_SEC * 1000 };
  if (l1Cache.size >= L1_MAX_ENTRIES) {
    const oldest = l1Cache.keys().next().value;
    if (oldest !== undefined) l1Cache.delete(oldest);
  }
  l1Cache.set(key, entry);
  try {
    const redis = getRedis();
    if (redis) await redis.set(key, entry, { ex: CACHE_TTL_SEC });
  } catch {
    // L1 عملاً کار می‌کند؛ شکست Redis فقط یک miss بعدی می‌سازد.
  }
}

// ---------- حالت پرچم ----------
/** پرچم در هر فراخوانی خوانده می‌شود (نه در لود ماژول) تا تست و rollback بی‌درنگ باشد. */
export function getQualityProbeMode(): QualityProbeMode {
  const raw = (process.env.MUSIC_QUALITY_PROBE ?? "").trim().toLowerCase();
  return raw === "shadow" || raw === "on" ? raw : "off";
}

function envInt(name: string, def: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return def;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

// ---------- HTTP: ریدایرکت دستی + خواندن سقف‌دار ----------
interface CappedFetch {
  bytes: Uint8Array;
  totalBytes: number | null;
  fullyRead: boolean;
  contentType: string | null;
  httpStatus: number;
  finalUrl: string;
  redirects: number;
}

type FetchOutcome =
  | { ok: true; data: CappedFetch }
  | { ok: false; reason: string; httpStatus?: number };

function parseTotalBytes(res: Response): number | null {
  const contentRange = res.headers.get("content-range");
  if (contentRange) {
    const match = /\/(\d+)\s*$/.exec(contentRange);
    if (match) {
      const total = Number(match[1]);
      if (Number.isFinite(total) && total >= 0) return total;
    }
    return null; // 206 بدون مجموع معتبر → Content-Length اندازهٔ بخش است، نه کل فایل.
  }
  if (res.status === 206) return null;
  const contentLength = res.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength)) return Number(contentLength);
  return null;
}

async function readCappedBody(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; totalBytes: number | null; fullyRead: boolean }> {
  const headerTotal = parseTotalBytes(res);
  if (!res.body) {
    return { bytes: new Uint8Array(0), totalBytes: headerTotal ?? 0, fullyRead: (headerTotal ?? 0) === 0 };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let done = false;
  try {
    while (received < maxBytes) {
      const { done: streamDone, value } = await reader.read();
      if (streamDone) {
        done = true;
        break;
      }
      if (!value) continue;
      const remaining = maxBytes - received;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        received += remaining;
      } else {
        chunks.push(value);
        received += value.byteLength;
      }
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let totalBytes = headerTotal;
  let fullyRead = done && (totalBytes === null || received >= totalBytes);
  if (done && totalBytes === null) {
    totalBytes = received;
    fullyRead = true;
  }
  if (!done && totalBytes !== null && received >= totalBytes) fullyRead = true;
  return { bytes, totalBytes, fullyRead };
}

function stripCrossOriginHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (/^(cookie|authorization|proxy-authorization|referer|origin)$/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * GET با ریدایرکت دستی (حداکثر MAX_REDIRECTS هِوپ)؛ هر مقصد پیش از درخواست با
 * isSafeHttpUrl سنجیده می‌شود تا SSRF قبل از اتصال مسدود شود (fetch دنبال‌کنندهٔ
 * خودکار این امکان را نمی‌دهد).
 */
async function fetchCapped(
  url: string,
  opts: { headers: Record<string, string>; maxBytes: number; signal: AbortSignal; sendRange: boolean }
): Promise<FetchOutcome> {
  const customHeaders = opts.headers;
  const ua = customHeaders["User-Agent"] ?? customHeaders["user-agent"] ?? DEFAULT_AUDIO_FETCH_UA;
  let current = url;
  let hopHeaders: Record<string, string> = { "User-Agent": ua, ...customHeaders };
  if (opts.sendRange) hopHeaders["Range"] = `bytes=0-${opts.maxBytes - 1}`;
  for (let hop = 0; ; hop++) {
    if (hop > MAX_REDIRECTS) return { ok: false, reason: "probe_redirect_limit" };
    if (!isSafeHttpUrl(current)) return { ok: false, reason: "probe_unsafe_redirect" };
    let res: Response;
    try {
      res = await probeFetch(current, { method: "GET", headers: hopHeaders, redirect: "manual", signal: opts.signal });
    } catch {
      return { ok: false, reason: opts.signal.aborted ? "probe_timeout" : "probe_fetch_failed" };
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) return { ok: false, reason: "probe_redirect_invalid" };
      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        return { ok: false, reason: "probe_redirect_invalid" };
      }
      try {
        if (new URL(next).origin !== new URL(current).origin) {
          const stripped = stripCrossOriginHeaders(hopHeaders);
          stripped["User-Agent"] = ua;
          if (opts.sendRange) stripped["Range"] = `bytes=0-${opts.maxBytes - 1}`;
          hopHeaders = stripped;
        }
      } catch {
        return { ok: false, reason: "probe_redirect_invalid" };
      }
      current = next;
      continue;
    }
    if (res.status !== 200 && res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: "probe_http_error", httpStatus: res.status };
    }
    const contentType = res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? null;
    try {
      const read = await readCappedBody(res, opts.maxBytes);
      return {
        ok: true,
        data: { ...read, contentType, httpStatus: res.status, finalUrl: current, redirects: hop },
      };
    } catch {
      return { ok: false, reason: opts.signal.aborted ? "probe_timeout" : "probe_fetch_failed", httpStatus: res.status };
    }
  }
}

// ---------- HLS ----------
function isHlsUrl(url: string): boolean {
  try {
    return /\.m3u8$/i.test(new URL(url).pathname);
  } catch {
    return /\.m3u8(?:$|\?)/i.test(url);
  }
}

function isPlaylistContentType(contentType: string | null): boolean {
  return !!contentType && contentType.includes("mpegurl");
}

type ParsedPlaylist =
  | { kind: "variant"; url: string }
  | { kind: "media"; segmentUrl: string; mapUrl: string | null; extinfSec: number | null };

function resolveHttpUrl(relative: string, base: string): string | null {
  try {
    const abs = new URL(relative, base).toString();
    return isSafeHttpUrl(abs) ? abs : null;
  } catch {
    return null;
  }
}

function parsePlaylist(text: string, baseUrl: string): ParsedPlaylist | null {
  const lines = text.split(/\r?\n/);
  const isMaster = lines.some((line) => line.startsWith("#EXT-X-STREAM-INF"));
  const uriLines: { index: number; value: string }[] = [];
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    uriLines.push({ index, value: line });
  });
  if (uriLines.length === 0) return null;
  if (isMaster) {
    const variantUrl = resolveHttpUrl(uriLines[0].value, baseUrl);
    return variantUrl ? { kind: "variant", url: variantUrl } : null;
  }
  let mapUrl: string | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("#EXT-X-MAP:")) continue;
    const match = /URI="([^"]+)"/i.exec(line);
    if (!match) return null;
    mapUrl = resolveHttpUrl(match[1], baseUrl);
    if (!mapUrl) return null;
  }
  const first = uriLines[0];
  const segmentUrl = resolveHttpUrl(first.value, baseUrl);
  if (!segmentUrl) return null;
  let extinfSec: number | null = null;
  for (let i = first.index - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("#EXTINF:")) {
      const parsed = Number.parseFloat(line.slice("#EXTINF:".length));
      if (Number.isFinite(parsed) && parsed > 0) extinfSec = parsed;
      break;
    }
    if (line && !line.startsWith("#")) break;
  }
  return { kind: "media", segmentUrl, mapUrl, extinfSec };
}

interface HlsMedia {
  segmentUrl: string;
  mapUrl: string | null;
  extinfSec: number | null;
}

/**
 * متن پلی‌لیست → اولین مدیا-سگمنت (با حداکثر ۲ هِوپ پلی‌لیست variant).
 * BYTERANGE پشتیبانی نمی‌شود → null (fail-open به رفتار قبلی).
 */
async function resolveHlsFromText(
  text: string,
  baseUrl: string,
  opts: { headers: Record<string, string>; signal: AbortSignal }
): Promise<{ ok: true; data: HlsMedia } | { ok: false; reason: string }> {
  let currentText = text;
  let currentBase = baseUrl;
  for (let depth = 0; depth <= 2; depth++) {
    if (/#EXT-X-BYTERANGE/i.test(currentText)) return { ok: false, reason: "probe_byterange_unsupported" };
    const parsed = parsePlaylist(currentText, currentBase);
    if (!parsed) return { ok: false, reason: "probe_playlist_invalid" };
    if (parsed.kind === "media") return { ok: true, data: parsed };
    const variant = await fetchCapped(parsed.url, { headers: opts.headers, maxBytes: PLAYLIST_MAX_BYTES, signal: opts.signal, sendRange: false });
    if (!variant.ok) return { ok: false, reason: variant.reason };
    currentText = new TextDecoder().decode(variant.data.bytes).slice(0, PLAYLIST_MAX_BYTES);
    currentBase = variant.data.finalUrl;
  }
  return { ok: false, reason: "probe_playlist_invalid" };
}

// ---------- تشخیص کانتینر از سرِ بایت (بدون وابستگی به handler — جلوگیری از cycle) ----------
/** پسوند فایل برای ffprobe وقتی سرِ بایت شبیه فایل صوتی معتبر است؛ وگرنه null. */
function detectAudioProbeExt(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;
  const ascii = (start: number, end: number): string => {
    if (bytes.length < end) return "";
    let out = "";
    for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
    return out;
  };
  if (ascii(0, 3) === "ID3") return "mp3"; // ID3 سه کاراکتر است؛ بایت چهارم نسخهٔ tag است.
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(0, 4) === "fLaC") return "flac";
  // EBML/WebM
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "webm";
  // MPEG frame sync (mp3 و ADTS)
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "mp3";
  // MPEG-TS: بایت همگام در 0 و 188
  if (bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) return "ts";
  if (bytes.length >= 8) {
    const box = ascii(4, 8);
    if (box === "ftyp" || box === "styp" || box === "moof" || box === "mdat") return "m4a";
    if (box === "free" || box === "skip" || box === "sidx") return "m4a";
    // هِدر free/skip جلوی برخی m4aها → دنبال ftyp در ۶۴ بایت اول بگرد
    for (let i = 0; i + 4 <= Math.min(bytes.length - 4, 64); i++) {
      if (ascii(i, i + 4) === "ftyp") return "m4a";
    }
  }
  if (ascii(0, 7) === "#EXTM3U") return "m3u8";
  return null;
}

// ---------- FFprobe روی بایت‌ها ----------
interface FfprobeSummary {
  codec: string | null;
  sampleRate: number | null;
  streamBitBps: number | null;
  formatBitBps: number | null;
  durationSec: number | null;
}

function numOrPositive(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function ffprobeBytes(bytes: Uint8Array, ext: string, timeoutMs: number, signal: AbortSignal): Promise<FfprobeSummary | null> {
  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "music-quality-probe-"));
    const path = join(dir, `probe-input.${ext}`);
    await writeFile(path, bytes);
    const { json } = await runFfprobeJson(path, { timeoutMs, signal });
    const data = json as { format?: Record<string, unknown>; streams?: Record<string, unknown>[] };
    const streams = Array.isArray(data?.streams) ? data.streams : [];
    const audio = (streams.find((s) => s?.codec_type === "audio") ?? streams[0] ?? null) as Record<string, unknown> | null;
    const format = (data?.format ?? null) as Record<string, unknown> | null;
    const duration = numOrPositive(format?.duration) ?? numOrPositive(audio?.duration);
    return {
      codec: typeof audio?.codec_name === "string" ? audio.codec_name : null,
      sampleRate: numOrPositive(audio?.sample_rate),
      streamBitBps: numOrPositive(audio?.bit_rate),
      formatBitBps: numOrPositive(format?.bit_rate),
      durationSec: duration && duration <= MAX_DURATION_SEC ? duration : null,
    };
  } catch {
    return null; // moov انتهایی، SIGSEGV، timeout یا باینری ناموجود → مسیر تخمین/null.
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------- منطق اصلی ----------
function parseClaimKbps(label: string | undefined): number | null {
  if (!label) return null;
  const match = /(\d{2,5})\s*kbps/i.exec(label);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * پروب کیفیت یک کاندیدا. پرچم MUSIC_QUALITY_PROBE=off → null بدون هیچ درخواستی.
 * در shadow/on: کش → fetch Range → (HLS: پلی‌لیست+سگمنت) → ffprobe → تخمین → رویداد.
 */
export async function probeCandidateQuality(candidate: SourcedMp3): Promise<QualityProbeResult | null> {
  if (getQualityProbeMode() === "off") return null;
  if (!candidate?.mp3Url || !isSafeHttpUrl(candidate.mp3Url)) {
    emitProbeEvent(candidate, { ok: false, reason: "probe_unsafe_url", startedAt: Date.now() });
    return null;
  }
  const startedAt = Date.now();
  const maxBytes = envInt("MUSIC_QUALITY_PROBE_BYTES", DEFAULT_PROBE_BYTES, 4 * 1024, 4 * 1024 * 1024);
  const timeoutMs = envInt("MUSIC_QUALITY_PROBE_TIMEOUT_MS", DEFAULT_PROBE_TIMEOUT_MS, 250, 15_000);
  try {
    const cacheKey = qualityProbeCacheKey(candidate);
    if (cacheKey) {
      const cached = await readCache(cacheKey);
      if (cached) {
        emitProbeEvent(candidate, {
          ok: true,
          startedAt,
          source: "cache",
          codec: cached.codec,
          bitRateKbps: cached.bitRateKbps,
          sampleRate: cached.sampleRate,
          durationSec: cached.durationSec,
          totalBytes: cached.totalBytes,
          estimated: cached.estimated,
          cache: true,
        });
        return {
          codec: cached.codec,
          bitRateKbps: cached.bitRateKbps,
          sampleRate: cached.sampleRate,
          totalBytes: cached.totalBytes,
          durationSec: cached.durationSec,
          estimated: cached.estimated,
          probeMs: Date.now() - startedAt,
          source: "cache",
        };
      }
    }

    const customHeaders: Record<string, string> = { ...(candidate.requestHeaders ?? {}) };
    const signal = AbortSignal.timeout(timeoutMs);
    const fetchOpts = { headers: customHeaders, signal };

    let head: CappedFetch;
    let durationHintSec: number | null = saneDuration(candidate.durationSec);
    let hls = false;
    let extinfSec: number | null = null;

    if (isHlsUrl(candidate.mp3Url)) {
      hls = true;
      const playlist = await fetchCapped(candidate.mp3Url, { ...fetchOpts, maxBytes: PLAYLIST_MAX_BYTES, sendRange: false });
      if (!playlist.ok) {
        emitProbeEvent(candidate, { ok: false, reason: playlist.reason, httpStatus: playlist.httpStatus, startedAt, hls });
        return null;
      }
      const text = new TextDecoder().decode(playlist.data.bytes).slice(0, PLAYLIST_MAX_BYTES);
      const media = await resolveHlsFromText(text, playlist.data.finalUrl, fetchOpts);
      if (!media.ok) {
        emitProbeEvent(candidate, { ok: false, reason: media.reason, startedAt, hls });
        return null;
      }
      // مدت تخمین برای سگمنت = EXTINF (مدت سگمنت، نه مدت کل ترک).
      durationHintSec = media.data.extinfSec;
      extinfSec = media.data.extinfSec;
      const segment = await fetchCapped(media.data.segmentUrl, { ...fetchOpts, maxBytes, sendRange: true });
      if (!segment.ok) {
        emitProbeEvent(candidate, { ok: false, reason: segment.reason, httpStatus: segment.httpStatus, startedAt, hls });
        return null;
      }
      let bytes = segment.data.bytes;
      if (media.data.mapUrl) {
        const map = await fetchCapped(media.data.mapUrl, { ...fetchOpts, maxBytes: PLAYLIST_MAX_BYTES, sendRange: false });
        if (map.ok && map.data.bytes.length > 0) {
          const merged = new Uint8Array(map.data.bytes.length + bytes.length);
          merged.set(map.data.bytes, 0);
          merged.set(bytes, map.data.bytes.length);
          bytes = merged;
        } // شکست init → بدون آن ادامه بده ( ffprobe یا تخمین ).
      }
      head = { ...segment.data, bytes };
    } else {
      const direct = await fetchCapped(candidate.mp3Url, { ...fetchOpts, maxBytes, sendRange: true });
      if (!direct.ok) {
        emitProbeEvent(candidate, { ok: false, reason: direct.reason, httpStatus: direct.httpStatus, startedAt });
        return null;
      }
      if (isPlaylistContentType(direct.data.contentType) || detectAudioProbeExt(direct.data.bytes) === "m3u8") {
        // URL بدون پسوند m3u8 که پلی‌لیست برمی‌گرداند.
        hls = true;
        const text = new TextDecoder().decode(direct.data.bytes).slice(0, PLAYLIST_MAX_BYTES);
        const media = await resolveHlsFromText(text, direct.data.finalUrl, fetchOpts);
        if (!media.ok) {
          emitProbeEvent(candidate, { ok: false, reason: media.reason, startedAt, hls });
          return null;
        }
        durationHintSec = media.data.extinfSec;
        extinfSec = media.data.extinfSec;
        const segment = await fetchCapped(media.data.segmentUrl, { ...fetchOpts, maxBytes, sendRange: true });
        if (!segment.ok) {
          emitProbeEvent(candidate, { ok: false, reason: segment.reason, httpStatus: segment.httpStatus, startedAt, hls });
          return null;
        }
        let bytes = segment.data.bytes;
        if (media.data.mapUrl) {
          const map = await fetchCapped(media.data.mapUrl, { ...fetchOpts, maxBytes: PLAYLIST_MAX_BYTES, sendRange: false });
          if (map.ok && map.data.bytes.length > 0) {
            const merged = new Uint8Array(map.data.bytes.length + bytes.length);
            merged.set(map.data.bytes, 0);
            merged.set(bytes, map.data.bytes.length);
            bytes = merged;
          }
        }
        head = { ...segment.data, bytes };
      } else {
        head = direct.data;
      }
    }

    if (head.contentType && (head.contentType.includes("text/html") || head.contentType.includes("application/json"))) {
      emitProbeEvent(candidate, { ok: false, reason: "probe_not_audio", startedAt, hls, httpStatus: head.httpStatus });
      return null;
    }
    const probeExt = detectAudioProbeExt(head.bytes);
    if (!probeExt) {
      emitProbeEvent(candidate, { ok: false, reason: "probe_not_audio", startedAt, hls, httpStatus: head.httpStatus });
      return null;
    }

    const ff = await ffprobeBytes(head.bytes, probeExt, timeoutMs, signal);
    const wholeFile = head.fullyRead;
    const durationSec = resolveDuration(wholeFile, ff?.durationSec ?? null, durationHintSec);

    const candidates: { kbps: number; estimated: boolean }[] = [];
    if (ff?.streamBitBps) candidates.push({ kbps: Math.round(ff.streamBitBps / 1000), estimated: false });
    if (wholeFile && ff?.formatBitBps) candidates.push({ kbps: Math.round(ff.formatBitBps / 1000), estimated: false });
    if (head.totalBytes && durationSec) {
      candidates.push({ kbps: Math.round((head.totalBytes * 8) / durationSec / 1000), estimated: true });
    }
    const chosen = candidates.find((c) => c.kbps >= MIN_KBPS && c.kbps <= MAX_KBPS) ?? null;
    if (!chosen) {
      emitProbeEvent(candidate, {
        ok: false,
        reason: ff ? "probe_no_bitrate" : "probe_ffprobe_failed",
        startedAt,
        hls,
        httpStatus: head.httpStatus,
      });
      return null;
    }

    // اگر ffprobe شکسته باشد فقط از کانتینر حدس می‌زنیم — ogg/webm/ts قطعی نیستند.
    const codec = ff?.codec
      ?? (probeExt === "m4a" ? "aac" : probeExt === "mp3" ? "mp3" : probeExt === "flac" ? "flac" : null);
    const result: QualityProbeResult = {
      codec,
      bitRateKbps: chosen.kbps,
      sampleRate: ff?.sampleRate ?? null,
      totalBytes: head.totalBytes,
      durationSec,
      estimated: chosen.estimated,
      probeMs: Date.now() - startedAt,
      source: chosen.estimated ? "estimate" : "ffprobe",
    };
    if (cacheKey) {
      await writeCache(cacheKey, {
        codec: result.codec,
        bitRateKbps: result.bitRateKbps,
        sampleRate: result.sampleRate,
        totalBytes: result.totalBytes,
        durationSec: result.durationSec,
        estimated: result.estimated,
      });
    }
    emitProbeEvent(candidate, {
      ok: true,
      startedAt,
      source: result.source,
      codec: result.codec,
      bitRateKbps: result.bitRateKbps,
      sampleRate: result.sampleRate,
      durationSec: result.durationSec,
      totalBytes: result.totalBytes,
      estimated: result.estimated,
      httpStatus: head.httpStatus,
      redirects: head.redirects,
      hls,
      extinfSec,
    });
    return result;
  } catch {
    return null; // fail-open مطلق: هیچ خطای غیرمنتظره‌ای نباید مسیر انتخاب را بشکند.
  }
}

/**
 * probe موازی top-N کاندیدا (پیش‌فرض ۳). در حالت off بدون هیچ درخواستی برمی‌گردد؛
 * شکست هر probe بی‌صدا نادیده گرفته می‌شود (fail-open). گام ۲ (shadow) نتیجه را
 * فقط برای رویداد claim-vs-measured می‌فرستد و در گام ۳ (on) همان Map بازتنظیم
 * رتبه را ممکن می‌کند — کش L1 باعث می‌شود probe دومِ یک URL شبکهٔ تازه نزند.
 */
export async function probeCandidatesTopN(
  candidates: SourcedMp3[],
  topN = 3
): Promise<Map<SourcedMp3, QualityProbeResult>> {
  const results = new Map<SourcedMp3, QualityProbeResult>();
  try {
    if (getQualityProbeMode() === "off" || candidates.length === 0) return results;
    const top = candidates.slice(0, topN);
    const settled = await Promise.allSettled(top.map((candidate) => probeCandidateQuality(candidate)));
    settled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled" && outcome.value) results.set(top[index], outcome.value);
    });
  } catch {
    // fail-open: probe هرگز نباید resolve را بشکند.
  }
  return results;
}

// ---------- امتیاز کیفیت واقعی (گام ۳) ----------
/** منابعی که عملاً از YouTube می‌آیند («320»شان بیشتر upscale است) → سقف جدا. */
const YT_DERIVED_SOURCES = new Set<string>([
  "savetube", "piped", "cnvmp3", "youtube-converter", "youtube-direct", "youtube-music", "cobalt",
]);

/** آستانهٔ برد زودهنگام در حالت on: فقط کاندیدای اندازه‌گیری‌شده ≥ این مقدار پنجره را می‌بندد. */
export function getQualityEarlyWinKbps(): number {
  return envInt("MUSIC_QUALITY_EARLY_WIN_KBPS", 256, 64, 1000);
}

/**
 * هدف کیفیت (گام ۶ — «کیفیت مهم است، منبع نه»): کاندیدای اندازه‌گیری‌شده ≥ این مقدار،
 * فارغ از rank منبع، فوری برندهٔ پنجره می‌شود و در بازتنظیم on بالاترین امتیاز را می‌گیرد.
 * پیش‌فرض ۳۲۰ (MP3-class)؛ 0 = غیرفعال. مثل بقیهٔ پرچم‌ها فقط در mode=on اثر دارد
 * (MUSIC_QUALITY_PROBE=off → rollback واحد، رفتار قبلی دست‌نخورده).
 */
export function getQualityTargetKbps(): number {
  return envInt("MUSIC_QUALITY_TARGET_KBPS", 320, 0, 320);
}

/**
 * تطبیق سخت‌گیرانه (گام ۴): فقط با MUSIC_MATCH_STRICT=1 و به‌شرط MUSIC_QUALITY_PROBE=on.
 * خاموش‌کردن on (rollback واحد) این حالت را هم خاموش می‌کند؛ تأثیر: گیت مدت
 * ۱۵ثانیه/۱۰٪، گیت variant در جست‌وجوی یوتیوب، و جریمه‌های −۶۰/−۳۰.
 */
export function isStrictMatchEnabled(): boolean {
  if (getQualityProbeMode() !== "on") return false;
  const raw = (process.env.MUSIC_MATCH_STRICT ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

/**
 * خط «Quality» در کپشن (گام ۵): فقط با MUSIC_CAPTION_QUALITY=1 و به‌شرط
 * MUSIC_QUALITY_PROBE=on. خاموش → کپشن بایت‌به‌بایت مثل قبل.
 */
export function isCaptionQualityEnabled(): boolean {
  if (getQualityProbeMode() !== "on") return false;
  const raw = (process.env.MUSIC_CAPTION_QUALITY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

/**
 * نتیجهٔ probe را روی خود کاندیدا می‌نشاند تا کپشن/taging آن را ببیند.
 * فقط در حافظهٔ همین resolve — در کش موسیقی ذخیره نمی‌شود (precedent: matchScore).
 */
export function attachMeasuredQuality(results: Map<SourcedMp3, QualityProbeResult>): void {
  for (const [candidate, result] of results) {
    candidate.measuredQuality = {
      codec: result.codec ?? candidate.fileExtension ?? null,
      bitRateKbps: result.bitRateKbps,
      estimated: result.estimated,
    };
  }
}

/**
 * امتیاز ترکیبی کاندیدا (گام ۳ — فقط در حالت on استفاده می‌شود):
 *  - بدون probe → ۱۰۰ (پایهٔ خنثی): اگر همه probeها شکست بخورند تساوی محض است
 *    و مقایسه‌گر به rank قدیمی برمی‌گردد → خروجی بایت‌به‌بایت با رفتار قبلی.
 *  - پایه = kbps اندازه‌گیری‌شده؛ منابع yt-مشتق سقف MUSIC_YT_SOURCE_CEILING_KBPS.
 *  - وزن codec: flac ردیف ۱۰۰۰۰+ (همیشه بالاتر از هر lossy)، opus ۱٫۲۵، aac ۱٫۱۵،
 *    mp3/نامشخص ۱.
 *  - ادعای ≥۲۵۶ با اندازه‌گیری <۷۰٪ ادعا → ×۰٫۹ (جریمهٔ claim دروغین).
 */
export function qualityCompositeScore(
  candidate: SourcedMp3,
  result: QualityProbeResult | null | undefined
): number {
  if (!result) return 100;
  const base = YT_DERIVED_SOURCES.has(candidate.source)
    ? Math.min(result.bitRateKbps, envInt("MUSIC_YT_SOURCE_CEILING_KBPS", 160, 64, 320))
    : result.bitRateKbps;
  let score: number;
  if (result.codec === "flac") score = 10_000 + base;
  else if (result.codec === "opus") score = base * 1.25;
  else if (result.codec === "aac") score = base * 1.15;
  else score = base;
  const claim = parseClaimKbps(candidate.qualityLabel);
  if (claim !== null && claim >= 256 && result.bitRateKbps < claim * 0.7) score *= 0.9;
  return score;
}

function saneDuration(value: number | undefined | null): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_DURATION_SEC ? value : null;
}

/**
 * مدت برای تخمین/گزارش: اگر کل فایل خوانده شده → مدت ffprobe (دقیق)؛
 * وگرنه فقط durationHint (مدت اعلام‌شده از provider / EXTINF) — مدتِ ffprobe
 * روی سرِ فایل برای opus بخشی از فایل است و گمراه‌کننده.
 */
function resolveDuration(wholeFile: boolean, ffDuration: number | null, hint: number | null): number | null {
  if (wholeFile && ffDuration) return ffDuration;
  if (hint) return hint;
  return null;
}

// ---------- رویداد ساخت‌یافته (شامل لاگ claim در برابر measured برای shadow) ----------
interface ProbeEventInfo {
  ok: boolean;
  startedAt: number;
  reason?: string;
  httpStatus?: number;
  source?: string;
  codec?: string | null;
  bitRateKbps?: number;
  sampleRate?: number | null;
  durationSec?: number | null;
  totalBytes?: number | null;
  estimated?: boolean;
  cache?: boolean;
  redirects?: number;
  hls?: boolean;
  extinfSec?: number | null;
}

function emitProbeEvent(candidate: SourcedMp3 | null | undefined, info: ProbeEventInfo): void {
  try {
    const details: Record<string, unknown> = {};
    if (candidate?.source) details.source = candidate.source;
    const claimKbps = parseClaimKbps(candidate?.qualityLabel);
    if (claimKbps !== null) details.claimKbps = claimKbps;
    if (info.source) details.resultSource = info.source;
    if (info.codec !== undefined) details.codec = info.codec;
    if (typeof info.bitRateKbps === "number") details.bitRateKbps = info.bitRateKbps;
    if (info.sampleRate !== undefined) details.sampleRate = info.sampleRate;
    if (info.durationSec !== undefined) details.durationSec = info.durationSec;
    if (info.totalBytes !== undefined) details.totalBytes = info.totalBytes;
    if (info.estimated !== undefined) details.estimated = info.estimated;
    if (info.cache !== undefined) details.cache = info.cache;
    if (typeof info.httpStatus === "number") details.httpStatus = info.httpStatus;
    if (typeof info.redirects === "number") details.redirects = info.redirects;
    if (info.hls !== undefined) details.hls = info.hls;
    if (typeof info.extinfSec === "number") details.extinfSec = info.extinfSec;
    emitMusicEvent({
      event: "music_quality_probe",
      stage: "quality_probe",
      status: info.ok ? "success" : "failure",
      failureReason: info.ok ? null : info.reason ?? "probe_failed",
      elapsedMs: Date.now() - info.startedAt,
      level: "info", // شکست پروب در shadow/robin عادی است؛ warn نکنیم log را شلوغ نکند.
      details,
    });
  } catch {
    // تشخیص‌ها کاملاً fail-open هستند.
  }
}
