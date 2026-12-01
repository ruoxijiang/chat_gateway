CREATE TABLE inbound_media_rejections (
  client_id TEXT NOT NULL REFERENCES clients(id),
  external_id TEXT NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('image', 'file', 'video', 'voice')),
  reason TEXT NOT NULL CHECK (reason = 'media_too_large'),
  detected_at INTEGER NOT NULL,
  PRIMARY KEY (client_id, external_id)
);
CREATE INDEX idx_inbound_media_rejections_detected ON inbound_media_rejections(detected_at);
