-- VoidNexus OIDC identity is intentionally separate from GitHub identity.
ALTER TABLE devices ADD COLUMN oidc_issuer TEXT;
ALTER TABLE devices ADD COLUMN oidc_subject TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_oidc_identity
  ON devices(oidc_issuer, oidc_subject)
  WHERE oidc_issuer IS NOT NULL AND oidc_subject IS NOT NULL;

ALTER TABLE oauth_sessions ADD COLUMN oidc_state_hash TEXT;
ALTER TABLE oauth_sessions ADD COLUMN oidc_nonce_hash TEXT;
ALTER TABLE oauth_sessions ADD COLUMN oidc_code_verifier_encrypted TEXT;
ALTER TABLE oauth_sessions ADD COLUMN oidc_issuer TEXT;
ALTER TABLE oauth_sessions ADD COLUMN oidc_subject TEXT;
ALTER TABLE oauth_sessions ADD COLUMN oidc_callback_consumed_at TEXT;
ALTER TABLE oauth_sessions ADD COLUMN oauth_identity_provider TEXT NOT NULL DEFAULT 'github' CHECK (oauth_identity_provider IN ('github', 'oidc'));
CREATE INDEX IF NOT EXISTS idx_oauth_sessions_oidc_state ON oauth_sessions(oidc_state_hash);

ALTER TABLE oauth_codes ADD COLUMN oidc_issuer TEXT;
ALTER TABLE oauth_codes ADD COLUMN oidc_subject TEXT;

ALTER TABLE device_mcp_tokens ADD COLUMN oidc_issuer TEXT;
ALTER TABLE device_mcp_tokens ADD COLUMN oidc_subject TEXT;
CREATE INDEX IF NOT EXISTS idx_device_mcp_tokens_oidc ON device_mcp_tokens(device_id, oidc_issuer, oidc_subject);
