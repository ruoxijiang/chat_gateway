import { existsSync } from "node:fs";
import { cruise } from "dependency-cruiser";
import { describe, expect, it } from "vitest";
import { architectureRuleSet } from "./architecture-rules.mjs";

// T2.1: workspace-boundary architecture tests. Run the *same* rule set
// against both the deliberately-violating fixtures (must flag exactly the
// planted violations — the red) and the real workspace source (must be
// clean — the green). See test/architecture-rules.mjs for what each rule
// enforces and why.

const RESOLVE_OPTIONS = {
  extensions: [".mjs", ".cjs", ".js", ".mts", ".cts", ".ts", ".tsx", ".jsx", ".json"],
};

async function violationsIn(dirs: string[]) {
  const existing = dirs.filter((dir) => existsSync(dir));
  const result = await cruise(
    existing,
    {
      validate: true,
      ruleSet: architectureRuleSet,
      outputType: "json",
      doNotFollow: { path: "node_modules" },
      exclude: { path: "node_modules" },
    },
    RESOLVE_OPTIONS,
  );
  const output = typeof result.output === "string" ? JSON.parse(result.output) : result.output;
  return output.summary.violations as Array<{ rule: { name: string }; from: string; to: string }>;
}

describe("workspace import boundaries (fixtures — the red)", () => {
  it("flags apps/api importing the decrypt path", async () => {
    const violations = await violationsIn(["test/fixtures/arch-violations"]);
    const hit = violations.filter((v) => v.rule.name === "no-api-decrypt-path");
    expect(hit).toHaveLength(1);
    expect(hit[0]?.from).toMatch(/apps\/api\/bad-decrypt-import\.ts$/);
  });

  it("flags apps/mcp importing domain logic", async () => {
    const violations = await violationsIn(["test/fixtures/arch-violations"]);
    const hit = violations.filter((v) => v.rule.name === "no-mcp-domain-logic");
    expect(hit).toHaveLength(1);
    expect(hit[0]?.from).toMatch(/apps\/mcp\/bad-domain-import\.ts$/);
  });

  it("flags production code importing a spike", async () => {
    const violations = await violationsIn(["test/fixtures/arch-violations"]);
    const hit = violations.filter((v) => v.rule.name === "no-spikes-import");
    expect(hit).toHaveLength(1);
    expect(hit[0]?.from).toMatch(/packages\/adapters\/mock\/bad-spike-import\.ts$/);
  });

  it("plants exactly one violation per rule — no accidental extra red", async () => {
    const violations = await violationsIn(["test/fixtures/arch-violations"]);
    expect(violations).toHaveLength(3);
  });
});

describe("workspace import boundaries (real workspace — the green)", () => {
  it("has zero violations across the real source tree", async () => {
    const violations = await violationsIn(["apps", "packages", "contracts", "migrations"]);
    expect(violations).toEqual([]);
  });
});
