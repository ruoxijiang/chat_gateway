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
