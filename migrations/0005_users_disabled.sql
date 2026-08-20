-- Chat Gateway — incremental migration (C1.1)
-- Append-only per decision 0004 (docs/decisions/0004-migrations-append-only.md)
-- — migrations/0001_init.sql is frozen; this is a new file, not an edit to
-- an already-applied one.
--
-- T7.2, 2026-08-20: design-spec §7's admin credential paragraph promises the
-- bootstrap-created account "can be disabled if compromised" — nothing
-- recorded that state. See contracts/schema.sql's own correction comment on
-- this column for the enforcement design (checked in both authenticate()
-- and validate(), no self-service HTTP route yet).

ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1));
