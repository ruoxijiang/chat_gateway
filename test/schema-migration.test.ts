import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  findForbiddenOpenApiDeletePaths,
  findForbiddenSqlStatements,
  scanDirsForForbiddenSql,
} from "../scripts/ci-checks/forbidden-delete-path.mjs";

// T2.4, corrected by decision 0004 (2026-08-20,
// docs/decisions/0004-migrations-append-only.md): this used to assert
// migrations/0001_init.sql was byte-identical to contracts/schema.sql. That
// broke the first time either file changed after a real environment had
// already applied 0001_init.sql — Wrangler tracks "applied" by filename, so
// editing an already-applied migration in place (as T4.2/T4.3 both did,
// correctly following the discipline this test enforced at the time) leaves
// the change never actually reaching a database that was migrated in the
// past. migrations/ is append-only from here on: 0001_init.sql is frozen,
// later schema changes land as new 000N_*.sql files. The property this test
// actually needs to hold — "the applied schema matches contracts/schema.sql"
// (T2.4's own "Done when") — now has to be checked by replaying the *whole*
// migration sequence, not by diffing one file.
type ColumnInfo = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };

function tableNames(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

// Sorted by name, so physical column order (which an ALTER-appended column
// necessarily changes relative to schema.sql's hand-placed position) doesn't
// register as drift. No code in this repo depends on positional column
// order (no positional `INSERT ... VALUES` — all inserts name columns), so
// this is an accepted narrowing versus the old byte-identical check.
function columnsOf(db: DatabaseSync, table: string): ColumnInfo[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as (ColumnInfo & { cid: number })[];
  return rows
    .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull, dflt_value, pk }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function namedIndexes(db: DatabaseSync): { name: string; sql: string }[] {
  const rows = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
    )
    .all() as { name: string; sql: string }[];
  return rows;
}

// PRAGMA table_info doesn't surface CHECK constraints (round-1 review,
// T3.3's L2 run, 2026-08-20: demonstrated concretely that stripping a CHECK
// clause from a table produced no difference in columnsOf's output). This
// schema's CHECK clauses can nest one level (e.g. `CHECK (is_admin IN (0,
// 1))`), so a balanced-paren scan is used rather than a `[^)]*` regex, which
// would truncate at the first inner `)`.
//
// Known limitation (round-2 review, T3.3's L2 run, 2026-08-20), not fixed
// here: the scan counts every `(`/`)` including ones inside a quoted string
// literal, so a CHECK clause containing a literal paren in a string constant
// (e.g. `CHECK (note NOT LIKE '%(deprecated)%')`) would desync the depth
// counter. No CHECK clause in contracts/schema.sql does this today (all are
// `IN (...)` over bare tokens/numbers) — accepted for now, same "textual,
// not a real parser" tradeoff as test/no-unbounded-poll-loop.test.ts's own
// documented limitation, for the same reason: adding a full SQL tokenizer
// for one drift test isn't worth it while nothing exercises the gap.
function checkClausesOf(db: DatabaseSync, table: string): string[] {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { sql: string };
  const clauses: string[] = [];
  let i = 0;
  while ((i = row.sql.indexOf("CHECK", i)) !== -1) {
    const open = row.sql.indexOf("(", i);
    if (open === -1) break;
    let depth = 0;
    let k = open;
    do {
      if (row.sql[k] === "(") depth++;
      else if (row.sql[k] === ")") depth--;
      k++;
    } while (depth > 0 && k < row.sql.length);
    clauses.push(row.sql.slice(open, k).replace(/\s+/g, " ").trim());
    i = k;
  }
  return clauses.sort();
}

// PRAGMA table_info also doesn't surface UNIQUE constraints (round-1 review:
// demonstrated stripping a table-level UNIQUE(...) produced no difference
// either). PRAGMA index_list + index_info surfaces both named indexes and
// the unnamed autoindexes SQLite creates for inline/table-level UNIQUE, so
// this is structural — it doesn't depend on an autoindex's generated name,
// unlike namedIndexes() above which only sees explicitly-named indexes.
function uniqueColumnSetsOf(db: DatabaseSync, table: string): string[] {
  const indexes = db.prepare(`PRAGMA index_list(${table})`).all() as {
    name: string;
    unique: number;
  }[];
  const sets = indexes
    .filter((idx) => idx.unique === 1)
    .map((idx) => {
      const cols = db.prepare(`PRAGMA index_info(${idx.name})`).all() as {
        name: string;
        seqno: number;
      }[];
      return cols
        .sort((a, b) => a.seqno - b.seqno)
        .map((c) => c.name)
        .join(",");
    });
  return sets.sort();
}

