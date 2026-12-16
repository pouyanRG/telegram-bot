import type { VideoFormat, VideoInfo } from "@distube/ytdl-core";
import { decodeHTML } from "entities";
import { Readable } from "node:stream";
import { isSafeHttpUrl } from "./types";
import { isCompleteMusicVideoDuration, type MusicVideoExpectation } from "./musicVideoRules";
import type { YoutubeDirectClient } from "./youtubeDirectVideo";
import { extractSafeError, type DiagnosticAttempt, type RelayDiscoveryTrace } from "./spotifyMusicVideoDiagnostics";

/**
 * Zero-config BOT_CHECK relay through public Invidious instances (`?local=true`).
 *
 * Trust model: the relay is ONLY a byte pipe. Identity is cross-checked against
 * the direct YouTube search selection (exact 11-char ID + exact raw upload title),
 * and the authoritative duration is always the search-selected YouTube duration, never
 * the relay's claim. Media must be HTTPS on the very same instance host (so it
 * is genuinely server-proxied, never an IP-bound googlevideo URL or an SSRF
 * target), then passes the unchanged planner, byte cap, mux and full-packet gate.
 *
 * Public instances are best-effort infrastructure: discovery is cached, requests
 * rotate across healthy `api: true` instances and at most two instances are tried
 * per round; the single bounded retry round prefers instances not asked yet and
 * repeats a failed one only when no untried instance remains. Everything stays
 * inside the caller's existing resolution deadline. No key/cookie is required.
 */

const DISCOVERY_URL = "https://api.invidious.io/instances.json?sort_by=health";
const DEFAULT_INSTANCES = ["https://yt.chocolatemoo53.com"] as const;
const DISCOVERY_TTL_MS = 6 * 60 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 3_000;
const INSTANCE_TIMEOUT_MS = 5_000;
const MAX_INSTANCES_PER_LOOKUP = 2;
const MAX_DISCOVERED_INSTANCES = 5;
const MAX_REDIRECTS = 3;
const MAX_COMPANION_RETRIES = 2;
const MAX_METADATA_RETRY_ROUNDS = 1;
const RETRY_ROUND_MIN_BUDGET_MS = 4_000;
const RETRYABLE_COMPANION_STATUS = new Set([403, 408, 425, 429, 500, 502, 503, 504]);
const MIN_RELAY_LOOKUP_MS = 2_500;
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

interface DiscoveryCache {
  instances: string[];
  expiresAt: number;
  source: "registry" | "stale_cache" | "default";
  failure?: RelayDiscoveryTrace["failure"];
  httpStatus?: number | null;
}

let fetchOverride: FetchLike | null = null;
let instancesOverride: string[] | null = null;
let nowOverride: (() => number) | null = null;
let discoveryCache: DiscoveryCache | null = null;
let discoveryInFlight: Promise<string[]> | null = null;
let rotationCursor = 0;

/** Test-only seam; production uses global fetch + live instance discovery. */
export function setInvidiousVideoForTests(
  hooks: { fetch?: FetchLike | null; instances?: string[] | null; now?: (() => number) | null } | null
): void {
  fetchOverride = hooks?.fetch ?? null;
  instancesOverride = hooks?.instances ?? null;
  nowOverride = hooks?.now ?? null;
  discoveryCache = null;
  discoveryInFlight = null;
  rotationCursor = 0;
}

function now(): number {
  return (nowOverride ?? Date.now)();
}

function currentFetch(): FetchLike {
  return fetchOverride ?? ((input, init) => fetch(input, init));
}

function safeInstanceBase(raw: unknown): string | null {
  if (typeof raw !== "string" || !isSafeHttpUrl(raw)) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** HTTPS only, public routable host, and pinned to the answering instance host. */
function safeRelayMediaUrl(raw: unknown, instanceHost: string): string | null {
  if (typeof raw !== "string" || !isSafeHttpUrl(raw)) return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== instanceHost) return null;
    return url.href;
  } catch {
    return null;
  }
}

function configuredInstances(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const raw = env.INVIDIOUS_API_URLS;
  if (!raw?.trim()) return null;
  const list = [...new Set(raw.split(",").map(safeInstanceBase).filter((v): v is string => Boolean(v)))];
  return list.length > 0 ? list : null;
}

