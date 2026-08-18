import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  findForbiddenOpenApiDeletePaths,
  findForbiddenSqlStatements,
  scanDirsForForbiddenSql,
} from "../scripts/ci-checks/forbidden-delete-path.mjs";

// T2.4: migrations/0001_init.sql is derived mechanically from
// contracts/schema.sql (C1.1) — a copy, not a re-transcription. This is the
// drift test: byte-identical content is a stronger, simpler guarantee than
// re-deriving and diffing sqlite_master, and it's what "derived mechanically"
// means here (see both files' headers).
describe("migrations/0001_init.sql matches contracts/schema.sql (C1.1 drift check)", () => {
  it("is byte-identical", () => {
    const contract = readFileSync("contracts/schema.sql", "utf8");
    const migration = readFileSync("migrations/0001_init.sql", "utf8");
    expect(migration).toBe(contract);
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
