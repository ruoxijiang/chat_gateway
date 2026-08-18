// CI check: no hardcoded iLink-App-Id literal (T2.2, widened in review;
// T2.8 hoists it into a standalone module so the CI pipeline and
// test/wrangler-config.test.ts share one implementation instead of two
// copies that can silently drift apart).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Catches the three realistic shapes for a hardcoded header value: an
// object-literal key (`"iLink-App-Id": "bot"`), a `.set()`/tuple call
// (`.set("iLink-App-Id", "bot")`, `["iLink-App-Id", "bot"]`). [ \t]*, not
// \s*: the gap between the header name and its value is always on one line
// for all three shapes — \s* would also match newlines, risking a
// false-positive across two unrelated statements (T2.2 review round 2).
const HARDCODED_APP_ID_PATTERN = /iLink-App-Id["'`]?[ \t]*[:,][ \t]*["'`]/i;

/** @param {string} sourceText @returns {boolean} */
export function hasHardcodedAppId(sourceText) {
  return HARDCODED_APP_ID_PATTERN.test(sourceText);
}

/** @param {string[]} rootDirs @returns {string[]} */
export function scanDirs(rootDirs) {
  const hits = [];
  for (const rootDir of rootDirs) {
    if (!existsSync(rootDir)) continue;
    for (const entry of readdirSync(rootDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
      const path = join(entry.parentPath ?? entry.path, entry.name);
      if (hasHardcodedAppId(readFileSync(path, "utf8"))) hits.push(path);
    }
  }
  return hits;
}
