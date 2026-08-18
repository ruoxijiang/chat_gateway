// Shared file-walking helper for the CI check scripts (T2.8 review: the
// readdirSync + .tsx? filter + path-join sequence was duplicated verbatim
// across hardcoded-app-id.mjs, no-bare-console.mjs, and
// forbidden-delete-path.mjs). Leading underscore: not itself a CI check,
// no matching test/*.test.ts file of its own — exercised indirectly via
// every check script that imports it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// T3.1: a plain `readdirSync(dir, { recursive: true })` walks into
// node_modules too — invisible as long as no scan root had one nested
// inside it, which stopped being true the moment packages/adapters/mock
// (a real package, with a real node_modules) landed. pnpm's workspace
// symlinks then resurface every transitive dependency's own vendored .ts
// sources (e.g. contracts/node_modules' vendored yaml-ast-parser,
// @redocly/openapi-core) as if they were real source under
// packages/adapters. Pruned during descent, not filtered after the fact,
// both because it's cheaper and because it's the same technique T2.1's
// dependency-cruiser config already uses for the identical reason
// (test/architecture-rules.mjs's `doNotFollow`/`exclude: { path:
// "node_modules" }`).
const SKIP_DIR_NAMES = new Set(["node_modules", ".git"]);

/**
 * Walks rootDirs recursively, running predicate(sourceText, path) against
 * every .ts/.tsx file, and returns the paths where it returned true. The
 * path argument lets a caller that needs more than a boolean (e.g. which
 * statements matched) key its own side data without re-reading the file.
 * @param {string[]} rootDirs
 * @param {(sourceText: string, path: string) => boolean} predicate
 * @returns {string[]}
 */
export function scanTsFiles(rootDirs, predicate) {
  const hits = [];
  for (const rootDir of rootDirs) {
    walk(rootDir, hits, predicate);
  }
  return hits;
}

/** @param {string} dir @param {string[]} hits @param {(sourceText: string, path: string) => boolean} predicate */
function walk(dir, hits, predicate) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      walk(join(dir, entry.name), hits, predicate);
      continue;
    }
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const path = join(dir, entry.name);
    if (predicate(readFileSync(path, "utf8"), path)) hits.push(path);
  }
}
