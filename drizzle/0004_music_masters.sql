-- انبار مستر lossless و صف ارتقا. قبل از دیپلوی کد حالت ۳۲۰ اجرا شود؛ اجرای دوباره بی‌خطر است.
CREATE TABLE IF NOT EXISTS music_tracks (
  id serial PRIMARY KEY,
  isrc text,
  spotify_id text,
  acoustid text,
  title text NOT NULL,
  artist text NOT NULL,
  title_key text NOT NULL,
  duration_sec integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS music_tracks_isrc_idx ON music_tracks (isrc) WHERE isrc IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS music_tracks_spotify_idx ON music_tracks (spotify_id) WHERE spotify_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS music_tracks_title_key_idx ON music_tracks (title_key);

CREATE TABLE IF NOT EXISTS music_masters (
  id serial PRIMARY KEY,
  track_id integer NOT NULL REFERENCES music_tracks (id) ON DELETE CASCADE,
  source text NOT NULL,
  source_ref text,
  codec text NOT NULL,
  sample_rate integer NOT NULL,
  bit_depth integer NOT NULL,
  measured_kbps integer NOT NULL,
  spectral_verdict text NOT NULL,
  spectral_cutoff_hz integer,
  spectral_drop_db real NOT NULL,
  identity_check text NOT NULL,
  object_key text NOT NULL,
  license_url text,
  attribution text,
  verified_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS music_masters_object_key_idx ON music_masters (object_key);
CREATE INDEX IF NOT EXISTS music_masters_track_idx ON music_masters (track_id);

CREATE TABLE IF NOT EXISTS music_deliveries (
  id serial PRIMARY KEY,
  track_id integer NOT NULL REFERENCES music_tracks (id) ON DELETE CASCADE,
  master_id integer NOT NULL REFERENCES music_masters (id) ON DELETE CASCADE,
  format text NOT NULL,
  measured_kbps integer NOT NULL,
  object_key text NOT NULL,
  telegram_file_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS music_deliveries_master_format_idx ON music_deliveries (master_id, format);
CREATE INDEX IF NOT EXISTS music_deliveries_track_idx ON music_deliveries (track_id);

CREATE TABLE IF NOT EXISTS music_upgrade_queue (
  identity_key text PRIMARY KEY,
  title text NOT NULL,
  artist text NOT NULL,
  isrc text,
  spotify_id text,
  duration_sec integer,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  request_count integer NOT NULL DEFAULT 1,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS music_upgrade_queue_pending_idx ON music_upgrade_queue (status, next_attempt_at);

ALTER TABLE music_tracks ENABLE ROW LEVEL SECURITY;
ALTER TABLE music_masters ENABLE ROW LEVEL SECURITY;
ALTER TABLE music_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE music_upgrade_queue ENABLE ROW LEVEL SECURITY;