// Round-2 review finding: none of the checks above surface FOREIGN KEY
// clauses — a migration that silently dropped a REFERENCES constraint
// (column stays, enforcement disappears) would pass every check so far.
// PRAGMA foreign_key_list is structural (table/from-column/to-column/
// on-delete/on-update), so it doesn't depend on how the constraint was
// spelled (inline `REFERENCES` vs. a table-level `FOREIGN KEY(...)`).
function foreignKeysOf(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA foreign_key_list(${table})`).all() as {
    table: string;
    from: string;
    to: string;
    on_update: string;
    on_delete: string;
  }[];
  return rows
    .map((r) => `${r.from}->${r.table}.${r.to} update:${r.on_update} delete:${r.on_delete}`)
    .sort();
}

// Relies on lexicographic sort matching numeric order, which only holds
// because every migration filename is zero-padded to 4 digits — asserted
// here so a future non-padded or non-numeric-prefixed file in migrations/
// fails loudly instead of silently reordering the sequence.
function migrationFiles(): string[] {
  const files = readdirSync("migrations").filter((f) => f.endsWith(".sql"));
  for (const file of files) {
    expect(file).toMatch(/^\d{4}_/);
  }
  return files.sort();
}

describe("migrations/ (applied in order) matches contracts/schema.sql (C1.1 drift check)", () => {
  it("has the same tables, same columns per table, and same named indexes", () => {
    const fromContract = new DatabaseSync(":memory:");
    fromContract.exec(readFileSync("contracts/schema.sql", "utf8"));

    const fromMigrations = new DatabaseSync(":memory:");
    for (const file of migrationFiles()) {
      fromMigrations.exec(readFileSync(`migrations/${file}`, "utf8"));
    }

    expect(tableNames(fromMigrations)).toEqual(tableNames(fromContract));
    for (const table of tableNames(fromContract)) {
      expect(columnsOf(fromMigrations, table)).toEqual(columnsOf(fromContract, table));
      expect(checkClausesOf(fromMigrations, table)).toEqual(checkClausesOf(fromContract, table));
      expect(uniqueColumnSetsOf(fromMigrations, table)).toEqual(uniqueColumnSetsOf(fromContract, table));
      expect(foreignKeysOf(fromMigrations, table)).toEqual(foreignKeysOf(fromContract, table));
    }
    expect(namedIndexes(fromMigrations)).toEqual(namedIndexes(fromContract));
  });

  it("0001_init.sql is frozen — it no longer contains clients.label or messages.caption", () => {
    // Those two columns arrived after the real dev database had already
    // applied 0001_init.sql (decision 0004); they now live in 0002/0003.
    // This pins the frozen file against a future accidental re-edit, the
    // same mistake that caused the original bug.
    const frozen = readFileSync("migrations/0001_init.sql", "utf8");
    expect(frozen).not.toMatch(/^\s*label\s+TEXT/m);
    expect(frozen).not.toMatch(/^\s*caption\s+TEXT/m);
  });

  it("0016 backfills stable polling anchors for legacy connected clients only", () => {
    const db = new DatabaseSync(":memory:");
    for (const file of migrationFiles().filter(file => file !== "0016_clients_polling_started_at.sql")) {
      db.exec(readFileSync(`migrations/${file}`, "utf8"));
    }
    db.exec("INSERT INTO users (id,email,created_at,updated_at) VALUES ('u','u@example.test',1,1)");
    db.exec(`INSERT INTO clients (id,user_id,platform,status,last_successful_poll_at,created_at,updated_at) VALUES
      ('success','u','wechat','connected',100,10,200),
      ('never','u','wechat','connected',NULL,20,200),
      ('off','u','wechat','disconnected',100,30,200)`);
    db.exec(readFileSync("migrations/0016_clients_polling_started_at.sql", "utf8"));
    expect(db.prepare("SELECT id,polling_started_at FROM clients ORDER BY id").all().map(row => ({ ...row }))).toEqual([
      { id: "never", polling_started_at: 20 }, { id: "off", polling_started_at: null }, { id: "success", polling_started_at: 100 },
    ]);
    db.close();
  });

  it("0007 backfills reply targets for pre-existing direct conversations only", () => {
    const db = new DatabaseSync(":memory:");
    for (const file of migrationFiles().filter((file) => file !== "0007_conversation_reply_target.sql" && file !== "0011_wechat_direct_reply_identity.sql")) {
      db.exec(readFileSync(`migrations/${file}`, "utf8"));
    }
    // The migration is row-local; disable unrelated client FK setup so this
    // upgrade test can isolate legacy conversation rows compactly.
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`INSERT INTO conversations (id, client_id, type, external_id, context_token, display_name, participants, created_at, updated_at)
      VALUES ('direct', 'client', 'direct', 'wx-user', 'ctx', NULL, '[]', 1, 1),
             ('group', 'client', 'group', 'wx-group', 'ctx', NULL, '[]', 1, 1)`);

    db.exec(readFileSync("migrations/0007_conversation_reply_target.sql", "utf8"));
    const rows = db.prepare("SELECT id, reply_to_user_id FROM conversations ORDER BY id").all() as {
      id: string;
      reply_to_user_id: string | null;
    }[];
    expect(rows).toEqual([
      { id: "direct", reply_to_user_id: "wx-user" },
      { id: "group", reply_to_user_id: null },
    ]);
  });

  it("0011 repairs only unambiguous legacy WeChat direct conversations", () => {
    const db = new DatabaseSync(":memory:");
    for (const file of migrationFiles().filter((file) => file !== "0011_wechat_direct_reply_identity.sql")) {
      db.exec(readFileSync(`migrations/${file}`, "utf8"));
    }
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`INSERT INTO clients (id, user_id, platform, status, allow_from, created_at, updated_at)
      VALUES ('wechat-client', 'user', 'wechat', 'connected', '[]', 1, 1),
             ('other-client', 'user', 'telegram', 'connected', '[]', 1, 1)`);
    db.exec(`INSERT INTO conversations (id, client_id, type, external_id, reply_to_user_id, context_token, display_name, participants, created_at, updated_at)
      VALUES ('one', 'wechat-client', 'direct', 'legacy-bot', 'legacy-bot', 'one-context', NULL, '["peer"]', 1, 1),
             ('many', 'wechat-client', 'direct', 'legacy-bot-2', 'legacy-bot-2', 'many-context', NULL, '["a", "b"]', 1, 1),
             ('malformed', 'wechat-client', 'direct', 'legacy-bot-3', 'legacy-bot-3', 'bad-context', NULL, 'not-json', 1, 1),
             ('target', 'wechat-client', 'direct', 'already-peer', 'already-peer', 'target-context', NULL, '["already-peer"]', 1, 1),
             ('collision', 'wechat-client', 'direct', 'legacy-bot-4', 'legacy-bot-4', 'collision-context', NULL, '["already-peer"]', 1, 1),
             ('duplicate-one', 'wechat-client', 'direct', 'legacy-bot-5', 'legacy-bot-5', 'duplicate-one-context', NULL, '["duplicate-peer"]', 1, 1),
             ('duplicate-two', 'wechat-client', 'direct', 'legacy-bot-6', 'legacy-bot-6', 'duplicate-two-context', NULL, '["duplicate-peer"]', 1, 1),
             ('group', 'wechat-client', 'group', 'group-id', 'bot', 'group-context', NULL, '["peer"]', 1, 1),
             ('other-platform', 'other-client', 'direct', 'other-direct', 'other-target', 'other-context', NULL, '["x", "y"]', 1, 1)`);
    db.exec(readFileSync("migrations/0011_wechat_direct_reply_identity.sql", "utf8"));
    const rows = db.prepare("SELECT id, external_id, reply_to_user_id, context_token FROM conversations ORDER BY id").all() as {
      id: string; external_id: string; reply_to_user_id: string | null; context_token: string | null;
    }[];
    expect(rows).toEqual([
      { id: "collision", external_id: "legacy-bot-4", reply_to_user_id: null, context_token: null },
      { id: "duplicate-one", external_id: "legacy-bot-5", reply_to_user_id: null, context_token: null },
      { id: "duplicate-two", external_id: "legacy-bot-6", reply_to_user_id: null, context_token: null },
      { id: "group", external_id: "group-id", reply_to_user_id: "bot", context_token: "group-context" },
      { id: "malformed", external_id: "legacy-bot-3", reply_to_user_id: null, context_token: null },
      { id: "many", external_id: "legacy-bot-2", reply_to_user_id: null, context_token: null },
      { id: "one", external_id: "peer", reply_to_user_id: "peer", context_token: "one-context" },
      { id: "other-platform", external_id: "other-direct", reply_to_user_id: "other-target", context_token: "other-context" },
      { id: "target", external_id: "already-peer", reply_to_user_id: "already-peer", context_token: "target-context" },
    ]);
  });
});

// T2.4 → widened in T2.8 (plan §3.5's CI enforcement list: "any DELETE path
// on messages/contacts_cache/audit_log"). "The data layer exposes no delete
// for messages/contacts_cache and no update/delete for audit_log." Enforced
// structurally (no such function exists in
// packages/core/src/db/repository.ts), verified three ways: no forbidden SQL
// statement shape appears anywhere in packages/core/src (not just
// repository.ts — a future file could construct SQL just as easily), no
// forbidden function name is exported from repository.ts, and no
// unauthorized DELETE HTTP operation exists on the public REST surface
// (contracts/openapi.yaml). Belt and suspenders, not either/or — a grep
// catches a mistake TypeScript's own absence-of-a-method can't (e.g. a
// generic exec() smuggling the SQL in), and the openapi.yaml check catches
// the route surface itself ever exposing a verb it shouldn't, independent of
// whether a handler exists yet to implement it.
describe("no DELETE path on messages/contacts_cache/audit_log (findForbiddenSqlStatements)", () => {
  it.each([
    ["DELETE FROM messages WHERE id = ?", "DELETE FROM messages"],
    ["delete from messages where id = ?", "DELETE FROM messages (case-insensitive)"],
    ["DELETE FROM contacts_cache WHERE id = ?", "DELETE FROM contacts_cache"],
    ["UPDATE audit_log SET action = ? WHERE id = ?", "UPDATE audit_log"],
    ["DELETE FROM audit_log WHERE id = ?", "DELETE FROM audit_log"],
  ])("flags: %s", (sql) => {
    expect(findForbiddenSqlStatements(sql)).not.toEqual([]);
  });

  it.each([
    ["INSERT INTO messages (id) VALUES (?)", "an insert"],
    ["SELECT * FROM messages WHERE id = ?", "a select"],
    ["DELETE FROM clients WHERE id = ?", "a delete on an allowed table"],
    ["UPDATE clients SET status = ? WHERE id = ?", "an update on an allowed table"],
  ])("does not flag: %s", (sql) => {
    expect(findForbiddenSqlStatements(sql)).toEqual([]);
  });

  it("real production code has zero hits", () => {
    // Same four-directory convention as hardcoded-app-id.mjs's real-code
    // scan (test/wrangler-config.test.ts) — not just repository.ts, in case
    // a future file elsewhere constructs SQL just as easily.
    expect(
      scanDirsForForbiddenSql(["apps/api/src", "apps/mcp/src", "apps/ui/src", "packages/core/src"]),
    ).toEqual([]);
  });

  it.each([
    "deleteMessage",
    "deleteContact",
    "deleteContactsCacheRow",
    "updateAuditLogEntry",
    "deleteAuditLogEntry",
  ])("repository.ts exports no %s function", (name) => {
    const repository = readFileSync("packages/core/src/db/repository.ts", "utf8");
    expect(repository).not.toMatch(new RegExp(`export (async )?function ${name}\\b`));
  });
});

describe("no unauthorized DELETE operation on contracts/openapi.yaml's public surface", () => {
  it("the only DELETE path anywhere in openapi.yaml is /v1/clients/{id}", () => {
    const openapiText = readFileSync("contracts/openapi.yaml", "utf8");
    expect(findForbiddenOpenApiDeletePaths(openapiText)).toEqual([]);
  });

  it("the detector correctly flags a planted extra DELETE path (not vacuous)", () => {
    const withExtraDelete = `
  /v1/clients:
    get:
      operationId: listClients
  /v1/conversations/{id}/messages:
    delete:
      operationId: deleteMessages
  /v1/clients/{id}:
    delete:
      operationId: deleteClient
`;
    expect(findForbiddenOpenApiDeletePaths(withExtraDelete)).toEqual([
      "/v1/conversations/{id}/messages",
    ]);
  });
});
