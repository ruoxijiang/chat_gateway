// Shared file-walking helper for the CI check scripts (T2.8 review: the
// readdirSync + .tsx? filter + path-join sequence was duplicated verbatim
// across hardcoded-app-id.mjs, no-bare-console.mjs, and
// forbidden-delete-path.mjs). Leading underscore: not itself a CI check,
// no matching test/*.test.ts file of its own — exercised indirectly via
// every check script that imports it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
    if (!existsSync(rootDir)) continue;
    for (const entry of readdirSync(rootDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
      const path = join(entry.parentPath ?? entry.path, entry.name);
      if (predicate(readFileSync(path, "utf8"), path)) hits.push(path);
    }
  }
  return hits;
}
