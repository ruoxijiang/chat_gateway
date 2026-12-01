-- Chat Gateway — D1 schema (C1.1)
-- Status: FINAL, signed off rj, 2026-08-18. See docs/contracts/README.md for
-- review history. This file is the current, full, declarative schema — kept
-- up to date directly. It is NOT migrations/0001_init.sql's mirror anymore
-- (decision 0004, 2026-08-20: docs/decisions/0004-migrations-append-only.md)
-- — the applied-schema-matches-this-file property now holds across the
-- whole migrations/ directory in order, not one migration file alone.
-- Implements: design-spec.md §5, §7, §10, §12, §13.
--
-- Conventions:
--   - All IDs are TEXT (UUIDv4, generated application-side), except
--     audit_log.id (INTEGER PRIMARY KEY AUTOINCREMENT — cheap total
--     ordering for an append-only log; no other reason to prefer it).
--   - All timestamps are INTEGER, Unix epoch milliseconds (UTC).
--   - JSON-shaped columns are stored as TEXT (D1/SQLite has no native JSON
--     type); validate shape at the application layer, not in DDL.
--   - No DELETE statement anywhere in this file's intended usage touches
--     messages, contacts_cache, or audit_log (design-spec §2's non-goals /
--     append-only requirement) — enforced by CI per plan §3.5, not by SQL
--     itself (SQLite has no per-table DELETE-revoke primitive worth the
--     complexity at this scale; the CI check is the real enforcement).
--
-- D1 size note (verified against developers.cloudflare.com/d1/platform/limits/,
-- 2026-08-17): a single D1 database is capped at 10 GB (Workers Paid) / 500 MB
-- (Free); total account storage is capped at 1 TB (Paid) / 5 GB (Free).
-- Retention/archival policy is deferred (see plan's deferred-items list) —
-- this schema does not yet implement one. Revisit before `messages` or
-- `audit_log` approach a meaningful fraction of the 10 GB per-database cap;
-- WeChat's phase-1 persistence is unbounded (design-spec §6), so this is a
-- real future constraint, not a hypothetical one.

PRAGMA foreign_keys = ON;

-- ============================================================================
-- alert_deliveries — operator-facing alert delivery deduplication (T11.3)
-- ============================================================================

CREATE TABLE alert_deliveries (
  dedupe_key       TEXT PRIMARY KEY,
  signal           TEXT NOT NULL,
  last_sent_at     INTEGER NOT NULL,
  last_message_id  TEXT NOT NULL,
  claim_token      TEXT,
  claim_expires_at INTEGER
);

-- ============================================================================
-- users
-- ============================================================================

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  is_admin      INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  -- Set true exactly once, by the bootstrap flow that consumes the
  -- Wrangler-secret admin credential (design-spec §7 "Admin credential").
  -- After bootstrap, admin auth goes through the normal session/OAuth path
  -- against this row like any other user — this column is what "admin" means
  -- from that point on, not the secret itself.

  -- Correction (T7.1, 2026-08-20): OQ2's ruling ("ship email+password as the
  -- reference SessionProvider implementation") has nowhere to persist a
  -- credential — this table had no column for one. Nullable: a future
  -- IdP-only user (OQ2's "second implementation," §7.1) authenticates
  -- against an upstream provider and never sets one; NULL here means "no
  -- local password set," not "empty password" (authenticate() must reject
  -- both the same way, per contracts/auth.ts's SessionProvider doc comment
  -- on not distinguishing failure reasons). node:crypto scrypt output,
  -- self-encoding its own salt/params — no separate salt column needed
  -- (argon2 is not available in workerd, per T7.1's plan entry).
  password_hash TEXT,

  -- Correction (T7.2, 2026-08-20): design-spec §7's admin credential
  -- paragraph promises the bootstrap-created account "can be disabled if
  -- compromised," but nothing recorded that state. Enforced in BOTH
  -- KvSessionProvider.authenticate() (blocks new logins) and .validate()
  -- (kills already-live sessions immediately — the whole point of
  -- "disabled if compromised" is incident response, not just closing the
  -- door after the fact). No self-service HTTP route toggles this in T7.2
  -- — flipping it is a direct D1 write (an ops/support action, not a code
  -- deploy, which is what "none of it requiring a redeploy" actually
  -- requires); a real admin-management UI/API is future scope, not named
  -- anywhere in the plan yet.
  disabled      INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),

  -- T14.1: browser sessions carry this monotonically increasing value. Every
  -- password/security action increments it, so validate() rejects all older
  -- sessions without needing an unbounded KV key scan. The value is not a
  -- credential and is never sent to the browser.
  session_version INTEGER NOT NULL DEFAULT 1 CHECK (session_version > 0),

  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- T7.2 round-1 review (2026-08-20): bootstrapAdmin()'s "one and only admin
-- account" guarantee was enforced purely application-side (check
-- adminExists(), then INSERT) — a TOCTOU race: two concurrent
-- POST /admin/bootstrap calls with the correct secret can both observe
-- "no admin yet" before either INSERT commits, creating two admin rows.
-- Same pattern as idx_messages_client_idempotency above: a DB constraint
-- makes "has this already happened" atomic instead of an application-level
-- race. bootstrapAdmin()'s INSERT failure is folded into its existing
-- uniform-rejection catch, same as a losing "admin already exists" check.
CREATE UNIQUE INDEX idx_users_single_admin ON users(is_admin) WHERE is_admin = 1;

