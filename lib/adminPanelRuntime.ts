export type AdminPanelLock = {
  adminId: number;
  token: symbol;
  expiresAt: number;
};

const adminPanelLocks = new Map<number, AdminPanelLock>();

/** Process-local single-flight; TTL also bounds stale entries after serverless interruption. */
export function acquireAdminPanelLock(
  adminId: number,
  ttlMs = 30_000,
  now = Date.now()
): AdminPanelLock | null {
  const existing = adminPanelLocks.get(adminId);
  if (existing && existing.expiresAt > now) return null;
  if (existing) adminPanelLocks.delete(adminId);

  const lock = { adminId, token: Symbol("admin-panel"), expiresAt: now + ttlMs };
  adminPanelLocks.set(adminId, lock);
  return lock;
}

export function releaseAdminPanelLock(lock: AdminPanelLock) {
  const current = adminPanelLocks.get(lock.adminId);
  if (current?.token === lock.token) adminPanelLocks.delete(lock.adminId);
}

export function resetAdminPanelLocksForTests() {
  adminPanelLocks.clear();
}

/**
 * In-process stale-while-revalidate cache. A stale value is returned immediately
 * while at most one refresh runs in this warm serverless instance.
 */
export function createStaleWhileRevalidateCache<T>(freshTtlMs: number, staleTtlMs: number) {
  let value: T | undefined;
  let freshUntil = 0;
  let staleUntil = 0;
  let refreshInFlight: Promise<T> | null = null;

  function refresh(loader: () => Promise<T>, now: () => number): Promise<T> {
    if (refreshInFlight) return refreshInFlight;

    const pending = loader().then((next) => {
      value = next;
      freshUntil = now() + freshTtlMs;
      staleUntil = freshUntil + staleTtlMs;
      return next;
    });
    refreshInFlight = pending;
    void pending.then(
      () => {
        if (refreshInFlight === pending) refreshInFlight = null;
      },
      () => {
        if (refreshInFlight === pending) refreshInFlight = null;
      }
    );
    return pending;
  }

  return {
    async get(loader: () => Promise<T>, now: () => number = Date.now): Promise<T> {
      const currentTime = now();
      if (value !== undefined && currentTime < freshUntil) return value;

      if (value !== undefined && currentTime < staleUntil) {
        void refresh(loader, now).catch(() => {});
        return value;
      }

      return refresh(loader, now);
    },
    clear() {
      value = undefined;
      freshUntil = 0;
      staleUntil = 0;
      refreshInFlight = null;
    },
  };
}
