import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ROUTE_SCOPE_TABLE } from "@chat-gateway/contracts/auth";

// T7.1 round-1 review (2026-08-20): apps/ui/src/index.ts hand-matches
// `/login`/`/logout` via plain `url.pathname === "..."` checks rather than
// routing through anything derived from contracts/auth.ts's
// ROUTE_SCOPE_TABLE — the exact "second hand-copied route list" apps/api's
// router.ts (T4.1) was built to avoid (see that file's own header comment).
// Only 2 routes today, so a full router is out of proportion, but this test
// pins the one property that actually matters: every "auth" registry entry
// this Worker is meant to host resolves through the real fetch handler
// with the expected method — so a path/method typo here, or a silent
// registry rename in contracts/auth.ts, fails CI instead of drifting
// unnoticed. T7.5 adds getConsentRequest/decideConsent to this same Worker.
//
// T7.2 added bootstrapAdmin/changePassword to the same hand-matched list —
// still only 4 routes, still under the "full router is out of proportion"
// threshold, so no change to that reasoning yet.

const UI_HOSTED_OPERATION_IDS = ["login", "logout", "bootstrapAdmin", "changePassword", "getConsentRequest", "decideConsent"] as const;

describe("route drift: apps/ui's hand-matched routes vs. contracts/auth.ts's ROUTE_SCOPE_TABLE", () => {
  for (const operationId of UI_HOSTED_OPERATION_IDS) {
    const entry = ROUTE_SCOPE_TABLE.find((e) => e.operationId === operationId);
    if (!entry) {
      throw new Error(`No ROUTE_SCOPE_TABLE entry for operationId ${operationId} — registry entry renamed/removed?`);
    }

    it(`${entry.method} ${entry.path} (${operationId}) is actually routed by apps/ui/src/index.ts, not 404`, async () => {
      const response = await SELF.fetch(`https://example.com${entry.path}`, {
        method: entry.method,
        // `/consent` deliberately redirects an unauthenticated browser to
        // the static login SPA. Inspect that route response itself rather
        // than following it to an unhandled static-test URL.
        redirect: "manual",
        headers: { "content-type": "application/json" },
        body: entry.method === "GET" ? undefined : "{}",
      });
      // A real route responds with something other than the fetch handler's
      // fallback 404 — the exact status varies by auth/CSRF outcome (this
      // test sends no credentials), but "not found" specifically would mean
      // the path/method pair silently stopped being routed.
      expect(response.status).not.toBe(404);
    });
  }

  it("routes the private MCP display-name mutation instead of falling through to static assets", async () => {
    const response = await SELF.fetch("https://example.com/api/mcp-grants/opaque/display-name", { method: "PATCH" });
    expect(response.status).not.toBe(404);
  });
});
