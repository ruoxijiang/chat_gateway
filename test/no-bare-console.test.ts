import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// T2.5: "a lint-rule test that a bare console.log in packages/adapters fails
// the build." No ESLint setup exists in this repo yet (T2.1 through T2.5
// didn't need one) — this is the same grep-with-a-planted-fixture pattern
// test/architecture.test.ts (T2.1) and test/wrangler-config.test.ts (T2.2)
// already use, applied to this rule instead of a real ESLint config.
// CLAUDE.md §6: "No bare console.* in adapters or DOs" — every adapter log
// call must go through SafeLogger (packages/core/src/redact/safe-logger.ts)
// so it's actually redacted.

const BARE_CONSOLE_PATTERN = /\bconsole\s*\.\s*(log|info|warn|error|debug|trace)\s*\(/;

function findBareConsoleCalls(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const hits: string[] = [];
  for (const entry of readdirSync(rootDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    if (BARE_CONSOLE_PATTERN.test(readFileSync(path, "utf8"))) hits.push(path);
  }
  return hits;
}

describe("no bare console.* in packages/adapters", () => {
  it("real adapter code has zero hits", () => {
    // Re-checked at test-run time (existsSync), same as T2.1's architecture
    // fixture filter — packages/adapters/* is empty until T3.1's MockAdapter
    // lands, and this test keeps working once it does without edits here.
    expect(findBareConsoleCalls("packages/adapters")).toEqual([]);
  });

  it("the fixture is correctly flagged — the detector isn't vacuous", () => {
    const hits = findBareConsoleCalls("test/fixtures/bare-console/packages/adapters");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/bad\.ts$/);
  });
});
