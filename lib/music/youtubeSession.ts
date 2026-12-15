import { createHash } from "node:crypto";
import { Client, Ytdl, YtdlError } from "@distube/ytdl-core";
import { fetch as undiciFetch, ProxyAgent } from "undici";

/**
 * Optional YouTube network identity for Spotify Music Video BOT_CHECK escalation.
 *
 * The anonymous direct path stays the default. Only a playability BOT_CHECK (or
 * AGE_RESTRICTED when a cookie exists) escalates to these configured identities,
 * so proxy bandwidth and signed-in account exposure are spent only when YouTube
 * has already refused the datacenter request. Secrets are never logged: error
 * reasons are static codes and cache keys are one-way digests.
 */

export const ANONYMOUS_YOUTUBE_CLIENTS = [
  Client.VisionOS,
  Client.WebEmbedded,
  Client.Tv,
  Client.Mweb,
] as const;

// VisionOS cannot sign in; WebCreator targets YouTube Studio and needs a channel.
export const SIGNED_IN_YOUTUBE_CLIENTS = [
  Client.WebEmbedded,
  Client.Tv,
  Client.Mweb,
] as const;

export interface YoutubeSessionConfig {
  cookie?: string;
  proxyUrl?: string;
}

export type YoutubeEscalationTrigger = "bot_check" | "age_restricted";
export type YoutubeSessionTransport = "direct" | "proxy";
export type YoutubeSessionAuth = "anonymous" | "cookie";

export interface YoutubeSessionStep {
  id: "proxy" | "cookie";
  transport: YoutubeSessionTransport;
  auth: YoutubeSessionAuth;
}

export type YoutubeSessionConfigFailure =
  | "invalid_youtube_proxy_url"
  | "invalid_youtube_cookie";

export class YoutubeSessionConfigError extends Error {
  override readonly name = "YoutubeSessionConfigError";

  constructor(readonly failureReason: YoutubeSessionConfigFailure) {
    // Deliberately static: never echo a cookie or a credentialed proxy URL.
    super("YouTube session configuration is invalid");
  }
}

export function readYoutubeSessionConfig(env: NodeJS.ProcessEnv = process.env): YoutubeSessionConfig {
  // Netscape cookie exports span multiple lines; only the outer whitespace goes.
  const cookie = env.YOUTUBE_COOKIE?.trim() || undefined;
  const proxyUrl = env.YOUTUBE_PROXY_URL?.trim() || undefined;
  return { cookie, proxyUrl };
}

export function hasYoutubeSession(config: YoutubeSessionConfig): boolean {
  return Boolean(config.cookie || config.proxyUrl);
}

/**
 * Cheap identities run before account-bound ones. A proxy cannot lift an age
 * restriction, so that trigger only reaches the signed-in step.
 */
export function youtubeEscalationSteps(
  config: YoutubeSessionConfig,
  trigger: YoutubeEscalationTrigger
): YoutubeSessionStep[] {
  const steps: YoutubeSessionStep[] = [];
  if (trigger === "bot_check" && config.proxyUrl) {
    steps.push({ id: "proxy", transport: "proxy", auth: "anonymous" });
  }
  if (config.cookie) {
    steps.push({ id: "cookie", transport: config.proxyUrl ? "proxy" : "direct", auth: "cookie" });
  }
  return steps;
}

function parseProxyUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new YoutubeSessionConfigError("invalid_youtube_proxy_url");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
    throw new YoutubeSessionConfigError("invalid_youtube_proxy_url");
  }
  return url;
}

/**
 * Every ytdl request (player, InnerTube, BotGuard/PO-token host fetch and media
 * bytes) uses this fetch, so the lookup IP and the media-download IP match.
 */
export function youtubeProxyFetch(agent: ProxyAgent): typeof fetch {
  return ((input: string | URL, init?: RequestInit) =>
    undiciFetch(input, { ...init, dispatcher: agent } as Parameters<typeof undiciFetch>[1])
  ) as unknown as typeof fetch;
}

