import { describe, expect, it, vi } from "vitest";
import { SELF } from "cloudflare:test";
import { applyEdgeProtections, MAX_EDGE_REQUEST_BYTES } from "../src/edge-protection.js";

function limiter(success = true) {
  return { limit: vi.fn(async () => ({ success })) } satisfies Pick<RateLimit, "limit">;
}

describe("T8.4 edge protections", () => {
  it("leaves media bodies unread until authorization/handler intake and enforces its limit lazily", async () => {
    let reads = 0, remaining = 50 * 1024 * 1024 + 1;
    const source = new ReadableStream<Uint8Array>({ pull(c) { reads++; const size = Math.min(65536, remaining); c.enqueue(new Uint8Array(size)); remaining -= size; if (!remaining) c.close(); } }, { highWaterMark: 0 });
    const result = await applyEdgeProtections(new Request("https://example.com/v1/media/uploads/id", { method: "PUT", body: source }), { token: limiter(), ip: limiter() });
    expect(result.response).toBeNull(); expect(reads).toBe(0);
    const reader = result.request.body!.getReader();
    await expect((async () => { for (;;) { if ((await reader.read()).done) break; } })()).rejects.toThrow("50 MiB");
  });
  it("returns the standard 429 envelope and Retry-After when a bearer token reaches its edge limit", async () => {
    const token = limiter(false);
    const ip = limiter(true);
    const { response } = await applyEdgeProtections(new Request("https://example.com/v1/clients", {
      headers: { authorization: "Bearer opaque-token", "cf-connecting-ip": "198.51.100.7" },
    }), { token, ip });
    expect(response?.status).toBe(429);
    expect(response?.headers.get("retry-after")).toBe("60");
    expect(await response?.json()).toMatchObject({ error: { code: "rate_limited", details: { retry_after_ms: 60_000 } } });
    expect(token.limit).toHaveBeenCalledOnce();
    expect(ip.limit).not.toHaveBeenCalled();
  });

  it("applies the IP limit before unauthenticated traffic reaches authorization", async () => {
    const token = limiter(true);
    const ip = limiter(false);
    const { response } = await applyEdgeProtections(new Request("https://example.com/v1/clients", {
      headers: { "cf-connecting-ip": "198.51.100.8" },
    }), { token, ip });
    expect(response?.status).toBe(429);
    expect(ip.limit).toHaveBeenCalledOnce();
    expect(token.limit).not.toHaveBeenCalled();
  });

  it("allows a request through when both edge limits allow it, leaving the per-client T6.3 limiter independent", async () => {
    const token = limiter(true);
    const ip = limiter(true);
    const { response } = await applyEdgeProtections(new Request("https://example.com/v1/clients", {
      headers: { authorization: "Bearer another-token", "cf-connecting-ip": "198.51.100.9" },
    }), { token, ip });
    expect(response).toBeNull();
    expect(token.limit).toHaveBeenCalledOnce();
    expect(ip.limit).toHaveBeenCalledOnce();
  });

  it("rejects an oversized declared request before spending a rate-limit token or parsing its body", async () => {
    const token = limiter(true);
    const ip = limiter(true);
    const { response } = await applyEdgeProtections(new Request("https://example.com/v1/clients", {
      method: "POST", headers: { "content-length": String(MAX_EDGE_REQUEST_BYTES + 1) }, body: "ignored",
    }), { token, ip });
    expect(response?.status).toBe(413);
    expect(await response?.json()).toMatchObject({ error: { code: "payload_too_large" } });
    expect(token.limit).not.toHaveBeenCalled();
    expect(ip.limit).not.toHaveBeenCalled();
  });

  it("rejects an oversized headerless stream before it reaches a route parser", async () => {
    const token = limiter(true);
    const ip = limiter(true);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_EDGE_REQUEST_BYTES + 1));
        controller.close();
      },
    });
    const { response } = await applyEdgeProtections(new Request("https://example.com/v1/clients", { method: "POST", body: stream }), { token, ip });
    expect(response?.status).toBe(413);
    expect(await response?.json()).toMatchObject({ error: { code: "payload_too_large" } });
    expect(token.limit).not.toHaveBeenCalled();
    expect(ip.limit).not.toHaveBeenCalled();
  });

  it("returns a taxonomy error when the edge receives an already-aborted request", async () => {
    const controller = new AbortController();
    controller.abort(new DOMException("deadline exceeded", "TimeoutError"));
    const token = limiter(true);
    const ip = limiter(true);
    const { response } = await applyEdgeProtections(new Request("https://example.com/v1/clients", { signal: controller.signal }), { token, ip });
    expect(response?.status).toBe(500);
    expect(await response?.json()).toMatchObject({ error: { code: "internal_error" } });
    expect(token.limit).not.toHaveBeenCalled();
    expect(ip.limit).not.toHaveBeenCalled();
  });

  it("returns a taxonomy error when cancellation occurs while a limiter call is in flight", async () => {
    let begin!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const token = { limit: vi.fn(async () => { begin(); return await new Promise<{ success: boolean }>(() => undefined); }) } satisfies Pick<RateLimit, "limit">;
    const ip = limiter(true);
    const controller = new AbortController();
    const pending = applyEdgeProtections(new Request("https://example.com/v1/clients", {
      headers: { authorization: "Bearer token" }, signal: controller.signal,
    }), { token, ip });
    await started;
    controller.abort(new DOMException("deadline exceeded", "TimeoutError"));
    const { response } = await pending;
    expect(response?.status).toBe(500);
    expect(await response?.json()).toMatchObject({ error: { code: "internal_error" } });
    expect(ip.limit).not.toHaveBeenCalled();
  });

  it("converts a Rate Limit binding failure into the standard internal-error envelope", async () => {
    const token = { limit: vi.fn(async () => { throw new Error("binding unavailable"); }) } satisfies Pick<RateLimit, "limit">;
    const { response } = await applyEdgeProtections(new Request("https://example.com/v1/clients", {
      headers: { authorization: "Bearer token" },
    }), { token, ip: limiter(true) });
    expect(response?.status).toBe(500);
    expect(await response?.json()).toMatchObject({ error: { code: "internal_error" } });
  });

  it("enforces the bounded-body middleware through the Worker fetch entry point", async () => {
    const response = await SELF.fetch(new Request("https://example.com/v1/clients", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_EDGE_REQUEST_BYTES + 1));
          controller.close();
        },
      }),
    }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "payload_too_large" } });
  });
});
