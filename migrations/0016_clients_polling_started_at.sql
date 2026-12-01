-- Health timestamps are written during failed polls; use a stable reconnect anchor.
ALTER TABLE clients ADD COLUMN polling_started_at INTEGER;
UPDATE clients SET polling_started_at = COALESCE(last_successful_poll_at, created_at)
WHERE status = 'connected';
