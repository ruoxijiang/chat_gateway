-- T11.3: a successful alert email is remembered so a five-minute scheduled
-- monitor does not mail the same still-open condition on every run. Rows are
-- append-safe operational state, not user content; the monitor updates only
-- after Cloudflare Email Service accepts the message.
CREATE TABLE alert_deliveries (
  dedupe_key       TEXT PRIMARY KEY,
  signal           TEXT NOT NULL,
  last_sent_at     INTEGER NOT NULL,
  last_message_id  TEXT NOT NULL,
  -- An atomic, short-lived claim prevents two overlapping cron invocations
  -- from accepting the same alert email. A crash before Email Service returns
  -- leaves the claim retryable after its expiry.
  claim_token      TEXT,
  claim_expires_at INTEGER
);
