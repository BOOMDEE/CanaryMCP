export const CONTEXT_CATEGORIES = [
  "location",
  "battery",
  "usage",
  "accessibility",
  "device",
  "network",
  "storage",
] as const;

export type ContextCategory = (typeof CONTEXT_CATEGORIES)[number];

export interface Env {
  DB: D1Database;
  PAIRING_SECRET: string;
  WHITELIST?: string;
  WEBHOOK_ENCRYPTION_KEY?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  MCP_ALLOWED_ORIGINS?: string;
  VOIDNEXUS_ISSUER?: string;
  VOIDNEXUS_HEALTH_URL?: string;
  VOIDNEXUS_CLIENT_ID?: string;
  VOIDNEXUS_CLIENT_SECRET?: string;
  VOIDNEXUS_REDIRECT_URI?: string;
}

export interface DeviceRecord {
  id: string;
  label: string;
  created_at: string;
  last_seen_at: string;
  github_user_id?: string | null;
  github_login?: string | null;
}

export interface ContextRecord {
  category: ContextCategory;
  payload_json: string;
  captured_at: string;
  expires_at: string;
}

export interface WebhookRecord {
  encrypted_config: string;
  enabled: number;
  updated_at: string;
}

export interface DeviceActionRecord {
  id: string;
  device_id: string;
  action: string;
  args_json: string | null;
  result_json: string | null;
  status: "pending" | "completed" | "denied" | "failed" | "expired";
  created_at: string;
  expires_at: string;
  completed_at: string | null;
  result_consumed_at: string | null;
}
