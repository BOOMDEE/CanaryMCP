-- Legacy Android MCP tokens remain NULL/0 and are never revoked by OAuth.
-- OAuth-issued tokens are explicitly tracked for future lifecycle operations.
ALTER TABLE device_mcp_tokens ADD COLUMN oauth_issued INTEGER NOT NULL DEFAULT 0 CHECK (oauth_issued IN (0, 1));
CREATE INDEX IF NOT EXISTS idx_device_mcp_tokens_oauth ON device_mcp_tokens(device_id, oauth_issued, expires_at);
