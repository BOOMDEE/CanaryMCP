ALTER TABLE oauth_sessions ADD COLUMN resource TEXT;
ALTER TABLE oauth_sessions ADD COLUMN device_approved_at TEXT;
ALTER TABLE oauth_codes ADD COLUMN resource TEXT;
-- NULL means a token issued by the pre-resource GitHub device flow. Preserve its legacy behavior.
ALTER TABLE device_mcp_tokens ADD COLUMN resource TEXT;
CREATE INDEX IF NOT EXISTS idx_oauth_sessions_poll ON oauth_sessions(id, expires_at, next_poll_at);
