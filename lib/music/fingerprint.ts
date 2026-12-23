/**
 * اثرانگشت صوتی Chromaprint + استعلام هویت از AcoustID.
 *
 * WASM خروجی یکسانی با chromaprint رسمی می‌دهد به شرط ورودی ۱۱۰۲۵Hz مونو؛ با
 * نرخ‌های دیگر resampler داخلی‌اش متفاوت است، پس تبدیل نرخ همیشه با ffmpeg انجام می‌شود.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runFfmpeg } from "../ffmpeg";

export const FINGERPRINT_SAMPLE_RATE = 11_025;
/** AcoustID هم همان ۱۲۰ ثانیهٔ اول را ایندکس می‌کند. */
const FINGERPRINT_MAX_SEC = 120;
const ACOUSTID_ENDPOINT = "https://api.acoustid.org/v2/lookup";
const ACOUSTID_MIN_SCORE = 0.85;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let _fetchOverride: FetchLike | null = null;

/** فقط برای تست‌های خودکار */
export function setAcoustIdFetchForTests(fn: FetchLike | null) {
  _fetchOverride = fn;
}

type ChromaprintGlue = {
  __wbg_set_wasm(exports: WebAssembly.Exports): void;
  fingerprintFromSamples(rate: number, channels: number, samples: Int16Array): { compressed: string; free(): void };
};

let gluePromise: Promise<ChromaprintGlue> | null = null;

/** بستهٔ npm برای bundler ساخته شده؛ در Node باید فایل wasm را خودمان لود کنیم. */
function loadChromaprint(): Promise<ChromaprintGlue> {
  gluePromise ??= (async () => {
    const glue = (await import("rusty-chromaprint-wasm/dist/rusty_chromaprint_wasm_bg.js")) as unknown as ChromaprintGlue;
    const wasm = await readFile(
      join(process.cwd(), "node_modules", "rusty-chromaprint-wasm", "dist", "rusty_chromaprint_wasm_bg.wasm")
    );
    const { instance } = await WebAssembly.instantiate(wasm, {
      "./rusty_chromaprint_wasm_bg.js": glue as unknown as WebAssembly.ModuleImports,
    });
    glue.__wbg_set_wasm(instance.exports);
    (instance.exports.__wbindgen_start as () => void)();
    return glue;
  })().catch((error) => {
    gluePromise = null;
    throw error;
  });
  return gluePromise;
}

export async function fingerprintFile(path: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  const { stdout } = await runFfmpeg(
    ["-t", String(FINGERPRINT_MAX_SEC), "-i", path, "-map", "0:a:0", "-ac", "1",
      "-ar", String(FINGERPRINT_SAMPLE_RATE), "-f", "s16le", "-"],
    { timeoutMs, signal }
  );
  const samples = new Int16Array(
    stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length - (stdout.length % 2))
  );
  const glue = await loadChromaprint();
  const result = glue.fingerprintFromSamples(FINGERPRINT_SAMPLE_RATE, 1, samples);
  try {
    return result.compressed;
  } finally {
    result.free();
  }
}

export interface AcoustIdRecording {
  title: string;
  artists: string[];
  isrcs: string[];
}

export type AcoustIdLookup =
  /** کلید تنظیم نشده؛ هویت فقط از کاتالوگ/اپراتور می‌آید */
  | { status: "skipped" }
  /** سرویس جواب داد ولی این ضبط را نمی‌شناسد (برای موسیقی ایرانی رایج است) */
  | { status: "unknown" }
  | { status: "found"; acoustid: string; score: number; recordings: AcoustIdRecording[] };

export function isAcoustIdConfigured(): boolean {
  return Boolean(process.env.ACOUSTID_APP_KEY?.trim());
}

type AcoustIdResponse = {
  status?: string;
  error?: { code?: number; message?: string };
  results?: {
    id?: string;
    score?: number;
    recordings?: { title?: string; artists?: { name?: string }[]; isrcs?: string[] }[];
  }[];
};

/** خطای شبکه/سرویس پرتاب می‌شود تا فراخواننده fail-closed بماند و بعداً دوباره تلاش کند. */
export async function lookupAcoustId(
  fingerprint: string,
  durationSec: number,
  signal?: AbortSignal
): Promise<AcoustIdLookup> {
  const appKey = process.env.ACOUSTID_APP_KEY?.trim();
  if (!appKey) return { status: "skipped" };
  // از ۱ ژانویهٔ ۲۰۲۷ کلید کاربر هم برای lookup اجباری است.
  const userKey = process.env.ACOUSTID_USER_KEY?.trim();
  const timeout = AbortSignal.timeout(8_000);
  const response = await (_fetchOverride ?? fetch)(ACOUSTID_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      ...(userKey ? { "Acoustid-User-Key": userKey } : {}),
    },
    body: new URLSearchParams({
      client: appKey,
      format: "json",
      duration: String(Math.round(durationSec)),
      fingerprint,
      meta: "recordings isrcs",
    }).toString(),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const payload = (await response.json().catch(() => null)) as AcoustIdResponse | null;
  if (!response.ok || payload?.status !== "ok") {
    throw new Error(`AcoustID lookup failed (${response.status}, code ${payload?.error?.code ?? "none"})`);
  }
  const best = (payload.results ?? [])
    .filter((item) => typeof item.id === "string" && (item.score ?? 0) >= ACOUSTID_MIN_SCORE)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
  const recordings = (best?.recordings ?? [])
    .filter((item) => item.title)
    .map((item) => ({
      title: item.title!,
      artists: (item.artists ?? []).map((artist) => artist.name ?? "").filter(Boolean),
      isrcs: item.isrcs ?? [],
    }));
  if (!best || recordings.length === 0) return { status: "unknown" };
  return { status: "found", acoustid: best.id!, score: best.score!, recordings };
}
