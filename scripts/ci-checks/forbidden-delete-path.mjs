// CI check: no DELETE path on messages/contacts_cache/audit_log (T2.4, plan
// §3.5; T2.8 hoists it into a standalone module and adds the OpenAPI-level
// half). Two independent dimensions, because either one alone can miss a
// real violation the other catches:
//   1. Raw SQL shape — a DELETE/UPDATE statement string targeting one of the
//      three tables, wherever it appears in source (not just
//      packages/core/src/db/repository.ts, which is where it lives today —
//      a future file could construct SQL just as easily).
//   2. The public REST surface (contracts/openapi.yaml, C1.2) — a `delete:`
//      HTTP operation whose path isn't the one documented exception,
//      `/v1/clients/{id}` (disconnecting a gateway client — design-spec §2
//      does not cover that). This is the complementary check: (1) catches a
//      handler that deletes rows directly; (2) catches the route surface
//      itself ever exposing a DELETE verb somewhere it shouldn't, even
//      before a handler exists to implement it.
import { scanTsFiles } from "./_scan-files.mjs";

const FORBIDDEN_SQL_PATTERNS = [
  { name: "DELETE FROM messages", pattern: /DELETE\s+FROM\s+messages\b/i },
  { name: "DELETE FROM contacts_cache", pattern: /DELETE\s+FROM\s+contacts_cache\b/i },
  { name: "UPDATE audit_log", pattern: /UPDATE\s+audit_log\b/i },
  { name: "DELETE FROM audit_log", pattern: /DELETE\s+FROM\s+audit_log\b/i },
];

/** @param {string} sourceText @returns {string[]} names of forbidden statement shapes found */
export function findForbiddenSqlStatements(sourceText) {
  return FORBIDDEN_SQL_PATTERNS.filter((p) => p.pattern.test(sourceText)).map((p) => p.name);
}

/** @param {string[]} rootDirs @returns {{path: string, statements: string[]}[]} */
export function scanDirsForForbiddenSql(rootDirs) {
  // Cache each hit's statements as the predicate sees them (T2.8 review:
  // scanTsFiles only returns matching paths, not the text) — avoids reading
  // every hit file a second time just to recompute what's already known.
  const statementsByPath = new Map();
  const hitPaths = scanTsFiles(rootDirs, (text, path) => {
    const statements = findForbiddenSqlStatements(text);
    if (statements.length > 0) statementsByPath.set(path, statements);
    return statements.length > 0;
  });
  return hitPaths.map((path) => ({ path, statements: statementsByPath.get(path) }));
}

const ALLOWED_DELETE_PATHS = new Set(["/v1/clients/{id}"]);

/**
 * Parses contracts/openapi.yaml's `paths:` section for `delete:` operations
 * and returns every path with one that isn't in ALLOWED_DELETE_PATHS. Line-
 * based, same technique as the other openapi.yaml-reading checks in this
 * repo (test/error-taxonomy-drift.test.ts) — not a full YAML parser, but
 * openapi.yaml's own formatting (two-space indent, one path/method per
 * line) makes this reliable for what it needs.
 * @param {string} openapiText
 * @returns {string[]}
 */
export function findForbiddenOpenApiDeletePaths(openapiText) {
  const lines = openapiText.split("\n");
  let currentPath = null;
  const disallowed = [];
  for (const line of lines) {
    const pathMatch = /^ {2}(\/\S+):\s*$/.exec(line);
    if (pathMatch) {
      currentPath = pathMatch[1];
      continue;
    }
    // A new top-level section (e.g. "components:") ends the paths block.
    if (/^\S/.test(line)) currentPath = null;
    const deleteMatch = /^ {4}delete:\s*$/.exec(line);
    if (deleteMatch && currentPath && !ALLOWED_DELETE_PATHS.has(currentPath)) {
      disallowed.push(currentPath);
    }
  }
  return disallowed;
}
