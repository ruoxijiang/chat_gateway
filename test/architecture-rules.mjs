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
    {
      // T7.1 round-3 review (2026-08-20): before T7.1, session-provider-stub.ts
      // had no package.json exports entry, so cross-package import was
      // structurally impossible and this rule was unnecessary. T7.1 added
      // "./session-provider-stub" (needed for apps/ui's cross-package seam
      // test), which opened the boundary this file's own header comment had
      // long claimed was "enforced later by T2.1's architecture test" —
      // untrue until now. reference-pairing-stub.ts (C1.3's sibling fixture,
      // same "must never be imported by production code" claim, pre-dating
      // T7.1) had the identical gap and is covered here too.
      name: "no-stub-import",
      comment:
        "contracts/session-provider-stub.ts and contracts/reference-pairing-stub.ts are contract-local test fixtures (C1.3/C1.4 seam proofs), never production code — see each file's own header comment.",
      severity: "error",
      from: {
        path: "(^|/)(apps|packages)/",
        pathNot: "\\.test\\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$",
      },
      to: { path: "(^|/)contracts/(session-provider-stub|reference-pairing-stub)\\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$" },
    },
  ],
};
