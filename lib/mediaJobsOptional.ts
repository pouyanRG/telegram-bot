/** Only the optional media_jobs relation may be absent; all other DB errors remain visible. */
let warned = false;
export function missingMediaJobs(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const e = current as { code?: string; message?: string; cause?: unknown };
    if (e.code === "42P01" && /\bmedia_jobs\b/i.test(e.message ?? "")) {
      if (!warned) {
        console.warn("media_jobs unavailable; using the cache-backed media lease; media_jobs cleanup is disabled");
        warned = true;
      }
      return true;
    }
    current = e.cause;
  }
  return false;
}
