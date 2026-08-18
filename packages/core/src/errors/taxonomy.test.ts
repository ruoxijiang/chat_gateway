import { ERROR_CODE_OWNERSHIP, type ApiErrorCode } from "@chat-gateway/contracts/auth";
import { describe, expect, it } from "vitest";
import { buildApiError, buildCapabilityUnsupportedError, ERROR_TAXONOMY } from "./taxonomy.js";

// T2.7: unit tests for the taxonomy's own generation/error-building logic.
// The cross-package check that STATUS_BY_CODE actually matches
// contracts/openapi.yaml's real per-response status usage lives at
// test/error-taxonomy-drift.test.ts (repo root) instead of here — this
// package's tsconfig scopes `types` to @cloudflare/workers-types only, whose
// ambient `URL` conflicts with node:fs/node:url's when both are in scope, so
// a file needing readFileSync belongs where that restriction doesn't apply
// (matching test/schema-migration.test.ts's already-established pattern of
// cross-package drift checks living at the repo root).

const ALL_CODES = Object.keys(ERROR_CODE_OWNERSHIP) as ApiErrorCode[];

describe("ERROR_TAXONOMY is generated from C1.4, not duplicated", () => {
  it("has exactly the 16 codes ERROR_CODE_OWNERSHIP (C1.4) declares — no more, no fewer", () => {
    expect(ALL_CODES).toHaveLength(16);
    expect(Object.keys(ERROR_TAXONOMY).sort()).toEqual([...ALL_CODES].sort());
  });

  it.each(ALL_CODES)("%s: taxonomy entry's own `code` field matches its key", (code) => {
    expect(ERROR_TAXONOMY[code].code).toBe(code);
  });

  it.each(ALL_CODES)("%s: layer/note come from ERROR_CODE_OWNERSHIP verbatim, not re-typed", (code) => {
    expect(ERROR_TAXONOMY[code].layer).toBe(ERROR_CODE_OWNERSHIP[code].layer);
    expect(ERROR_TAXONOMY[code].note).toBe(ERROR_CODE_OWNERSHIP[code].note);
  });

  it.each(ALL_CODES)("%s: has a documented HTTP status", (code) => {
    expect(typeof ERROR_TAXONOMY[code].status).toBe("number");
    expect(ERROR_TAXONOMY[code].status).toBeGreaterThanOrEqual(400);
  });
});

describe("buildApiError", () => {
  it("produces the documented status and a default message for every code", () => {
    for (const code of ALL_CODES) {
      const { status, body } = buildApiError(code);
      expect(status).toBe(ERROR_TAXONOMY[code].status);
      expect(body.error.code).toBe(code);
      expect(body.error.message.length).toBeGreaterThan(0);
    }
  });

  it("a false capability flag produces 501 with a human-readable reason (§6)", () => {
    const { status, body } = buildCapabilityUnsupportedError("typing");
    expect(status).toBe(501);
    expect(body.error.code).toBe("capability_unsupported");
    expect(body.error.message).toContain("typing");
    expect(body.error.details).toEqual({ capability: "typing" });
  });

  it("the origination error body carries the §2 prose, not just a code", () => {
    const { status, body } = buildApiError("conversation_origination_unsupported");
    expect(status).toBe(422);
    expect(body.error.code).toBe("conversation_origination_unsupported");
    // Substantive prose, not a bare restatement of the code — this is what
    // design-spec §2 means by "API consumers need to see it stated plainly."
    expect(body.error.message.length).toBeGreaterThan(80);
    expect(body.error.message.toLowerCase()).toContain("originate");
    expect(body.error.message.toLowerCase()).toContain("inbound");
  });

  it("an options.message override wins over the default", () => {
    const { body } = buildApiError("not_found", { message: "That conversation does not exist." });
    expect(body.error.message).toBe("That conversation does not exist.");
  });

  it("omits `details` entirely when none is given, rather than sending details: undefined", () => {
    const { body } = buildApiError("unauthenticated");
    expect("details" in body.error).toBe(false);
  });
});
