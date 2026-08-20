import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// T3.3 "Tests first" (L1): "a static-analysis test asserts no unbounded loop
// in the DO package (§4.1's named anti-pattern)". The anti-pattern design-
// spec §4.1 names specifically is a naive `while (true) { await
// getUpdates() }` *driving polling* inside a DO — not "any loop anywhere in
// packages/core/src/do/". `consumePairingEvents` (client-session-do.ts) also
// contains a `for (;;)` — deliberately out of scope here: it drains a
// PairingSession's own async generator until the generator itself decides
// it's done, bounded externally by the 5-minute pairing TTL (design-spec
// §11), not a loop that re-polls a platform on a timer. Scoping this check
// to `alarm()`'s own method body specifically, rather than grepping the
// whole file, is what keeps it a real assertion about §4.1's actual concern
// instead of a blunt rule that would also have to special-case
// consumePairingEvents away.
//
// Known limitation (review round 1, T3.3), not fixed here: this check only
// sees `while(true)`/`for(;;)` written literally inside `alarm()`'s own
// method body. A future refactor that moves the polling loop into a
// helper method `alarm()` calls would make this test vacuously pass even
// if that helper contained the forbidden pattern — the check is textual,
// not a real call-graph analysis. Accepted for now: `alarm()` is a single
// small method by design (this file's own third `it()` below pins the
// exact bounded-loop shape it should contain), so a helper-hiding refactor
// would be a deliberate, visible change to review, not an accidental one
// this test would need to catch silently.

const SOURCE_PATH = "packages/core/src/do/client-session-do.ts";
const ANTI_PATTERNS = [/while\s*\(\s*true\s*\)/, /for\s*\(\s*;\s*;\s*\)/];

/** Extracts `alarm()`'s method body by brace-matching from its opening
 *  signature to the balanced closing brace — good enough for one real
 *  TypeScript file with no nested template-literal braces in this region
 *  (confirmed by reading it), without pulling in a full parser for one test. */
function extractAlarmMethodBody(source: string): string {
  const signature = "async alarm(): Promise<void> {";
  const start = source.indexOf(signature);
  if (start === -1) {
    throw new Error(`${SOURCE_PATH}: could not find "${signature}" — has alarm() been renamed?`);
  }
  let depth = 0;
  let i = start + signature.length - 1; // position of the opening brace itself
  do {
    const ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    i++;
  } while (depth > 0 && i < source.length);
  if (depth !== 0) {
    throw new Error(`${SOURCE_PATH}: alarm()'s braces never balanced — extraction bug, not a real finding`);
  }
  return source.slice(start, i);
}

describe("ClientSessionDO.alarm() — no unbounded loop (design-spec §4.1 rule 1)", () => {
  it("does not contain the naive while(true)/for(;;) anti-pattern §4.1 explicitly forbids", () => {
    const source = readFileSync(SOURCE_PATH, "utf8");
    const body = extractAlarmMethodBody(source);
    for (const pattern of ANTI_PATTERNS) {
      expect(body).not.toMatch(pattern);
    }
  });

  it("the extraction itself is load-bearing — a real forbidden pattern inside the extracted body is actually caught", () => {
    const rigged = "async alarm(): Promise<void> { while (true) { doStuff(); } }";
    const body = extractAlarmMethodBody(rigged);
    expect(ANTI_PATTERNS.some((p) => p.test(body))).toBe(true);
  });

  it("runs its bounded poll loop as a plain finite for-loop over a computed cycle count", () => {
    const source = readFileSync(SOURCE_PATH, "utf8");
    const body = extractAlarmMethodBody(source);
    expect(body).toMatch(/for\s*\(\s*let cycle = 0; cycle < firingPlan\.cyclesThisFiring; cycle\+\+\s*\)/);
  });
});
