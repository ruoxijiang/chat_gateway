-- Chat Gateway — incremental migration (C1.1)
-- Re-adds T4.3's messages.caption correction as a real migration instead of
-- an in-place edit to the already-applied migrations/0001_init.sql (decision
-- 0004: docs/decisions/0004-migrations-append-only.md). contracts/schema.sql
-- already declares this column; this file is what makes an already-migrated
-- database (e.g. the real dev D1 database, migrated 2026-08-18 before this
-- column existed) actually match it.
--
-- Original correction note (T4.3, 2026-08-19): AttachmentContentInput.caption
-- (openapi.yaml, sendMessage's request body) was always accepted but had
-- nowhere to persist — body is contractually "null for attachment messages",
-- so it cannot double as caption storage without contradicting that.
-- Outbound attachment messages only; NULL for text messages and for
-- attachment messages sent with no caption. Never returned over the wire
-- (Message has no caption field, additionalProperties: false) — internal to
-- the idempotency-replay check (sendMatchesReplay, apps/api).

ALTER TABLE messages ADD COLUMN caption TEXT;
