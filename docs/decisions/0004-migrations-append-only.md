# 0004 — Migrations must be append-only; `0001_init.sql` cannot be edited after real deploy

- **Task**: found during T3.3's L2 characterization run against the real
  `chat-gateway-dev` Cloudflare environment; not itself a T3.3 concern —
  disclosed here per `CLAUDE.md` §4 (doc lands with/before the fix) and §5
  (a known inconsistency must not go unrecorded).
- **Implements contract**: **C1.1**.
- **Status**: decided, fix applied same commit.

## What was found

T3.3's L2 step needed `POST /v1/clients` to succeed against the real,
already-deployed `chat-gateway-api-dev` Worker. It returned HTTP 500. Cloudflare's
error body is a content-free "1101, Worker threw an uncaught exception";
`npx wrangler tail --env dev` caught the real exception:

```
Error: D1_ERROR: table clients has no column named label: SQLITE_ERROR
      at insertClient (index.js:62:3)
```

The real dev D1 database's `clients` table has no `label` column, despite
`migrations/0001_init.sql` on `main` containing one. Root cause, confirmed via
`d1_migrations` (Wrangler's own apply-tracking table) and git history:

- Wrangler's `d1_migrations` table tracks "applied" **by filename**, not by
  content hash. It records `0001_init.sql` applied at `2026-08-18 13:10:10`
  (D1 timestamps are UTC).
- Commit `8fc7d02` (T4.2, `2026-08-19T10:10:30+08:00` = `2026-08-19T02:10:30Z`
  — ~13h *after* that apply) added `clients.label` to
  `migrations/0001_init.sql` **in place**, following T2.4's documented
  discipline ("`migrations/0001_init.sql` is derived mechanically from
  `contracts/schema.sql` — a copy… drift between them is a bug", enforced by
  `test/schema-migration.test.ts` as byte-equality).
- Commit `252fc68` (T4.3, `2026-08-19T22:18:30+08:00`) did the same for
  `messages.caption`, again editing the already-applied `0001_init.sql` in
  place.
- Every `deploy-dev` CI run since has run `wrangler d1 migrations apply
  chat-gateway-dev --remote`, seen `0001_init.sql` already marked applied by
  filename, and silently skipped it — so neither column was ever actually
  added to the real database. Local/Miniflare tests never caught this because
  `applyD1Migrations` always runs against a **fresh** database per test file,
  re-applying every migration from scratch every time; the bug is only
  observable against a database that was migrated once, in the past, and then
  had its migration file edited afterward.

## The actual defect

Not T4.2 or T4.3 individually — both correctly followed the discipline T2.4
documented and `test/schema-migration.test.ts` enforced. **The discipline
itself was wrong once any real environment had migrations applied to it.**
"`migrations/0001_init.sql` is a byte-identical mirror of `contracts/schema.sql`,
kept in sync by editing it in place" only works before the first real deploy.
After that, migration files must never change once applied anywhere — the
`d1_migrations` apply-tracking model that Wrangler (and every migration tool)
uses assumes this, and T2.4 never stated the "never edit an applied file"
half of that assumption anywhere a later task would see it before hitting the
same trap `8fc7d02`/`252fc68` did.

## Decision

Migrations are append-only from here forward:

- `contracts/schema.sql` stays the current, full, declarative schema — always
  edited directly, same as before.
- `migrations/0001_init.sql` is **frozen** at its first-applied content (the
  state as of `5e66a06`, before `8fc7d02`/`252fc68`). It is never edited again.
- Each schema change after first deploy is a **new** migration file
  (`0002_*.sql`, `0003_*.sql`, …) containing only the incremental DDL
  (`ALTER TABLE … ADD COLUMN …`, etc.).
- The drift test (`test/schema-migration.test.ts`, C1.1) no longer asserts
  `migrations/0001_init.sql` is byte-identical to `contracts/schema.sql` —
  that equality is only true for a database that has never received a
  post-`0001` migration, which stops being true starting with this fix. It now
  applies the **full migration sequence in order** to a fresh in-memory
  `node:sqlite` database and asserts the resulting schema (tables + their
  columns via `PRAGMA table_info`, plus named indexes) matches a second
  database loaded directly from `contracts/schema.sql` — the same "does the
  applied schema match the contract" property T2.4's "Done when" actually
  asked for, just checked by replaying migrations instead of by diffing one
  file.

## Fix applied this commit

- `migrations/0001_init.sql`: reverted the `clients.label` and
  `messages.caption` additions, restoring it to what was actually applied to
  the real dev database on 2026-08-18.
- `migrations/0002_clients_label.sql` (new): `ALTER TABLE clients ADD COLUMN
  label TEXT;` — recreates T4.2's `8fc7d02` correction as a real migration.
- `migrations/0003_messages_caption.sql` (new): `ALTER TABLE messages ADD
  COLUMN caption TEXT;` — recreates T4.3's `252fc68` correction as a real
  migration.
- `test/schema-migration.test.ts` rewritten per the Decision above.
- `apps/api/test/db-migrations.test.ts`'s idempotency assertion updated to
  expect all three migration filenames in `d1_migrations`.

## Next step (not part of this commit)

The real `chat-gateway-dev` D1 database still has neither column as of this
commit — file changes alone don't reach a live database. To unblock without
waiting on the next CI `deploy-dev` run, `wrangler d1 migrations apply
chat-gateway-dev --remote --env dev` (from `apps/api`) needs to be run once,
by hand, and the result verified against `d1_migrations` directly (not just
trusted from the command's own exit code). Recorded here as a TODO rather
than a completed fact so this doc can't be misread later as "already fixed
live" when it wasn't yet at commit time — round-1 review of this exact
commit flagged an earlier draft of this section for doing precisely that.

## Consequence for staging/prod

Neither has ever had migrations applied (only `deploy-dev` auto-applies
today; staging/prod promotion is manual and not yet built — `CLAUDE.md`
Standing invariants). Applying `0001` → `0002` → `0003` in order to either,
whenever that first happens, produces the correct current schema with no
drift — this bug only bit an environment that was migrated once *before* the
now-frozen `0001_init.sql` was edited a second and third time. No further
action needed there, but the discipline above (append-only from first real
deploy) applies identically once they exist.
