-- T14.1 — Management UX private-contract storage. The session version gives
-- user security actions a bounded, fail-closed way to invalidate every
-- browser session; D1 grant revocation is recorded before provider cleanup so
-- a provider/KV outage cannot preserve API access.
ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1
  CHECK (session_version > 0);

ALTER TABLE oauth_grants ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1
  CHECK (session_version > 0);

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
