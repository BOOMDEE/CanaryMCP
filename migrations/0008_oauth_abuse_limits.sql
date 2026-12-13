PRAGMA foreign_keys = ON;

-- Hashes are supplied by the Worker; the raw client IP is never stored.
CREATE TABLE IF NOT EXISTS oauth_rate_limits (
  ip_hash TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('register', 'authorize', 'poll')),
  bucket_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (ip_hash, action, bucket_start)
);

ALTER TABLE oauth_sessions ADD COLUMN ip_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_oauth_sessions_ip_expiry ON oauth_sessions(ip_hash, expires_at);
CREATE INDEX IF NOT EXISTS idx_oauth_rate_limits_cleanup ON oauth_rate_limits(bucket_start);

-- Keep dynamically registered clients bounded. NULL is retained for clients created
-- before this column existed; cleanup falls back to created_at for those rows.
ALTER TABLE oauth_clients ADD COLUMN last_used_at TEXT;
CREATE INDEX IF NOT EXISTS idx_oauth_clients_last_used ON oauth_clients(last_used_at, created_at);
