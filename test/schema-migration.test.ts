import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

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

// T2.4: "the data layer exposes no delete for messages/contacts_cache and no
// update/delete for audit_log." Enforced structurally (no such function
// exists in packages/core/src/db/repository.ts — see that file), verified
// here two ways: no forbidden SQL statement shape appears anywhere in the
// module, and no forbidden function name is exported from it. Belt and
// suspenders, not either/or — a grep catches a mistake TypeScript's own
// absence-of-a-method can't (e.g. a generic exec() smuggling the SQL in).
describe("data-access layer never mutates messages/contacts_cache/audit_log", () => {
  const repository = readFileSync("packages/core/src/db/repository.ts", "utf8");

  it.each([
    ["DELETE FROM messages", /DELETE\s+FROM\s+messages/i],
    ["DELETE FROM contacts_cache", /DELETE\s+FROM\s+contacts_cache/i],
    ["UPDATE audit_log", /UPDATE\s+audit_log/i],
    ["DELETE FROM audit_log", /DELETE\s+FROM\s+audit_log/i],
  ])("contains no %s statement", (_label, pattern) => {
    expect(repository).not.toMatch(pattern);
  });

  it.each([
    "deleteMessage",
    "deleteContact",
    "deleteContactsCacheRow",
    "updateAuditLogEntry",
    "deleteAuditLogEntry",
  ])("exports no %s function", (name) => {
    expect(repository).not.toMatch(new RegExp(`export (async )?function ${name}\\b`));
  });
});
