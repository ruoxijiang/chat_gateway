import { env } from "cloudflare:workers";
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

  it("a real C1.2 admin metadata route reaches its registered T8.2 handler", async () => {
    // T4.2/T4.3 registered every public non-admin route for real, so this
    // now has to use a Phase 8 admin route neither has built yet instead.
    const adminId = "00000000-0000-4000-8000-000000000043";
    const now = Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO users (id, email, is_admin, created_at, updated_at) VALUES (?, ?, 1, ?, ?)")
      .bind(adminId, "smoke-admin@example.test", now, now).run();
    const response = await SELF.fetch("https://example.com/v1/admin/users", {
      headers: devAuthHeaders(adminId, [], ["admin:metadata"]),
    });
    expect(response.status).toBe(200);
  });
});
