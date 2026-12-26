ALTER TABLE devices ADD COLUMN public_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_public_id ON devices(public_id) WHERE public_id IS NOT NULL;

ALTER TABLE oauth_sessions ADD COLUMN requested_device_id TEXT REFERENCES devices(id) ON DELETE CASCADE;
ALTER TABLE oauth_sessions ADD COLUMN pairing_code_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_oauth_sessions_pairing_code ON oauth_sessions(pairing_code_hash) WHERE pairing_code_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_oauth_sessions_requested_device ON oauth_sessions(requested_device_id, expires_at);

CREATE TABLE IF NOT EXISTS oauth_device_pair_limits (
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  bucket_start INTEGER NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  PRIMARY KEY (device_id, bucket_start)
);