async function discoverInstances(signal?: AbortSignal): Promise<string[]> {
  const cached = discoveryCache;
  if (cached && cached.expiresAt > now()) return cached.instances;
  if (discoveryInFlight) return discoveryInFlight;

  const startedAt = now();
  const pending = (async (): Promise<string[]> => {
    let failure: RelayDiscoveryTrace["failure"] | undefined;
    let httpStatus: number | null = null;
    try {
      const response = await currentFetch()(DISCOVERY_URL, {
        headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
        signal: signal && !signal.aborted
          ? AbortSignal.any([signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)])
          : AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!response.ok) {
        failure = "http_error";
        httpStatus = response.status;
        throw new Error("discovery_http_error");
      }
      const payload: unknown = await response.json();
      if (!Array.isArray(payload)) {
        failure = "invalid_registry";
        throw new Error("discovery_shape");
      }
      const ranked: Array<{ base: string; uptime: number }> = [];
      for (const entry of payload) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const info = entry[1] as Record<string, unknown> | null;
        if (!info || info.type !== "https" || info.api !== true) continue;
        const monitor = info.monitor as Record<string, unknown> | null | undefined;
        if (monitor?.down === true) continue;
        const base = safeInstanceBase(info.uri ?? entry[0]);
        if (!base) continue;
        ranked.push({ base, uptime: typeof monitor?.uptime === "number" ? monitor.uptime : 0 });
      }
      const instances = [...new Set(
        ranked.sort((a, b) => b.uptime - a.uptime).map((item) => item.base)
      )].slice(0, MAX_DISCOVERED_INSTANCES);
      if (instances.length === 0) {
        failure = "no_usable_instances";
        throw new Error("discovery_empty");
      }
      discoveryCache = { instances, expiresAt: startedAt + DISCOVERY_TTL_MS, source: "registry" };
      return instances;
    } catch (error) {
      const safe = extractSafeError(error);
      failure ??= safe.errorType === "timeout" || safe.errorType === "aborted" || safe.errorType === "network" || safe.errorType === "parse"
        ? ({ timeout: "timeout", aborted: "aborted", network: "network_error", parse: "parse_error" } as const)[safe.errorType]
        : "unknown";
      // Stale-if-error: an invidious.io outage must not disable a working relay.
      if (cached) {
        discoveryCache = { instances: cached.instances, expiresAt: now() + 15 * 60 * 1000, source: cached.source === "default" ? "default" : "stale_cache", failure, httpStatus };
        return cached.instances;
      }
      const fallback = [...DEFAULT_INSTANCES];
      discoveryCache = { instances: fallback, expiresAt: now() + 15 * 60 * 1000, source: "default", failure, httpStatus };
      return fallback;
    } finally {
      discoveryInFlight = null;
    }
  })();
  discoveryInFlight = pending;
  return pending;
}

