import { describe, expect, it } from "vitest";
import { takeSendPermit } from "./send-rate-limiter.js";

describe("takeSendPermit", () => {
  const policy = { windowMs: 60_000, maxSends: 3 };

  it("permits the configured burst, then reports an exact retry delay", () => {
    let counters = null;
    for (let i = 0; i < 3; i++) {
      const decision = takeSendPermit(counters, policy, 10_000);
      expect(decision.allowed).toBe(true);
      counters = decision.counters;
    }
    expect(takeSendPermit(counters, policy, 10_000)).toEqual({
      allowed: false, counters: { windowStart: 0, count: 3 }, retryAfterMs: 50_000,
    });
  });

  it("starts a fresh window without carrying the previous burst forward", () => {
    expect(takeSendPermit({ windowStart: 0, count: 3 }, policy, 60_000)).toEqual({
      allowed: true, counters: { windowStart: 60_000, count: 1 },
    });
  });

  it("rejects invalid policy input instead of silently disabling protection", () => {
    expect(() => takeSendPermit(null, { windowMs: 0, maxSends: 1 }, 0)).toThrow("window");
    expect(() => takeSendPermit(null, { windowMs: 1, maxSends: 0 }, 0)).toThrow("maximum");
  });
});
