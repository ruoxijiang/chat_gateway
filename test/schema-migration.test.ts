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

function migrationFiles(): string[] {
  return readdirSync("migrations")
    .filter((f) => f.endsWith(".sql"))
    .sort();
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
