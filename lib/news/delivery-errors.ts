/** Classify Telegram failures without treating bad media as a dead recipient. */
export function telegramNewsErrorCode(error: unknown) {
  return error && typeof error === "object" && "error_code" in error ? Number(error.error_code) : 0;
}
export function isPermanentNewsDeliveryError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return telegramNewsErrorCode(error) === 403 ||
    (telegramNewsErrorCode(error) === 400 && /chat not found|user is deactivated|peer_id_invalid/i.test(message));
}
export function newsDeliveryRetrySeconds(error: unknown, attempts: number) {
  if (telegramNewsErrorCode(error) === 429 && error && typeof error === "object" && "parameters" in error) {
    const p = error.parameters as { retry_after?: unknown } | undefined;
    if (typeof p?.retry_after === "number" && Number.isFinite(p.retry_after)) return Math.max(1, Math.min(86400, p.retry_after));
  }
  return Math.min(3600, 60 * 2 ** Math.min(Math.max(attempts - 1, 0), 6));
}
