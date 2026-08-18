import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Proves the L1 (workerd/Miniflare) pool is wired end-to-end (T2.1). Real
// routing/behaviour tests replace this starting at T4.1.
describe("chat-gateway-api skeleton", () => {
  it("responds, unimplemented", async () => {
    const response = await SELF.fetch("https://example.com/");
    expect(response.status).toBe(501);
  });
});
