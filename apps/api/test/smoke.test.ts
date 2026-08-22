import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { testOAuthHeaders as devAuthHeaders } from "./helpers/test-oauth-headers.js";

// Proves the L1 (workerd/Miniflare) pool is wired end-to-end through the real
// `fetch()` entry point (T2.1), now via T4.1's router — router.test.ts covers
// routing/DO-addressing/validation behaviour in depth; this file only proves
// the Worker's exported `fetch()` actually reaches it.
describe("chat-gateway-api skeleton", () => {
  it("an unrouted path is a 404, not a silent pass-through", async () => {
    const response = await SELF.fetch("https://example.com/");
    expect(response.status).toBe(404);
  });

  it("a real C1.2 route reaches the router and 501s (no handler registered anywhere yet — T8.2's job)", async () => {
    // T4.2/T4.3 registered every public non-admin route for real, so this
    // now has to use a Phase 8 admin route neither has built yet instead.
    const response = await SELF.fetch("https://example.com/v1/admin/users", {
      headers: devAuthHeaders("smoke-admin", [], ["admin:metadata"]),
    });
    expect(response.status).toBe(501);
  });
});
