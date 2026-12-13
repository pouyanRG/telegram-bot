-- Apply before deploying code that uses news alerts. Safe to rerun.
CREATE TABLE IF NOT EXISTS news_delivery_queue (
  user_id bigint NOT NULL,
  story_id text NOT NULL,
  story jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  lease_token text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (user_id, story_id)
);
CREATE INDEX IF NOT EXISTS news_delivery_pending_idx
  ON news_delivery_queue (status, available_at, created_at);

ALTER TABLE news_delivery_queue ADD COLUMN IF NOT EXISTS lease_token text;

-- Supports bounded archival cleanup and dated searches in the existing cache.
CREATE INDEX IF NOT EXISTS news_story_cache_age_idx ON cache (updated_at)
  WHERE key LIKE 'news-story:iranintl:%';

CREATE INDEX IF NOT EXISTS news_delivery_lease_idx ON news_delivery_queue (lease_until) WHERE status = 'sending';
ALTER TABLE news_delivery_queue ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS news_favorite_ids_idx ON cache USING gin ((data->'favoriteIds'))
  WHERE key LIKE 'news-state:iranintl:%';

CREATE INDEX IF NOT EXISTS news_pref_key_prefix_idx ON cache (key text_pattern_ops)
  WHERE key LIKE 'news-pref:iranintl:%';
CREATE INDEX IF NOT EXISTS news_state_key_prefix_idx ON cache (key text_pattern_ops)
  WHERE key LIKE 'news-state:iranintl:%';
