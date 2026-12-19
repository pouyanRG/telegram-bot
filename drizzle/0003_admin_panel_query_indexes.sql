-- Optional indexes for queries present in lib/adminPanel.ts and lib/admins.ts.
-- Before running: inspect pg_indexes and EXPLAIN (ANALYZE, BUFFERS) for the
-- matching production queries. Run each statement separately in Supabase SQL
-- Editor; CREATE INDEX CONCURRENTLY cannot run inside an explicit transaction.
-- These indexes are safe to re-run. Each concurrent build still consumes I/O.

CREATE INDEX CONCURRENTLY IF NOT EXISTS users_admin_last_seen_at_idx
  ON users (last_seen_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS operational_errors_admin_open_last_seen_idx
  ON operational_errors (last_seen_at DESC)
  WHERE resolved_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS users_admin_expired_bans_idx
  ON users (ban_until)
  WHERE is_banned IS TRUE AND ban_until IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS bans_admin_active_user_idx
  ON bans (user_id)
  WHERE unbanned_at IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS voice_jobs_admin_status_created_idx
  ON voice_jobs (status, created_at);
