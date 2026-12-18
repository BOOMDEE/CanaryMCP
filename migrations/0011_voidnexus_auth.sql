PRAGMA foreign_keys = ON;

-- Short-lived, one-use GitHub reauthentication proofs. Raw proofs and PATs are never stored.
CREATE TABLE IF NOT EXISTS github_reauth_proofs (
  token_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  github_user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_github_reauth_proofs_expiry ON github_reauth_proofs(expires_at);

-- OIDC authorization state is single-use and short-lived. The PKCE verifier is encrypted
-- with a key derived from PAIRING_SECRET; profile email/name are temporary display hints only.
CREATE TABLE IF NOT EXISTS voidnexus_auth_sessions (
  id TEXT PRIMARY KEY,
  state_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (purpose IN ('pair', 'link')),
  device_id TEXT,
  github_user_id TEXT,
  github_login TEXT,
  device_label TEXT,
  nonce TEXT NOT NULL,
  pkce_verifier_encrypted TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'authenticated', 'unlinked', 'failed')),
  oidc_subject TEXT,
  oidc_display_name TEXT,
  oidc_email TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK (
    (purpose = 'pair' AND device_id IS NULL AND device_label IS NOT NULL)
    OR (purpose = 'link' AND device_id IS NOT NULL AND github_user_id IS NOT NULL AND device_label IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_voidnexus_auth_sessions_expiry ON voidnexus_auth_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_voidnexus_auth_sessions_device ON voidnexus_auth_sessions(device_id, status);

-- Stable OIDC identity is (issuer, subject), never email. Each subject can map to one GitHub
-- numeric owner; a previously linked subject can create additional devices under that same owner.
-- The link deliberately survives deletion of its original device so owner recovery still works.
CREATE TABLE IF NOT EXISTS voidnexus_identity_links (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  github_user_id TEXT NOT NULL,
  github_login TEXT NOT NULL,
  linked_at TEXT NOT NULL,
  linked_by_device_id TEXT NOT NULL,
  PRIMARY KEY (issuer, subject)
);
CREATE INDEX IF NOT EXISTS idx_voidnexus_identity_links_owner ON voidnexus_identity_links(github_user_id);