-- ============================================================================
-- clients — one connected platform account (design-spec §5 `Client`)
-- ============================================================================

CREATE TABLE clients (
  id                        TEXT PRIMARY KEY,
  user_id                   TEXT NOT NULL REFERENCES users(id),
  platform                  TEXT NOT NULL, -- 'wechat' | 'whatsapp' | 'telegram' (phase 2+)
  status                    TEXT NOT NULL CHECK (
                               status IN ('pairing', 'connected', 'disconnected', 'needs_reauth')
                             ),

  -- Correction (T4.2, 2026-08-19): openapi.yaml's CreateClientRequest has
  -- always accepted an optional `label` ("human label for the UI, e.g.
  -- 'Alice's WeChat'"), but this table had no column to persist it into —
  -- found implementing T4.2's createClient handler, which would otherwise
  -- have had to silently discard a field the request schema promises to
  -- accept. Nullable: existing/unlabelled clients have none.
  label                     TEXT,

  -- T6.3: NULL uses the gateway's conservative default. This is an
  -- operational per-client override, not a public API setting; see
  -- migrations/0008_clients_send_rate_limit.sql.
  send_rate_limit_per_minute INTEGER CHECK (send_rate_limit_per_minute IS NULL OR send_rate_limit_per_minute > 0),

  -- Encrypted credential blob + rotation support (design-spec §12: "add a
  -- key_id column so keys can be rotated without a data migration").
  credential_blob           BLOB,
  key_id                    TEXT,

  -- WeChat-specific session state (design-spec §5, §14). Nullable / unused
  -- for non-WeChat platforms — a phase-2 adapter may need its own nullable
  -- columns here, or a `platform_state` JSON column if the per-platform
  -- field count grows; not pre-emptively generalised now (YAGNI until a
  -- second platform is actually built, per plan §2's phase-2 write-off
  -- table already anticipating most WeChat-shaped columns get dropped for
  -- other platforms anyway).
  ilink_bot_id              TEXT,
  ilink_user_id             TEXT,
  base_url                  TEXT,
  get_updates_buf           TEXT,

  -- OQ6: N-capable allow-list (owner-only enforced at the application layer
  -- in phase 1 — no API mutates this column yet; see design-spec §15 Q6).
  allow_from                TEXT NOT NULL DEFAULT '[]', -- JSON array of platform user IDs

  -- §13 per-client health — denormalised onto this row (not DO-only)
  -- specifically so T11.1's "which clients are stuck, and since when?"
  -- is answerable in one query across all clients, not by fanning out
  -- across N per-client Durable Objects. The owning client DO is the sole
  -- writer, updating on every status transition and on a throttled
  -- interval — never on every poll cycle (that would defeat the point of
  -- alarm-driven, demand-scaled polling, design-spec §4.1/§4.2).
  last_successful_poll_at   INTEGER,
  consecutive_failures      INTEGER NOT NULL DEFAULT 0,
  last_error_code           TEXT,
  health_updated_at         INTEGER,
  -- Stable connection-transition anchor, not extended by failed polls.
  polling_started_at        INTEGER,

  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL
);

CREATE INDEX idx_clients_user_id ON clients(user_id);
CREATE INDEX idx_clients_status ON clients(status);

-- Permanent media policy rejections, recorded before inbound queue handoff.
-- No message content, credentials, CDN descriptors, or filenames are stored.
CREATE TABLE inbound_media_rejections (
  client_id TEXT NOT NULL REFERENCES clients(id),
  external_id TEXT NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('image', 'file', 'video', 'voice')),
  reason TEXT NOT NULL CHECK (reason = 'media_too_large'),
  detected_at INTEGER NOT NULL,
  PRIMARY KEY (client_id, external_id)
);
CREATE INDEX idx_inbound_media_rejections_detected ON inbound_media_rejections(detected_at);

-- ============================================================================
-- conversations — 1-1 or group thread, scoped to a client (design-spec §5)
-- ============================================================================

CREATE TABLE conversations (
  id             TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES clients(id),
  type           TEXT NOT NULL CHECK (type IN ('direct', 'group')),
  external_id    TEXT NOT NULL, -- WeChat: from_user_id (direct) or group_id (group)
  reply_to_user_id TEXT,        -- WeChat: direct from_user_id or group reply's to_user_id
  context_token  TEXT,          -- WeChat: must carry forward from the last inbound message (§14)
  display_name   TEXT,
  participants   TEXT NOT NULL DEFAULT '[]', -- JSON array of contacts_cache.external_id

  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,

  -- Idempotent upsert-on-discovery: a conversation is first observed via an
  -- inbound message (design-spec §5), never created by the gateway — this
  -- constraint is what makes "have we seen this external_id before" a
  -- single upsert rather than an application-level race.
  UNIQUE (client_id, external_id)
);

CREATE INDEX idx_conversations_client_id ON conversations(client_id);

-- ============================================================================
-- contacts_cache — read-only participant cache, scoped to a client (§5)
-- ============================================================================

CREATE TABLE contacts_cache (
  id            TEXT PRIMARY KEY,
  client_id     TEXT NOT NULL REFERENCES clients(id),
  external_id   TEXT NOT NULL, -- WeChat: the platform user ID
  display_name  TEXT,

  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,

  UNIQUE (client_id, external_id)
);

CREATE INDEX idx_contacts_cache_client_id ON contacts_cache(client_id);

-- ============================================================================
-- attachments — R2 object metadata (design-spec §5, §10)
-- ============================================================================

CREATE TABLE attachments (
  id             TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES clients(id),
  r2_key         TEXT NOT NULL, -- '{clientId}/{attachmentId}' per §10
  content_type   TEXT NOT NULL,
  -- Optional display metadata; never part of an R2 key or authorization check.
  file_name      TEXT,
  size_bytes     INTEGER NOT NULL,
  -- Platform CDN reference, if applicable (WeChat: the encrypted download
  -- param + AES key — encrypted at rest, never returned through the API in
  -- plaintext; see §12). Stored as an encrypted JSON blob, same key_id
  -- rotation scheme as clients.credential_blob.
  platform_ref_blob  BLOB,
  key_id             TEXT,

  created_at     INTEGER NOT NULL
);

CREATE INDEX idx_attachments_client_id ON attachments(client_id);

-- ============================================================================
-- media_upload_sessions — short-lived raw upload capabilities (T15.11)
-- ============================================================================

CREATE TABLE media_upload_sessions (
  id             TEXT PRIMARY KEY,
  attachment_id  TEXT NOT NULL UNIQUE,
  client_id      TEXT NOT NULL REFERENCES clients(id),
  token_digest   TEXT NOT NULL,
  content_type   TEXT NOT NULL,
  file_name      TEXT,
  size_bytes     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  claimed_at     INTEGER
);

CREATE INDEX idx_media_upload_sessions_expiry ON media_upload_sessions(expires_at);

-- ============================================================================
-- messages — design-spec §5 `Message`. No DELETE path (§2 non-goal).
-- ============================================================================

CREATE TABLE messages (
  id               TEXT PRIMARY KEY,
  conversation_id  TEXT NOT NULL REFERENCES conversations(id),
  -- Denormalised from conversations.client_id: required by both unique
  -- constraints below, and referenced directly by several Phase 3+ tasks'
  -- Tests-first sections (T3.4, T4.3/T4.4) without a join. New in v2 —
  -- v1 omitted this column while still requiring a constraint that named it,
  -- which is exactly the class of gap this contract's own review checklist
  -- (plan C1.1 "Done when" (i)) exists to catch.
  client_id        TEXT NOT NULL REFERENCES clients(id),

  direction        TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  content_type     TEXT NOT NULL, -- 'text' | 'image' | 'file' | 'video' | 'voice'
  body             TEXT,
  attachment_id    TEXT REFERENCES attachments(id),

  -- Correction (T4.3, 2026-08-19): `AttachmentContentInput.caption`
  -- (openapi.yaml, `sendMessage`'s request body) was always accepted but had
  -- nowhere to persist — `body` is contractually "null for attachment
  -- messages" (Message.body's own description), so it cannot double as
  -- caption storage without contradicting that. Found by T4.3 round-1
  -- review: without this column, a replayed `Idempotency-Key` carrying the
  -- same `attachment_id` but a *different* caption was indistinguishable
  -- from a true replay — `idempotency_key_conflict` could never fire for a
  -- caption-only difference, silently treating it as a match. Outbound
  -- attachment messages only; NULL for text messages and for attachment
  -- messages sent with no caption. Never returned over the wire (`Message`
  -- has no `caption` field, `additionalProperties: false`) — internal to
  -- the idempotency-replay check (`sendMatchesReplay`, apps/api).
  caption          TEXT,

  -- Inbound: the platform's own message ID (WeChat: message_id / msg_id).
  -- Outbound: NULL until the platform assigns one (if it ever does); the
  -- durable outbound identity is idempotency_key, not external_id.
  external_id      TEXT,

  -- Outbound only. Required on every send path (design-spec §6/§12) so
  -- Queue retries (§10) don't duplicate a send. WeChat's wire equivalent is
  -- the `client_id` field on WeixinMessage (§14 — confusingly the same word
  -- as this table's own client_id column, which is the gateway Client, not
  -- the WeChat wire field; do not conflate the two when implementing the
  -- adapter's translation layer).
  idempotency_key  TEXT,

  sent_at          INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'failed')),
  -- Terminal outbound failure only. The queue consumer writes its redacted
  -- operator diagnostic to the DLQ before this transition; this row keeps
  -- only a safe owner-visible summary, not raw provider errmsg.
  failure_code     TEXT,
  failure_detail   TEXT,

  created_at       INTEGER NOT NULL

  -- Both dedup constraints (outbound: idempotency_key, inbound:
  -- external_id, below) are declared as separate CREATE UNIQUE INDEX
  -- statements rather than table-level UNIQUE(...), even though SQLite
  -- would happily accept idempotency_key's as an inline constraint here —
  -- an inline UNIQUE(client_id, idempotency_key) would create a second,
  -- functionally identical autoindex alongside the named one below,
  -- doubling write-amplification on every insert for no benefit (NULLs are
  -- already distinct under a plain UNIQUE, so the explicit WHERE clause on
  -- the named index isn't adding uniqueness semantics the inline form
  -- lacked — it's there so DEDUP_CONSTRAINTS in wire.ts has a stable name
  -- to reference, matching the inbound constraint's treatment).
);

-- Outbound dedup (design-spec §5/§12): a retried send with the same
-- idempotency_key must not duplicate a message for the same client.
CREATE UNIQUE INDEX idx_messages_client_idempotency
  ON messages(client_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Inbound dedup (new in v2): T3.4's "exactly once" test requires this.
-- idempotency_key cannot provide it (inbound messages don't have one) —
-- external_id (the platform's own message ID) is the inbound equivalent.
CREATE UNIQUE INDEX idx_messages_client_external
  ON messages(client_id, external_id)
  WHERE external_id IS NOT NULL;

CREATE INDEX idx_messages_conversation_sent_at ON messages(conversation_id, sent_at);

-- ============================================================================
-- OAuth 2.1 authorization server (design-spec §7)
-- ============================================================================

CREATE TABLE oauth_clients (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  redirect_uris  TEXT NOT NULL, -- JSON array
  created_at     INTEGER NOT NULL
);

CREATE TABLE oauth_grants (
  id              TEXT PRIMARY KEY,
  oauth_client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  user_id         TEXT NOT NULL REFERENCES users(id),
  -- T14.2: security epoch captured at consent. A reset/deactivation bumps
  -- users.session_version and denies a concurrently minted old-epoch grant.
  session_version INTEGER NOT NULL DEFAULT 1 CHECK (session_version > 0),
  -- One of: clients:read, clients:manage, messages:read, messages:send,
  -- media:write, admin:metadata, admin:content (design-spec §7 —
  -- deliberately no combined read+send scope). A grant may carry more than one scope
  -- string; stored as a JSON array rather than one row per scope, since
  -- scopes on a single grant are never queried/joined independently of
  -- each other.
  scopes          TEXT NOT NULL, -- JSON array
  created_at      INTEGER NOT NULL,
  revoked_at      INTEGER
);

CREATE INDEX idx_oauth_grants_user_id ON oauth_grants(user_id);

-- T15.2: client-reported OAuth metadata remains globally shared in
-- oauth_clients. An optional display name belongs only to one gateway user
-- and remains available across that user's re-consent for the same client ID.
CREATE TABLE oauth_client_user_preferences (
  user_id         TEXT NOT NULL REFERENCES users(id),
  oauth_client_id TEXT NOT NULL REFERENCES oauth_clients(id),
  display_name    TEXT NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (user_id, oauth_client_id)
);

-- The §7 enumerated-Client-ID set, as a real relation — queryable and
-- individually revocable per client, not a JSON blob on oauth_grants. A
-- grant does NOT implicitly extend to clients added later (§7); adding a
-- row here is the only way a grant's reach changes.
CREATE TABLE oauth_grant_clients (
  grant_id   TEXT NOT NULL REFERENCES oauth_grants(id),
  client_id  TEXT NOT NULL REFERENCES clients(id),
  PRIMARY KEY (grant_id, client_id)
);

CREATE INDEX idx_oauth_grant_clients_client_id ON oauth_grant_clients(client_id);

-- T14.1: D1 denies a grant first, then this durable work record retries the
-- non-transactional provider-KV revocation. It deliberately references a
-- retained grant row; there is one job per revoked grant, not an ever-growing
-- stream of equivalent retries.
CREATE TABLE oauth_revocation_jobs (
  grant_id          TEXT PRIMARY KEY REFERENCES oauth_grants(id),
  reason            TEXT NOT NULL CHECK (reason IN ('user_disabled', 'password_reset', 'user_request')),
  requested_at      INTEGER NOT NULL,
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at   INTEGER NOT NULL,
  completed_at      INTEGER,
  last_error_code   TEXT
);

CREATE INDEX idx_oauth_revocation_jobs_pending
  ON oauth_revocation_jobs(completed_at, next_attempt_at);

-- ============================================================================
-- audit_log — append-only (design-spec §12). No DELETE path, no UPDATE path.
-- ============================================================================

CREATE TABLE audit_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Logs BOTH admin admin:content access AND third-party OAuth-client reads
  -- of message content (design-spec §12 — a compromised OAuth client
  -- exfiltrating one user's history is the more likely incident, not just
  -- admin activity).
  actor_type        TEXT NOT NULL CHECK (actor_type IN ('admin', 'oauth_client')),
  actor_id          TEXT NOT NULL, -- users.id (admin) or oauth_clients.id
  -- The specific grant/token instance used for this access (T7.6's "token
  -- id") — distinct from actor_id (which oauth_client), because the forensic
  -- question after a suspected leak is "which token", not just "which app".
  -- Nullable: the admin bootstrap path (§7) has no grant row to reference.
  grant_id          TEXT REFERENCES oauth_grants(id),
  action            TEXT NOT NULL, -- e.g. 'admin:content.read', 'messages:read.content'
  target_user_id    TEXT NOT NULL REFERENCES users(id),
  target_client_id  TEXT REFERENCES clients(id),
  conversation_id   TEXT REFERENCES conversations(id),
  -- Number of messages returned by this access, when the route returns a
  -- message list (T7.6, contracts/auth.ts's CONTENT_ROUTES_REQUIRING_AUDIT
  -- is the authoritative generator input for which routes write this row at
  -- all). NULL whenever the route doesn't return a message list — that
  -- includes non-audited actions, but also audited admin:content actions
  -- that return something else (e.g. adminListUserConversations, a
  -- conversation list, not a message list — Phase 1 drift check, 2026-08-18:
  -- corrected from "NULL for non-content actions," which stopped being
  -- accurate once that route was added to CONTENT_ROUTES_REQUIRING_AUDIT).
  message_count     INTEGER,
  occurred_at       INTEGER NOT NULL
);

CREATE INDEX idx_audit_log_target_user_id ON audit_log(target_user_id);
CREATE INDEX idx_audit_log_occurred_at ON audit_log(occurred_at);
CREATE INDEX idx_audit_log_grant_id ON audit_log(grant_id);

-- T14.1: account-security and OAuth-revocation actions are not content reads.
-- Keep them append-only but separate from audit_log, whose target_client_id
-- makes a user-only lifecycle record semantically wrong. `detail` is a small,
-- non-secret machine-readable reason; it must never contain credentials,
-- session IDs, token values, message content, or external platform IDs.
CREATE TABLE admin_events (
  id                TEXT PRIMARY KEY,
  actor_user_id     TEXT NOT NULL REFERENCES users(id),
  action            TEXT NOT NULL CHECK (action IN (
                       'user_created', 'user_password_reset',
                       'user_deactivated', 'user_reactivated',
                       'oauth_grant_revoked'
                     )),
  target_user_id    TEXT NOT NULL REFERENCES users(id),
  target_grant_id   TEXT REFERENCES oauth_grants(id),
  detail            TEXT,
  occurred_at       INTEGER NOT NULL
);

CREATE INDEX idx_admin_events_target_user_at
  ON admin_events(target_user_id, occurred_at);

-- ============================================================================
-- webhook_subscriptions (design-spec §10, §11 — e.g. client.needs_reauth)
-- ============================================================================

CREATE TABLE webhook_subscriptions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  url         TEXT NOT NULL,
  -- HMAC signing key for the payload (§C1.5). Plaintext, unlike
  -- clients.credential_blob / attachments.platform_ref_blob's encrypted
  -- key_id scheme — §12 doesn't cover this secret explicitly, so this
  -- isn't a spec contradiction, but it's an inconsistent posture (C1.2/C1.5
  -- review, 2026-08-17) worth an explicit decision before T2.6/T6.1, not
  -- an oversight to silently carry forward.
  secret      TEXT NOT NULL,
  events      TEXT NOT NULL DEFAULT '[]', -- JSON array, e.g. ["message.received","client.needs_reauth"]
  active      INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at  INTEGER NOT NULL
);

CREATE INDEX idx_webhook_subscriptions_user_id ON webhook_subscriptions(user_id);

-- ============================================================================
-- user_disclosure_acks — design-spec §12 risk-2 acknowledgement (new in v2)
-- ============================================================================

CREATE TABLE user_disclosure_acks (
  user_id        TEXT NOT NULL REFERENCES users(id),
  -- e.g. 'wechat_pairing_risk' — one row per distinct disclosure the user
  -- has acknowledged, not one row per user (a future disclosure gets its
  -- own disclosure_key, not a schema change).
  disclosure_key TEXT NOT NULL,
  text_version   TEXT NOT NULL, -- which version of the disclosure text was shown
  acked_at       INTEGER NOT NULL,
  PRIMARY KEY (user_id, disclosure_key)
);

-- T15.18: narrow, short-lived, one-use download capabilities. Only digests
-- persist; ownership/grant/session state is checked again before disclosure.
CREATE TABLE media_download_sessions (
  id TEXT PRIMARY KEY,
  attachment_id TEXT NOT NULL REFERENCES attachments(id),
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
  token_digest TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  claimed_at INTEGER
);
CREATE INDEX idx_media_download_expiry ON media_download_sessions(expires_at);
