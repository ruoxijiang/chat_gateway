// Row shapes mirroring migrations/0001_init.sql / contracts/schema.sql
// (C1.1) column-for-column. Hand-maintained alongside the schema — there is
// no other generator in this repo (T2.4). D1/SQLite booleans are stored as
// INTEGER 0|1; JSON-shaped columns are stored as TEXT (schema.sql's own
// convention note) and typed here as the raw string, not the parsed shape —
// parsing is an application-layer concern, not this layer's.

export interface UserRow {
  id: string;
  email: string;
  is_admin: 0 | 1;
  /** T14.1: every persisted row has the schema default or a later incremented
   * value. Session validation compares this to the version stored in KV. */
  session_version: number;
  created_at: number;
  updated_at: number;
}

/** Insert input deliberately omits schema-generated user security state.
 * Code reading a persisted row must use UserRow and cannot accidentally treat
 * session_version as optional. */
export type NewUserRow = Omit<UserRow, "session_version">;

export type ClientStatus = "pairing" | "connected" | "disconnected" | "needs_reauth";

export interface ClientRow {
  id: string;
  user_id: string;
  platform: string;
  status: ClientStatus;
  /** Correction (T4.2, 2026-08-19): schema.sql's own correction note —
   *  CreateClientRequest.label had nowhere to persist to. */
  label: string | null;
  /** T6.3 operational override. NULL/undefined uses the gateway default. */
  send_rate_limit_per_minute?: number | null;
  credential_blob: ArrayBuffer | null;
  key_id: string | null;
  ilink_bot_id: string | null;
  ilink_user_id: string | null;
  base_url: string | null;
  get_updates_buf: string | null;
  allow_from: string; // JSON array
  last_successful_poll_at: number | null;
  consecutive_failures: number;
  last_error_code: string | null;
  health_updated_at: number | null;
  polling_started_at?: number | null;
  created_at: number;
  updated_at: number;
}

export interface ConversationRow {
  id: string;
  client_id: string;
  type: "direct" | "group";
  external_id: string;
  reply_to_user_id: string | null;
  context_token: string | null;
  display_name: string | null;
  participants: string; // JSON array
  created_at: number;
  updated_at: number;
}

export interface ContactRow {
  id: string;
  client_id: string;
  external_id: string;
  display_name: string | null;
  created_at: number;
  updated_at: number;
}

export interface AttachmentRow {
  id: string;
  client_id: string;
  r2_key: string;
  content_type: string;
  /** Present on rows read after migration 0013; optional only so historic
   * fixture inputs can omit nullable display metadata. */
  file_name?: string | null;
  size_bytes: number;
  platform_ref_blob: ArrayBuffer | null;
  key_id: string | null;
  created_at: number;
}

export type MessageDirection = "inbound" | "outbound";
export type MessageStatus = "queued" | "sent" | "delivered" | "failed";

export interface MessageRow {
  id: string;
  conversation_id: string;
  client_id: string;
  direction: MessageDirection;
  content_type: string;
  body: string | null;
  attachment_id: string | null;
  /** T4.3 addition (schema.sql's own "Correction" comment has the full
   *  reasoning) — outbound attachment messages only, internal to the
   *  idempotency-replay check, never returned over the wire. */
  caption: string | null;
  external_id: string | null;
  idempotency_key: string | null;
  sent_at: number;
  status: MessageStatus;
  failure_code: string | null;
  failure_detail: string | null;
  created_at: number;
}

export interface OAuthClientRow {
  id: string;
  name: string;
  redirect_uris: string; // JSON array
  created_at: number;
}

export interface OAuthGrantRow {
  id: string;
  oauth_client_id: string;
  user_id: string;
  session_version: number;
  scopes: string; // JSON array
  created_at: number;
  revoked_at: number | null;
}

export interface OAuthGrantClientRow {
  grant_id: string;
  client_id: string;
}

export type OAuthRevocationReason = "user_disabled" | "password_reset" | "user_request";

export interface OAuthRevocationJobRow {
  grant_id: string;
  reason: OAuthRevocationReason;
  requested_at: number;
  attempts: number;
  next_attempt_at: number;
  completed_at: number | null;
  last_error_code: string | null;
}

export interface AuditLogRow {
  id: number;
  actor_type: "admin" | "oauth_client";
  actor_id: string;
  grant_id: string | null;
  action: string;
  target_user_id: string;
  target_client_id: string | null;
  conversation_id: string | null;
  message_count: number | null;
  occurred_at: number;
}

export type AdminEventAction =
  | "user_created"
  | "user_password_reset"
  | "user_deactivated"
  | "user_reactivated"
  | "oauth_grant_revoked";

export interface AdminEventRow {
  id: string;
  actor_user_id: string;
  action: AdminEventAction;
  target_user_id: string;
  target_grant_id: string | null;
  detail: string | null;
  occurred_at: number;
}

export interface WebhookSubscriptionRow {
  id: string;
  user_id: string;
  url: string;
  secret: string;
  events: string; // JSON array
  active: 0 | 1;
  created_at: number;
}

export interface UserDisclosureAckRow {
  user_id: string;
  disclosure_key: string;
  text_version: string;
  acked_at: number;
}