export interface YoutubeProxyTransport {
  agent: ProxyAgent;
  fetch: typeof fetch;
}

/** Validates YOUTUBE_PROXY_URL and builds the shared dispatcher + fetch pair. */
export function createYoutubeProxyTransport(proxyUrl: string): YoutubeProxyTransport {
  const agent = new ProxyAgent({ uri: parseProxyUrl(proxyUrl).toString() });
  return { agent, fetch: youtubeProxyFetch(agent) };
}

const MAX_CACHED_IDENTITIES = 4;
const proxyEntries = new Map<string, YoutubeProxyTransport>();
const sessionClients = new Map<string, Ytdl>();

function fingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function evictOldest<T>(cache: Map<string, T>, dispose: (entry: T) => void): void {
  if (cache.size < MAX_CACHED_IDENTITIES) return;
  const oldestKey = cache.keys().next().value;
  if (oldestKey === undefined) return;
  const oldest = cache.get(oldestKey);
  cache.delete(oldestKey);
  if (oldest !== undefined) dispose(oldest);
}

function proxyEntryFor(raw: string): YoutubeProxyTransport {
  const key = fingerprint(parseProxyUrl(raw).toString());
  const cached = proxyEntries.get(key);
  if (cached) {
    // Refresh LRU position without ever keying by the raw credentialed URL.
    proxyEntries.delete(key);
    proxyEntries.set(key, cached);
    return cached;
  }
  const entry = createYoutubeProxyTransport(raw);
  evictOldest(proxyEntries, (old) => { void old.agent.close().catch(() => {}); });
  proxyEntries.set(key, entry);
  return entry;
}

export function createYoutubeSessionClient(
  step: YoutubeSessionStep,
  config: YoutubeSessionConfig,
  timeoutMs: number
): Ytdl {
  const proxyUrl = step.transport === "proxy" ? config.proxyUrl?.trim() : undefined;
  const cookie = step.auth === "cookie" ? config.cookie?.trim() : undefined;
  if (step.transport === "proxy" && !proxyUrl) {
    throw new YoutubeSessionConfigError("invalid_youtube_proxy_url");
  }
  if (step.auth === "cookie" && !cookie) {
    throw new YoutubeSessionConfigError("invalid_youtube_cookie");
  }
  // Validate before allocating sockets; both steps share one proxy connection pool.
  const proxy = proxyUrl ? proxyEntryFor(proxyUrl) : undefined;
  const key = fingerprint(`${proxyUrl ?? ""}\n${step.auth}\n${cookie ?? ""}\n${timeoutMs}`);
  const cached = sessionClients.get(key);
  if (cached) {
    sessionClients.delete(key);
    sessionClients.set(key, cached);
    return cached;
  }
  let client: Ytdl;
  try {
    // CookieAuth registers the cookie header and its values with ytdl's redactor.
    client = new Ytdl({
      clients: cookie ? SIGNED_IN_YOUTUBE_CLIENTS : ANONYMOUS_YOUTUBE_CLIENTS,
      ...(cookie ? { cookie } : {}),
      ...(proxy ? { fetch: proxy.fetch } : {}),
      timeoutMs,
    });
  } catch (error) {
    if (cookie && YtdlError.is(error) && error.code === "INVALID_ARGUMENT") {
      throw new YoutubeSessionConfigError("invalid_youtube_cookie");
    }
    throw error;
  }
  evictOldest(sessionClients, () => {});
  sessionClients.set(key, client);
  return client;
}

/** Test-only cleanup so cached proxy pools never outlive an offline test process. */
export async function closeYoutubeSessionsForTests(): Promise<void> {
  const closings = [...proxyEntries.values()].map((entry) => entry.agent.close().catch(() => {}));
  proxyEntries.clear();
  sessionClients.clear();
  await Promise.all(closings);
}
