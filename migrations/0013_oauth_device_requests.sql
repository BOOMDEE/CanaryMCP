ALTER TABLE oauth_sessions ADD COLUMN pairing_code_encrypted TEXT;
ALTER TABLE oauth_sessions ADD COLUMN device_rejected_at TEXT;

CREATE INDEX IF NOT EXISTS idx_oauth_sessions_device_requests
  ON oauth_sessions(requested_device_id, expires_at, device_approved_at, device_rejected_at);

CREATE TABLE IF NOT EXISTS oauth_device_request_limits (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  bucket_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (device_id, bucket_start)
);
