-- Chat Gateway — incremental migration (C1.1)
-- Re-adds T4.2's clients.label correction as a real migration instead of an
-- in-place edit to the already-applied migrations/0001_init.sql (decision
-- 0004: docs/decisions/0004-migrations-append-only.md). contracts/schema.sql
-- already declares this column; this file is what makes an already-migrated
-- database (e.g. the real dev D1 database, migrated 2026-08-18 before this
-- column existed) actually match it.
--
-- Original correction note (T4.2, 2026-08-19): openapi.yaml's
-- CreateClientRequest has always accepted an optional `label` ("human label
-- for the UI, e.g. 'Alice's WeChat'"), but clients had no column to persist
-- it into. Nullable: existing/unlabelled clients have none.

ALTER TABLE clients ADD COLUMN label TEXT;
