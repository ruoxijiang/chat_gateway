-- T15.11: filename is display metadata only; the opaque attachment id remains
-- the R2 key component and WeChat CDN file key. Existing rows predate names.
ALTER TABLE attachments ADD COLUMN file_name TEXT;

-- A pending row stores only a digest of the temporary bearer capability. Raw
-- bytes are uploaded separately and never enter MCP tool arguments/results.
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
