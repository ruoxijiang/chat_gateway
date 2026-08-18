// Shared workspace-boundary rules (T2.1). Enforced structurally per CLAUDE.md §6
// and docs/design-spec.md §4/§6: the MCP Worker holds no business logic, the API
// Worker never reaches the credential-decrypt path, and Phase 0 spikes are
// throwaway artifacts no production code may depend on (plan §3.4).
//
// Path patterns are deliberately unanchored ((^|/) rather than ^) so the exact
// same rule set can be cruised both against the real workspace (paths like
// "apps/mcp/src/index.ts") and against test/fixtures/arch-violations (paths
// like "test/fixtures/arch-violations/apps/mcp/bad-domain-import.ts") without
// forking the rules the fixtures are supposed to be proving.
export const architectureRuleSet = {
  forbidden: [
    {
      name: "no-mcp-domain-logic",
      comment:
        "apps/mcp is a thin typed proxy over REST — it must not import packages/core (design-spec.md §4, CLAUDE.md §6).",
      severity: "error",
      from: { path: "(^|/)apps/mcp/" },
      to: { path: "(^|/)packages/core/" },
    },
    {
      name: "no-api-decrypt-path",
      comment:
        "Credential decrypt capability stays in the DO package, never the API Worker (CLAUDE.md §6).",
      severity: "error",
      from: { path: "(^|/)apps/api/" },
      to: { path: "(^|/)packages/core/src/crypto/decrypt\\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$" },
    },
    {
      name: "no-spikes-import",
      comment:
        "Phase 0 spikes are throwaway/exempt artifacts, never imported by production code (implementation-plan.md §3.4).",
      severity: "error",
      from: { path: "(^|/)(packages|apps|contracts|migrations)/" },
      to: { path: "(^|/)spikes/" },
    },
  ],
};
