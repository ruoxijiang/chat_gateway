-- Chat Gateway — incremental migration (C1.1)
-- Append-only per decision 0004 (docs/decisions/0004-migrations-append-only.md)
-- — migrations/0001_init.sql is frozen; this is a new file, not an edit to
-- an already-applied one.
--
-- T7.2 round-1 review (2026-08-20): bootstrapAdmin()'s "one and only admin
-- account" guarantee was enforced purely application-side (check
-- adminExists(), then INSERT) — a TOCTOU race between two concurrent
-- POST /admin/bootstrap calls. See contracts/schema.sql's own comment on
-- this index for the full reasoning.

CREATE UNIQUE INDEX idx_users_single_admin ON users(is_admin) WHERE is_admin = 1;
