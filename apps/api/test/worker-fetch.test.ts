import { describe, expect, it, vi } from "vitest";
import { workerdFetch } from "@chat-gateway/adapter-wechat";

describe("Worker-native fetch adapter seam", () => {
  it("invokes fetch with globalThis as its receiver", async () => {
    const fetchMock = vi.fn(function (this: unknown) {
      expect(this).toBe(globalThis);
      return Promise.resolve(new Response("ok"));
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(workerdFetch("https://example.test")).resolves.toBeInstanceOf(Response);
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
