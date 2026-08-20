-- Chat Gateway — incremental migration (C1.1)
-- Append-only per decision 0004 (docs/decisions/0004-migrations-append-only.md)
-- — migrations/0001_init.sql is frozen; this is a new file, not an edit to
-- an already-applied one.
--
-- Correction note (T7.1, 2026-08-20): OQ2's ruling ("ship email+password as
-- the reference SessionProvider implementation") had nowhere to persist a
-- credential — users had no column for one. Nullable: a future IdP-only
-- user (OQ2's "second implementation") authenticates against an upstream
-- provider and never sets one.

ALTER TABLE users ADD COLUMN password_hash TEXT;