function positiveNumber(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function normalizeIdentityText(value: unknown): string {
  if (typeof value !== "string") return "";
  return decodeHTML(value)
    .normalize("NFC")
    // Canonicalize typographic punctuation only; words/identity stay verbatim.
    .replace(/[‘’ʼ]/gu, "'")
    .replace(/[“”]/gu, "\"")
    .replace(/[–—]/gu, "-")
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

function normalizeContainer(declared: unknown, mimeType: unknown): string {
  const mime = String(mimeType ?? "").toLowerCase();
  const raw = String(declared ?? "").toLowerCase();
  // Invidious reports AAC adaptive audio as container "m4a"; planner expects mp4.
  if (raw === "m4a" || raw === "mp4" || mime.includes("mp4")) return "mp4";
  if (raw === "webm" || mime.includes("webm")) return "webm";
  return raw;
}

function codecsOf(type: unknown, encoding: unknown): { videoCodec?: string; audioCodec?: string } {
  const text = `${String(type ?? "")} ${String(encoding ?? "")}`.toLowerCase();
  return {
    videoCodec: text.includes("avc1") ? "avc1" : text.includes("avc3") ? "avc3" : text.includes("vp9") ? "vp9" : undefined,
    audioCodec: text.includes("mp4a") ? "mp4a.40.2" : text.includes("opus") ? "opus" : undefined,
  };
}

function heightOf(qualityLabel: unknown, resolution: unknown): number | undefined {
  const label = Number.parseInt(String(qualityLabel ?? "").replace(/p.*$/iu, ""), 10);
  if (Number.isFinite(label) && label > 0) return label;
  const match = /x(\d{2,4})/u.exec(String(resolution ?? ""));
  return match ? Number(match[1]) : undefined;
}

function widthOf(resolution: unknown): number | undefined {
  const match = /(\d{2,4})x/u.exec(String(resolution ?? ""));
  return match ? Number(match[1]) : undefined;
}

function adaptFormats(payload: Record<string, unknown>, host: string, approxDurationMs: number): VideoFormat[] {
  const formats: VideoFormat[] = [];
  const duration = approxDurationMs;
  const push = (itag: unknown, rawUrl: unknown, container: string, extra: Record<string, unknown>) => {
    const url = safeRelayMediaUrl(rawUrl, host);
    if (!url || container !== "mp4") return;
    formats.push({
      itag: Number(itag) || 0,
      url,
      container,
      isLive: false,
      isHLS: false,
      isDrm: false,
      isOtf: false,
      isDrc: false,
      approxDurationMs: duration,
      ...extra,
    } as unknown as VideoFormat);
  };

  for (const raw of (payload.formatStreams as Array<Record<string, unknown>> | undefined) ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const container = normalizeContainer(raw.container, raw.type);
    if (container !== "mp4") continue;
    push(raw.itag, raw.url, container, {
      hasAudio: true,
      hasVideo: true,
      ...codecsOf(raw.type, raw.encoding),
      mimeType: String(raw.type ?? ""),
      codecs: String(raw.encoding ?? ""),
      height: heightOf(raw.qualityLabel, raw.resolution),
      width: widthOf(raw.resolution),
      qualityLabel: raw.qualityLabel,
      contentLength: positiveNumber(raw.size),
      bitrate: positiveNumber(raw.bitrate),
      averageBitrate: positiveNumber(raw.bitrate),
    });
  }

  for (const raw of (payload.adaptiveFormats as Array<Record<string, unknown>> | undefined) ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const type = String(raw.type ?? "");
    const isVideo = type.startsWith("video/");
    const isAudio = type.startsWith("audio/");
    if (!isVideo && !isAudio) continue;
    const container = normalizeContainer(raw.container, type);
    if (container !== "mp4") continue;
    const bitrate = positiveNumber(raw.bitrate);
    push(raw.itag, raw.url, container, {
      hasAudio: isAudio,
      hasVideo: isVideo,
      ...codecsOf(type, raw.encoding),
      mimeType: type,
      codecs: String(raw.encoding ?? ""),
      height: isVideo ? heightOf(raw.qualityLabel, raw.resolution) : undefined,
      width: isVideo ? widthOf(raw.resolution) : undefined,
      qualityLabel: isVideo ? raw.qualityLabel : undefined,
      audioBitrate: isAudio && bitrate ? Math.round(bitrate / 1000) : undefined,
      audioSampleRate: isAudio ? positiveNumber(raw.audioSampleRate) : undefined,
      contentLength: positiveNumber(raw.clen ?? raw.size),
      bitrate,
      averageBitrate: bitrate,
    });
  }
  return formats;
}

/**
 * Media hop guard. Initial format URLs are pinned to the answering instance, but
 * current Invidious releases often answer `/videoplayback` with a 307 hand-off to
 * their companion subdomain (and eventually googlevideo). Cross-host hops are
 * restricted to that same instance site (eTLD+1) or *.googlevideo.com, and every
 * hop must stay HTTPS and publicly routable: no HTTP downgrade, credentials,
 * loopback/private/link-local or .local/.internal hosts, no third-party domains.
 * No Cookie/Authorization headers are ever attached, and hops are capped, so a
 * malicious relay cannot turn this into an internal-network/metadata SSRF.
 */
const COMMON_TWO_PART_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.jp", "ne.jp",
  "com.br", "com.cn", "com.tr", "com.mx", "co.in", "co.kr", "co.nz", "co.za", "com.sg",
]);

/** Approximate eTLD+1 good enough for pinning companion subdomains to their instance site. */
function siteKey(hostname: string): string {
  const parts = hostname.toLowerCase().split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = parts.slice(-2).join(".");
  return COMMON_TWO_PART_SUFFIXES.has(lastTwo) ? parts.slice(-3).join(".") : lastTwo;
}

function isTrustedRelayHopHost(hostname: string, instanceHost: string): boolean {
  const host = hostname.toLowerCase();
  if (host === instanceHost) return true;
  // Official YouTube CDN hand-off, or the instance's own companion site
  // (e.g. yt.chocolatemoo53.com -> yt-comp2.chocolatemoo53.com).
  if (host === "googlevideo.com" || host.endsWith(".googlevideo.com")) return true;
  return siteKey(host) === siteKey(instanceHost);
}

