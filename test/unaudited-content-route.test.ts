import { CONTENT_ROUTES_REQUIRING_AUDIT } from "@chat-gateway/contracts/auth";
import { describe, expect, it } from "vitest";
import {
  findUnauditedContentRoutes,
  hasAuditWrite,
  ROUTE_HANDLER_FILES,
} from "../scripts/ci-checks/unaudited-content-route.mjs";

// T2.4/T7.6, widened into a CI check in T2.8 (plan §3.5: "a content-returning
// route without an audit write"). listMessages is live now; the two admin
// mappings activate automatically when T8.2 adds their shared handler.

describe("hasAuditWrite (T2.8: inline good/bad inputs)", () => {
  const good = [
    'registerHandler("listMessages", async () => { await writeContentAccessAudit(env.DB, { operationId: "listMessages" }); return Response.json({}); });',
  ];
  it.each(good)("flags as audited: %s", (snippet) => {
    expect(hasAuditWrite(snippet, "listMessages")).toBe(true);
  });

  const bad = [
    'registerHandler("listMessages", () => { return Response.json({}); });',
    'registerHandler("listMessages", () => { return writeContentAccessAudit(env.DB, { operationId: "other" }); });',
    'registerHandler("listMessages", async () => { writeContentAccessAudit(env.DB, { operationId: "listMessages" }); return Response.json({}); });',
    "",
  ];
  it.each(bad)("flags as unaudited: %s", (snippet) => {
    expect(hasAuditWrite(snippet, "listMessages")).toBe(false);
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

  it("finds no implemented content route without the shared audit writer", () => {
    expect(findUnauditedContentRoutes()).toEqual([]);
  });
});
