import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cruise, type IFlattenedRuleSet } from "dependency-cruiser";
import { beforeAll, describe, expect, it } from "vitest";
import { architectureRuleSet } from "./architecture-rules.mjs";

// architecture-rules.mjs is plain JS (deliberately — see tsconfig.json's
// "include" comment on why .mjs helpers here aren't strictly typechecked),
// so TS infers its object literal's widest shape (`severity: string`, a
// bare `to: { path: string }`) rather than the specific discriminated-union
// member dependency-cruiser's own types expect. The rule set's actual
// runtime shape is correct — proven by every test below — this cast exists
// only to bridge that inference gap, not to paper over a real mismatch.
const RULE_SET = architectureRuleSet as IFlattenedRuleSet;

// T2.1: workspace-boundary architecture tests. Run the *same* rule set
// against both the deliberately-violating fixtures (must flag exactly the
// planted violations — the red) and the real workspace source (must be
// clean — the green). See test/architecture-rules.mjs for what each rule
// enforces and why.

const RESOLVE_OPTIONS = {
  extensions: [".mjs", ".cjs", ".js", ".mts", ".cts", ".ts", ".tsx", ".jsx", ".json"],
};

async function violationsIn(dirs: string[]) {
  // Re-checked on every run, so a directory a later task creates (e.g.
  // migrations/ in T2.4) is picked up automatically without touching this file.
  const existing = dirs.filter((dir) => existsSync(dir));
  const result = await cruise(
    existing,
    {
      validate: true,
      ruleSet: RULE_SET,
      outputType: "json",
      doNotFollow: { path: "node_modules" },
      exclude: { path: "node_modules" },
    },
    RESOLVE_OPTIONS,
  );
  const output = typeof result.output === "string" ? JSON.parse(result.output) : result.output;
  return output.summary.violations as Array<{ rule: { name: string }; from: string; to: string }>;
}

function sourceTextRecursively(dir: string): string {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [sourceTextRecursively(path)] : entry.name.endsWith(".ts") ? [readFileSync(path, "utf8")] : [];
  }).join("\n");
}

describe("workspace import boundaries (fixtures — the red)", () => {
  let violations: Awaited<ReturnType<typeof violationsIn>>;

  beforeAll(async () => {
    violations = await violationsIn(["test/fixtures/arch-violations"]);
  });

  it("flags apps/api importing the decrypt path", () => {
    const hit = violations.filter((v) => v.rule.name === "no-api-decrypt-path");
    expect(hit).toHaveLength(1);
    expect(hit[0]?.from).toMatch(/apps\/api\/bad-decrypt-import\.ts$/);
  });

  it("flags apps/mcp importing domain logic", () => {
    const hit = violations.filter((v) => v.rule.name === "no-mcp-domain-logic");
    expect(hit).toHaveLength(1);
    expect(hit[0]?.from).toMatch(/apps\/mcp\/bad-domain-import\.ts$/);
  });

  it("flags production code importing a spike", () => {
    const hit = violations.filter((v) => v.rule.name === "no-spikes-import");
    expect(hit).toHaveLength(1);
    expect(hit[0]?.from).toMatch(/packages\/adapters\/mock\/bad-spike-import\.ts$/);
  });

  it("flags production code importing a contract-local stub fixture", () => {
    const hit = violations.filter((v) => v.rule.name === "no-stub-import");
    expect(hit).toHaveLength(1);
    expect(hit[0]?.from).toMatch(/apps\/api\/bad-stub-import\.ts$/);
  });

  it("plants exactly one violation per rule — no accidental extra red", () => {
    expect(violations).toHaveLength(4);
  });
});

describe("workspace import boundaries (real workspace — the green)", () => {
  it("has zero violations across the real source tree", async () => {
    // Includes apps/ui/test/session-routes.test.ts's own legitimate
    // cross-package import of OidcSessionStub from contracts/
    // session-provider-stub.ts (T7.1) — the no-stub-import rule's pathNot
    // excludes *.test.ts from its "from" side specifically so this stays
    // green rather than making the seam proof structurally impossible to
    // write.
    const violations = await violationsIn(["apps", "packages", "contracts", "migrations"]);
    expect(violations).toEqual([]);
  });

  it("keeps MCP scope-blind and limited to typed REST proxy dependencies", () => {
    const source = sourceTextRecursively("apps/mcp/src");
    // `TOOLS` carries contract metadata, including a scope annotation for
    // documentation. The Worker may register it, but must never import the
    // auth table or use scope helpers to interpret that metadata: API owns
    // all authorization decisions (design-spec.md §4/§9, CLAUDE.md §6).
    expect(source).not.toMatch(/@chat-gateway\/core|@chat-gateway\/contracts\/auth/);
    expect(source).not.toMatch(/ROUTE_SCOPE_TABLE|routeScopeEntry|scopeFor|ALL_SCOPES|scopesFromToken|getRequestGrant/);
  });
});
