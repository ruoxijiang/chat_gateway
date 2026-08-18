import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Proves the L1 (workerd/Miniflare) pool is wired end-to-end (T2.1). Real
// proxy tests replace this starting at T9.2.
describe("chat-gateway-mcp skeleton", () => {
  it("responds, unimplemented", async () => {
    const response = await SELF.fetch("https://example.com/");
    expect(response.status).toBe(501);
  });
});
