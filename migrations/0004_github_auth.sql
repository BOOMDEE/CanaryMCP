ALTER TABLE devices ADD COLUMN github_user_id TEXT;
ALTER TABLE devices ADD COLUMN github_login TEXT;

CREATE TABLE IF NOT EXISTS github_auth_sessions (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('pair', 'claim', 'mcp')),
  device_code_encrypted TEXT NOT NULL,
  device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
  device_label TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  next_poll_at TEXT NOT NULL,
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 1 AND 60),
  CHECK (
    (purpose = 'pair' AND device_id IS NULL AND device_label IS NOT NULL) OR
    (purpose IN ('claim', 'mcp') AND device_id IS NOT NULL AND device_label IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_github_auth_sessions_expiry ON github_auth_sessions(expires_at);

CREATE TABLE IF NOT EXISTS github_auth_rate_limits (
  ip_hash TEXT NOT NULL,
  bucket_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (ip_hash, bucket_start)
);

CREATE TABLE IF NOT EXISTS device_mcp_tokens (
  token_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  github_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_mcp_tokens_expiry ON device_mcp_tokens(expires_at);
