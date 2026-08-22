import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Proves the L1 (workerd/Miniflare) pool is wired end-to-end (T2.1). Real
// SSE tests replace this once §11's pairing stream lands.
describe("chat-gateway-ui pairing-events bridge", () => {
  it("rejects a stream request that does not name its client", async () => {
    const response = await SELF.fetch("https://example.com/api/pairing-events");
    expect(response.status).toBe(400);
  });
});
