import { describe, expect, it } from "vitest";
import { shouldWriteThroughHealth } from "./health-throttle.js";

const INTERVAL = 60_000;

describe("shouldWriteThroughHealth", () => {
  it("fires on a status transition regardless of interval elapsed", () => {
    expect(
      shouldWriteThroughHealth({
        statusChanged: true,
        lastWrittenAt: Date.now(),
        now: Date.now(),
        intervalMs: INTERVAL,
      }),
    ).toBe(true);
  });

  it("fires on the very first write (lastWrittenAt null), even with no status change", () => {
    expect(
      shouldWriteThroughHealth({
        statusChanged: false,
        lastWrittenAt: null,
        now: Date.now(),
        intervalMs: INTERVAL,
      }),
    ).toBe(true);
  });

  it("does not fire mid-interval with no status change — the per-cycle case this throttle exists to suppress", () => {
    const now = 1_000_000;
    expect(
      shouldWriteThroughHealth({
        statusChanged: false,
        lastWrittenAt: now - INTERVAL / 2,
        now,
        intervalMs: INTERVAL,
      }),
    ).toBe(false);
  });

  it("fires once the interval has fully elapsed with no status change", () => {
    const now = 1_000_000;
    expect(
      shouldWriteThroughHealth({
        statusChanged: false,
        lastWrittenAt: now - INTERVAL,
        now,
        intervalMs: INTERVAL,
      }),
    ).toBe(true);
  });

  it("boundary: one ms short of the interval does not fire", () => {
    const now = 1_000_000;
    expect(
      shouldWriteThroughHealth({
        statusChanged: false,
        lastWrittenAt: now - (INTERVAL - 1),
        now,
        intervalMs: INTERVAL,
      }),
    ).toBe(false);
  });
});
