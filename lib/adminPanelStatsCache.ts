import { createStaleWhileRevalidateCache } from "./adminPanelRuntime";

export type AdminPanelStats = {
  totalUsers: number | null;
  activeUsers: number | null;
  pendingFeedback: number | null;
  openErrors: number | null;
};

const FRESH_TTL_MS = 15_000;
const STALE_TTL_MS = 5 * 60_000;
const caches = new Map<string, ReturnType<typeof createStaleWhileRevalidateCache<AdminPanelStats>>>();

function statsCacheFor(permissionKey: string) {
  let cache = caches.get(permissionKey);
  if (!cache) {
    cache = createStaleWhileRevalidateCache<AdminPanelStats>(FRESH_TTL_MS, STALE_TTL_MS);
    caches.set(permissionKey, cache);
  }
  return cache;
}

export function getAdminPanelStats(
  permissionKey: string,
  loader: () => Promise<AdminPanelStats>
) {
  return statsCacheFor(permissionKey).get(loader);
}

export function clearAdminPanelStatsCacheForTests() {
  for (const cache of caches.values()) cache.clear();
  caches.clear();
}
