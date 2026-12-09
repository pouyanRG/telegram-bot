/** بودجهٔ زمانی یک تبدیل؛ تنها یک مفهوم برای هم‌ترازکردن FFmpeg، grammY و Vercel. */
export type Deadline = { readonly expiresAt: number };

export class MediaBudgetError extends Error {
  constructor(message: string, readonly remainingMs: number) {
    super(message);
    this.name = "MediaBudgetError";
  }
}

export function createDeadline(totalMs: number): Deadline {
  return { expiresAt: Date.now() + Math.max(0, totalMs) };
}

export function remainingMs(deadline: Deadline): number {
  return deadline.expiresAt - Date.now();
}

/** تایم‌اوت هر مرحله: کوچک‌تر از بودجهٔ باقی‌مانده، با حاشیهٔ ایمن برای مراحل بعد */
export function stepTimeout(deadline: Deadline, wantedMs: number, reserveMs = 1_000): number {
  return Math.max(500, Math.min(wantedMs, remainingMs(deadline) - reserveMs));
}

export function ensureRoom(deadline: Deadline, neededMs: number, label: string): void {
  const left = remainingMs(deadline);
  if (left < neededMs) {
    throw new MediaBudgetError(`media budget exhausted before ${label} (${left}ms left)`, left);
  }
}

/** تبدیل به «متن قابل انتظار» برای کاربر */
export function secondsLeft(deadline: Deadline): number {
  return Math.max(0, Math.round(remainingMs(deadline) / 1000));
}
