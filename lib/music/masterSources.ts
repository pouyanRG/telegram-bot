/**
 * منابع رسمی فایل lossless. هر منبع فقط «نامزد» می‌دهد؛ تصمیم با verifyMaster است.
 *
 * Qobuz/TIDAL/Deezer عمداً این‌جا نیستند: API عمومی‌شان فایل کامل FLAC برای دانلود
 * نمی‌دهد. اگر قرارداد شریک رسمی بسته شد، کافی است یک MasterSource دیگر اضافه شود.
 */
import { matchesRecording } from "./recordingMatch";
import { isSafeHttpUrl } from "./types";

export interface MasterRequest {
  artist: string;
  title: string;
  durationSec?: number;
  isrc?: string;
  spotifyId?: string;
}

export interface MasterCandidate {
  source: string;
  sourceRef: string;
  url: string;
  licenseUrl?: string;
  attribution?: string;
}

export interface MasterSource {
  name: string;
  isConfigured(): boolean;
  find(request: MasterRequest, signal?: AbortSignal): Promise<MasterCandidate[]>;
}

const REQUEST_TIMEOUT_MS = 8_000;

/** https://creativecommons.org/licenses/by-nc-nd/3.0/ → «CC BY-NC-ND 3.0» */
export function creativeCommonsLabel(url: string | undefined): string {
  const match = /creativecommons\.org\/licenses\/([a-z-]+)\/(\d\.\d)/i.exec(url ?? "");
  return match ? `CC ${match[1].toUpperCase()} ${match[2]}` : "Creative Commons";
}

type JamendoResponse = {
  headers?: { status?: string; error_message?: string };
  results?: {
    id?: string;
    name?: string;
    duration?: number | string;
    artist_name?: string;
    audiodownload?: string;
    audiodownload_allowed?: boolean;
    license_ccurl?: string;
  }[];
};

const jamendo: MasterSource = {
  name: "jamendo",
  isConfigured: () => Boolean(process.env.JAMENDO_CLIENT_ID?.trim()),
  async find(request, signal) {
    const params = new URLSearchParams({
      client_id: process.env.JAMENDO_CLIENT_ID!.trim(),
      format: "json",
      limit: "20",
      namesearch: request.title,
      artist_name: request.artist,
      type: "single albumtrack",
      // mp31/mp32 در این API ۹۶kbps و VBR هستند؛ فقط flac مستر است.
      audiodlformat: "flac",
    });
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(`https://api.jamendo.com/v3.0/tracks/?${params}`, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const payload = (await response.json().catch(() => null)) as JamendoResponse | null;
    if (!response.ok || payload?.headers?.status !== "success") {
      throw new Error(`Jamendo search failed (${response.status}): ${payload?.headers?.error_message ?? "invalid response"}`);
    }
    return (payload.results ?? []).flatMap((item) => {
      if (!item.id || !item.name || !item.artist_name || item.audiodownload_allowed === false) return [];
      if (!item.audiodownload || !isSafeHttpUrl(item.audiodownload)) return [];
      const durationSec = Number(item.duration) || null;
      if (!matchesRecording({ artist: item.artist_name, title: item.name, durationSec }, request)) return [];
      return [{
        source: "jamendo",
        sourceRef: item.id,
        url: item.audiodownload,
        licenseUrl: item.license_ccurl,
        attribution: `Jamendo · ${creativeCommonsLabel(item.license_ccurl)}`,
      }];
    });
  },
};

const MASTER_SOURCES: MasterSource[] = [jamendo];

export function configuredMasterSources(): MasterSource[] {
  return MASTER_SOURCES.filter((source) => source.isConfigured());
}
