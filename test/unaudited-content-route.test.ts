import { CONTENT_ROUTES_REQUIRING_AUDIT } from "@chat-gateway/contracts/auth";
import { describe, expect, it } from "vitest";
import {
  findUnauditedContentRoutes,
  hasAuditWrite,
  ROUTE_HANDLER_FILES,
} from "../scripts/ci-checks/unaudited-content-route.mjs";

// T2.4/T7.6, widened into a CI check in T2.8 (plan §3.5: "a content-returning
// route without an audit write"). No route handlers exist yet (Phase 4
// hasn't started) — findUnauditedContentRoutes() gracefully has nothing to
// check today (verified below), so what T2.8's own acceptance bar actually
// requires is exercised: hasAuditWrite()'s detection logic, unit-tested
// against inline good/bad inputs.

describe("hasAuditWrite (T2.8: inline good/bad inputs)", () => {
  const good = [
    'await insertAuditLogEntry(env.DB, { actor_type: "oauth_client", ... });',
    "insertAuditLogEntry(db, row)",
  ];
  it.each(good)("flags as audited: %s", (snippet) => {
    expect(hasAuditWrite(snippet)).toBe(true);
  });

  const bad = [
    "export async function listMessages() { return db.prepare('SELECT ...').all(); }",
    "// TODO: call insertAuditLogEntry here before shipping",
    "",
  ];
  it.each(bad)("flags as unaudited: %s", (snippet) => {
    expect(hasAuditWrite(snippet)).toBe(false);
  });
});

describe("route-handler coverage", () => {
  it("ROUTE_HANDLER_FILES covers exactly the operationIds C1.4 requires an audit write for", () => {
    // If C1.4 ever adds/renames a content route, this fails loudly instead
    // of the check silently under-covering it.
    expect(Object.keys(ROUTE_HANDLER_FILES).sort()).toEqual(
      Object.keys(CONTENT_ROUTES_REQUIRING_AUDIT).sort(),
    );
  });

  it("has nothing to check yet — no Phase 4 route handlers exist", () => {
    // Re-checked at test-run time (existsSync-guarded in the check module
    // itself) — starts working the moment T4.x creates a handler file at
    // one of ROUTE_HANDLER_FILES's paths, no edit needed here.
    expect(findUnauditedContentRoutes()).toEqual([]);
  });
});