function safeRelayHopUrl(location: string, fromUrl: string, instanceHost: string): string | null {
  try {
    const url = new URL(location, fromUrl);
    if (url.protocol !== "https:" || !isSafeHttpUrl(url.href)) return null;
    if (!isTrustedRelayHopHost(url.hostname, instanceHost)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Streams one relay format with at most 3 validated HTTPS redirects. */
function relayStream(initialUrl: string, host: string, signal: AbortSignal | undefined): Readable {
  const doFetch = currentFetch();
  return Readable.from((async function* () {
    if (!safeRelayMediaUrl(initialUrl, host)) {
      throw Object.assign(new Error("Untrusted relay origin"), { name: "RelaySecurityError", failureReason: "invalid_relay_origin" });
    }
    let target = initialUrl;
    let redirects = 0;
    let companionRetries = 0;
    for (;;) {
      const response = await doFetch(target, {
        signal,
        redirect: "manual",
        headers: { "User-Agent": BROWSER_UA, Accept: "*/*" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        const next = location ? safeRelayHopUrl(location, target, host) : null;
        if (!next || redirects >= MAX_REDIRECTS) {
          throw Object.assign(new Error("Unsafe relay redirect"), { name: "RelaySecurityError", failureReason: "invalid_relay_redirect" });
        }
        redirects++;
        target = next;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        // Public instances load-balance /videoplayback across several companion
        // egress hosts, and an individual companion can transiently fail an
        // upstream fetch (observed live as intermittent 403s on one video while
        // another succeeded). Re-asking the instance lets its rotation pick a
        // different companion. This happens ONLY before any byte is yielded, so
        // shared byte accounting/mux files stay exact, is capped at 2 retries,
        // never fires on the instance's own response, and shares the caller's
        // existing 25s download deadline.
        if (
          redirects > 0 &&
          companionRetries < MAX_COMPANION_RETRIES &&
          RETRYABLE_COMPANION_STATUS.has(response.status) &&
          !signal?.aborted
        ) {
          companionRetries++;
          redirects = 0;
          target = initialUrl;
          continue;
        }
        throw Object.assign(new Error("Relay HTTP failure"), { name: "HttpError", httpStatus: response.status });
      }
      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("text/html") || contentType.includes("application/json")) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(new Error("Unexpected relay payload"), { name: "RelayPayloadError", failureReason: "bogus_relay_payload" });
      }
      if (!response.body) throw Object.assign(new Error("Empty relay body"), { name: "RelayPayloadError", failureReason: "empty_response" });
      const body = Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>);
      try {
        for await (const chunk of body) {
          yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        }
      } finally {
        body.destroy();
      }
      return;
    }
  })());
}

export interface InvidiousResolution {
  client: YoutubeDirectClient;
  info: VideoInfo;
  host: string;
  /** Authoritative search-selected YouTube duration, never the relay's claim. */
  durationSec: number;
}

export interface InvidiousLookupOutcome {
  resolution: InvidiousResolution | null;
  /** Always optional: when every relay fails, the original BOT_CHECK stays the summary reason. */
  attempts: DiagnosticAttempt[];
  discovery?: RelayDiscoveryTrace;
}

export async function resolveInvidiousYoutubeVideo(
  videoId: string,
  options: { signal: AbortSignal; expectation?: MusicVideoExpectation; deadlineAt: number }
): Promise<InvidiousLookupOutcome> {
  const attempts: DiagnosticAttempt[] = [];
  let discovery: RelayDiscoveryTrace | undefined;
  const annotate = (failureReason: string): InvidiousLookupOutcome => {
    attempts.push({ attempt: "invidious:guard", status: "empty", failureReason, optional: true });
    return { resolution: null, attempts, discovery };
  };
  try {
    const expected = options.expectation;
    const selectedTitle = normalizeIdentityText(expected?.selectedYoutubeTitle);
    const selectedDurationSec = positiveNumber(expected?.selectedDurationSec);
    // Fail closed without an independent YouTube reference: a relay must never
    // become the sole authority on what video it is serving.
    //
    // The independent reference is exact video ID + exact upload title + player
    // duration, NOT the search byline channel name: for VEVO-hosted uploads
    // YouTube search shows the artist channel (e.g. "LLOUD Official") while the
    // player/upload author is the host channel ("LISAOfficialVEVO"). The relay
    // author is still required and passes the shared validateMusicVideoCandidate
    // identity/audio-only/artist gates, exactly like the direct player path.
    if (!selectedTitle) return annotate("missing_selected_title");
    if (!selectedDurationSec) return annotate("missing_selected_duration");

    const signal = options.signal;
    if (signal.aborted) return annotate("aborted");
    if (options.deadlineAt - now() < MIN_RELAY_LOOKUP_MS) return annotate("relay_budget_exhausted");
    const configured = instancesOverride ? null : configuredInstances();
    const cachedBefore = discoveryCache && discoveryCache.expiresAt > now();
    const bases = instancesOverride ?? configured ?? await discoverInstances(signal);
    const source: RelayDiscoveryTrace["source"] = instancesOverride ? "test_override"
      : configured ? "configured"
      : discoveryCache?.source === "default" ? "default"
      : discoveryCache?.source === "stale_cache" ? "stale_cache"
      : cachedBefore ? "registry_cache" : "registry";
    discovery = { source, instanceCount: bases.length,
      ...(!instancesOverride && !configured && discoveryCache?.failure
        ? { failure: discoveryCache.failure, httpStatus: discoveryCache.httpStatus ?? null } : {}),
    };
    if (bases.length === 0) return annotate("no_relay_instances");
    const start = rotationCursor++ % bases.length;
    const ordered = bases.map((_, index) => bases[(start + index) % bases.length]);

    let sawRetryableFailure = false;
    let tried = 0;
    const attemptedHosts = new Set<string>();
    // One extra bounded round ONLY for transient relay failures (HTTP 403/408/
    // 425/429/5xx, network/timeout, incomplete player metadata). Identity,
    // duration, payload-shape and format rejections are deterministic and are
    // never retried; every round stays inside the same shared 16s deadline.
    for (let round = 0; round <= MAX_METADATA_RETRY_ROUNDS; round++) {
      let roundBases = ordered;
      if (round > 0) {
        if (!sawRetryableFailure || signal.aborted) break;
        if (options.deadlineAt - now() < RETRY_ROUND_MIN_BUDGET_MS) {
          attempts.push({ attempt: "invidious:retry", status: "empty", failureReason: "relay_budget_exhausted", optional: true });
          break;
        }
        sawRetryableFailure = false;
        tried = 0;
        // A retry is only useful if it can reach something new: prefer hosts
        // this lookup has not asked yet. Repeating an already-failed host is
        // reserved for the single-candidate case (e.g. a one-instance registry),
        // where the same instance may answer differently a moment later.
        const untried = ordered.filter((base) => !attemptedHosts.has(new URL(base).hostname.toLowerCase()));
        if (untried.length > 0) roundBases = untried;
      }
      for (const base of roundBases) {
        if (tried >= MAX_INSTANCES_PER_LOOKUP) break;
        const host = new URL(base).hostname.toLowerCase();
        if (signal.aborted) {
          attempts.push({ attempt: `invidious:${host}`, status: "empty", failureReason: "aborted", optional: true });
          break;
        }
        if (options.deadlineAt - now() < MIN_RELAY_LOOKUP_MS) {
          attempts.push({ attempt: `invidious:${host}`, status: "empty", failureReason: "relay_budget_exhausted", optional: true });
          break;
        }
        tried++;
        attemptedHosts.add(host);
        const startedAt = now();
        const attemptName = `invidious:${host}`;
        const details: Pick<DiagnosticAttempt, "relayPhase" | "relayRound" | "budgetMsAtStart" | "responsePhase" | "contentType" | "relayServer" | "relayChallenge"> = {
          relayPhase: "metadata", relayRound: round + 1,
          budgetMsAtStart: Math.max(0, Math.floor(options.deadlineAt - startedAt)),
          responsePhase: "before_response",
        };
        try {
          const response = await currentFetch()(`${base}/api/v1/videos/${encodeURIComponent(videoId)}?local=true`, {
            headers: { Accept: "application/json", "User-Agent": BROWSER_UA },
            signal: AbortSignal.any([signal, AbortSignal.timeout(INSTANCE_TIMEOUT_MS)]),
          });
          details.responsePhase = "after_response";
          const mime = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
          details.contentType = mime === "application/json" || mime === "text/html" || mime === "application/octet-stream" ? mime : null;
          const server = response.headers.get("server")?.trim().toLowerCase();
          details.relayServer = !server ? "unavailable" : server === "cloudflare" ? "cloudflare" : "other";
          details.relayChallenge = response.headers.get("cf-mitigated")?.trim().toLowerCase() === "challenge"
            ? "cloudflare_managed" : "not_indicated";
          if (!response.ok) {
            if (RETRYABLE_COMPANION_STATUS.has(response.status)) sawRetryableFailure = true;
            attempts.push({ attempt: attemptName, ...details, status: "failure", failureReason: "http_error", httpStatus: response.status, optional: true, elapsedMs: now() - startedAt });
            continue;
          }
          const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
          if (!contentType.includes("json")) {
            attempts.push({ attempt: attemptName, ...details, status: "empty", failureReason: "bogus_relay_payload", optional: true, elapsedMs: now() - startedAt });
            continue;
          }
          const payload = await response.json() as Record<string, unknown>;
          if (payload?.videoId !== videoId) {
            attempts.push({ attempt: attemptName, ...details, status: "empty", failureReason: "youtube_id_mismatch", optional: true, elapsedMs: now() - startedAt });
            continue;
          }
          const relayDurationSec = positiveNumber(payload.lengthSeconds);
          if (payload.liveNow === true || payload.isUpcoming === true || relayDurationSec === undefined) {
            sawRetryableFailure = true;
            attempts.push({ attempt: attemptName, ...details, status: "empty", failureReason: "unusable_relay_metadata", optional: true, elapsedMs: now() - startedAt });
            continue;
          }
          // The relay's own player duration must independently agree with search;
          // only then is the authoritative search duration carried into planning.
          if (!isCompleteMusicVideoDuration(relayDurationSec, selectedDurationSec)) {
            attempts.push({ attempt: attemptName, ...details, status: "empty", failureReason: "player_duration_mismatch", optional: true, elapsedMs: now() - startedAt });
            continue;
          }
          // Cross-check the relay upload title against the direct YouTube search
          // selection, and require a usable author for the shared identity gate.
          if (
            normalizeIdentityText(payload.title) !== selectedTitle ||
            !normalizeIdentityText(payload.author)
          ) {
            attempts.push({ attempt: attemptName, ...details, status: "empty", failureReason: "relay_identity_mismatch", optional: true, elapsedMs: now() - startedAt });
            continue;
          }

          const approxDurationMs = Math.round(selectedDurationSec * 1000);
          const formats = adaptFormats(payload, host, approxDurationMs);
          if (!formats.some((format) => format.hasVideo)) {
            attempts.push({ attempt: attemptName, ...details, status: "empty", failureReason: "no_compatible_mp4_format", optional: true, elapsedMs: now() - startedAt });
            continue;
          }

          const clientName = `invidious:${host}`;
          // Only the fields consumed by planDirectYoutubeFormats / downloadDirectYoutubePlan
          // and validateMusicVideoCandidate are materialized from the cross-checked relay.
          const info = {
            videoDetails: {
              id: videoId,
              title: String(payload.title),
              lengthSeconds: selectedDurationSec,
              isLive: false,
              author: { name: String(payload.author), verified: payload.authorVerified === true },
            },
            formats,
            relatedVideos: [],
            captionTracks: [],
            client: clientName,
            sabr: undefined,
          } as unknown as VideoInfo;
          const client: YoutubeDirectClient = {
            async getInfo() { return info; },
            download(_info, downloadOptions = {}) {
              const format = downloadOptions.format as VideoFormat | undefined;
              if (!format?.url) throw new Error("Relay format URL is required");
              return relayStream(format.url, host, downloadOptions.signal);
            },
          };
          attempts.push({ attempt: attemptName, ...details, status: "success", optional: true, elapsedMs: now() - startedAt });
          return {
            resolution: { client, info, host, durationSec: selectedDurationSec },
            attempts, discovery,
          };
        } catch (error) {
          const safe = extractSafeError(error, "network_error");
          attempts.push({
            attempt: attemptName,
            ...details,
            status: "failure",
            failureReason: safe.failureReason,
            errorName: safe.errorName,
            errorCode: safe.errorCode,
            optional: true,
            elapsedMs: now() - startedAt,
          });
          if (!signal.aborted) sawRetryableFailure = true;
        }
      }
    }
    if (tried === 0 && attempts.length === 0) return annotate("no_relay_instances");
    return { resolution: null, attempts, discovery };
  } catch (error) {
    const safe = extractSafeError(error, "invidious_resolution_failed");
    attempts.push({ attempt: "invidious:resolve", status: "failure", failureReason: safe.failureReason, optional: true });
    return { resolution: null, attempts, discovery };
  }
}
