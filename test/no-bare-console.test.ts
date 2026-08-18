import { describe, expect, it } from "vitest";
import { findBareConsoleUsage, scanDirs } from "../scripts/ci-checks/no-bare-console.mjs";

// T2.5 → widened in T2.8. CLAUDE.md §6: "No bare console.* in adapters or
// DOs" — every log call in those two places must go through SafeLogger
// (packages/core/src/redact/safe-logger.ts) so it's actually redacted. The
// detector itself now lives at scripts/ci-checks/no-bare-console.mjs so the
// CI pipeline and this integration test share one implementation. Scoped to
// packages/adapters + packages/core/src/do specifically (never a blanket
// packages/core/src scan) — SafeLogger's own sanctioned console call lives
// in packages/core/src/redact/, which must stay untouched by this check.

describe("findBareConsoleUsage (T2.8: inline good/bad inputs, not a fixture branch)", () => {
  const bad = [
    ['console.log("x")', "dot notation"],
    ['console.info("x")', "dot notation, info"],
    ['console["error"]("x")', "bracket notation, double-quoted"],
    ["console['warn']('x')", "bracket notation, single-quoted"],
    ["const { log } = console; log('x')", "destructured out of console"],
    ["console . log ( 'x' )", "dot notation with stray whitespace"],
  ];
  it.each(bad)("flags: %s (%s)", (snippet) => {
    expect(findBareConsoleUsage(snippet)).toBe(true);
  });

  const good = [
    ['SafeLogger.info("x")', "the sanctioned entry point"],
    ["const consoleLog = 1;", "an identifier that merely contains the word console"],
    ["", "empty file"],
  ];
  // Known, disclosed limitation, not a bug: this is a regex scan over raw
  // source text, not a parser — it cannot tell a real call from the same
  // text sitting inside a comment (e.g. "// TODO: remove this console.log
  // before merging" still flags). None of this repo's other regex-based CI
  // checks (T2.1's dependency-cruiser rules aside, which do use a real
  // parser; T2.2's hardcoded-app-id) are comment-aware either — fixing that
  // here would mean building a tokenizer for one check, out of proportion
  // with what it's for. A false positive here means over-cautious, not
  // silently missing a real leak, which is the direction this class of
  // check should err.
  it.each(good)("does not flag: %s (%s)", (snippet) => {
    expect(findBareConsoleUsage(snippet)).toBe(false);
  });
});

describe("no bare console.* in packages/adapters or packages/core/src/do", () => {
  it("real code has zero hits", () => {
    // Re-checked at test-run time — packages/adapters/* is empty until
    // T3.1's MockAdapter lands, and packages/core/src/do has only T2.1's
    // placeholder ClientSessionDO; this test keeps working once real code
    // lands in either without edits here.
    expect(scanDirs(["packages/adapters", "packages/core/src/do"])).toEqual([]);
  });

  it("the fixture is correctly flagged — the detector isn't vacuous", () => {
    const hits = scanDirs(["test/fixtures/bare-console/packages/adapters"]);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/bad\.ts$/);
  });
});
