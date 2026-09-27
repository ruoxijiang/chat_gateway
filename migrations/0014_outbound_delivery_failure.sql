-- A terminal outbound failure must be visible on the message itself, not
-- solely in the operator-only outbound DLQ. NULL on inbound, queued, and sent
-- messages. Detail is redacted and bounded before persistence.
ALTER TABLE messages ADD COLUMN failure_code TEXT;
ALTER TABLE messages ADD COLUMN failure_detail TEXT;
