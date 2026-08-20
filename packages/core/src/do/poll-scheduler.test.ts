import { describe, expect, it } from "vitest";
import {
  BACKOFF_MAX_EXPONENT,
  HOT_CADENCE_MS,
  HOT_CEILING_MS,
  IDLE_CADENCE_MS,
  WARM_CADENCE_MS,
  WARM_GRACE_MS,
  nextPollPlan,
} from "./poll-scheduler.js";

const NOW = 1_000_000_000_000;
const NO_FAILURES = { consecutiveFailures: 0 };
const NO_INTEREST = { expiresAt: null };

describe("nextPollPlan — tier selection (design-spec §4.2 ladder)", () => {
  it("is idle when interest was never registered", () => {
    const plan = nextPollPlan(NO_FAILURES, NOW, NO_INTEREST);
    expect(plan.tier).toBe("idle");
    expect(plan.cadenceMs).toBe(IDLE_CADENCE_MS);
    expect(plan.cyclesThisFiring).toBe(1);
  });

  it("is hot while the interest TTL has not yet expired", () => {
    const plan = nextPollPlan(NO_FAILURES, NOW, { expiresAt: NOW + 1 });
    expect(plan.tier).toBe("hot");
    expect(plan.cadenceMs).toBe(HOT_CADENCE_MS);
  });

  it("hot is inclusive at the boundary the instant before expiry, and expired means expired", () => {
    expect(nextPollPlan(NO_FAILURES, NOW, { expiresAt: NOW + 1 }).tier).toBe("hot");
    // now === expiresAt is no longer "not yet expired".
    expect(nextPollPlan(NO_FAILURES, NOW, { expiresAt: NOW }).tier).not.toBe("hot");
  });

  it("drops to warm immediately after interest expires", () => {
    const plan = nextPollPlan(NO_FAILURES, NOW, { expiresAt: NOW - 1 });
    expect(plan.tier).toBe("warm");
    expect(plan.cadenceMs).toBe(WARM_CADENCE_MS);
    expect(plan.cyclesThisFiring).toBe(1);
  });

  it("stays warm right up to the edge of the grace window", () => {
    const plan = nextPollPlan(NO_FAILURES, NOW, { expiresAt: NOW - WARM_GRACE_MS + 1 });
    expect(plan.tier).toBe("warm");
  });

  it("drops to idle once the warm grace window has fully elapsed", () => {
    const plan = nextPollPlan(NO_FAILURES, NOW, { expiresAt: NOW - WARM_GRACE_MS });
    expect(plan.tier).toBe("idle");
    expect(plan.cadenceMs).toBe(IDLE_CADENCE_MS);
  });

  it("an interest-free client is idle within one interval of nothing being registered — the same idle plan every time it's asked, with no hidden delay", () => {
    const plan = nextPollPlan(NO_FAILURES, NOW, NO_INTEREST);
    expect(plan.tier).toBe("idle");
    expect(plan.cadenceMs).toBe(IDLE_CADENCE_MS);
  });
});

describe("nextPollPlan — bounded cycle count (design-spec §4.1 rule 2)", () => {
  it("hot tier runs multiple cycles per firing, bounded by the ceiling", () => {
    const plan = nextPollPlan(NO_FAILURES, NOW, { expiresAt: NOW + 1 });
    expect(plan.cyclesThisFiring).toBe(Math.floor(HOT_CEILING_MS / HOT_CADENCE_MS));
    expect(plan.cyclesThisFiring).toBeGreaterThan(1);
    // The bound is real, not just "a big number" — cycles * cadence must not
    // exceed the ceiling design-spec §4.2 says S0.3 actually measured.
    expect(plan.cyclesThisFiring * plan.cadenceMs).toBeLessThanOrEqual(HOT_CEILING_MS);
  });

  it("warm and idle tiers run exactly one cycle per firing", () => {
    expect(nextPollPlan(NO_FAILURES, NOW, { expiresAt: NOW - 1 }).cyclesThisFiring).toBe(1);
    expect(nextPollPlan(NO_FAILURES, NOW, NO_INTEREST).cyclesThisFiring).toBe(1);
  });
});

describe("nextPollPlan — backoff after consecutive failures", () => {
  it("does not change cadence on the first plan with zero failures", () => {
    expect(nextPollPlan({ consecutiveFailures: 0 }, NOW, { expiresAt: NOW + 1 }).cadenceMs).toBe(HOT_CADENCE_MS);
  });

  it("doubles cadence per consecutive failure, off the current tier's base", () => {
    const hotInterest = { expiresAt: NOW + 1 };
    expect(nextPollPlan({ consecutiveFailures: 1 }, NOW, hotInterest).cadenceMs).toBe(HOT_CADENCE_MS * 2);
    expect(nextPollPlan({ consecutiveFailures: 2 }, NOW, hotInterest).cadenceMs).toBe(HOT_CADENCE_MS * 4);
    expect(nextPollPlan({ consecutiveFailures: 3 }, NOW, hotInterest).cadenceMs).toBe(HOT_CADENCE_MS * 8);
  });

  it("caps the backoff multiplier's exponent, not letting cadence grow unbounded", () => {
    const hotInterest = { expiresAt: NOW + 1 };
    const atCap = nextPollPlan({ consecutiveFailures: BACKOFF_MAX_EXPONENT }, NOW, hotInterest).cadenceMs;
    const beyondCap = nextPollPlan({ consecutiveFailures: BACKOFF_MAX_EXPONENT + 10 }, NOW, hotInterest).cadenceMs;
    expect(beyondCap).toBe(atCap);
  });

  it("never backs off past the idle cadence, however many failures", () => {
    const plan = nextPollPlan({ consecutiveFailures: 100 }, NOW, { expiresAt: NOW + 1 });
    expect(plan.cadenceMs).toBeLessThanOrEqual(IDLE_CADENCE_MS);
  });

  it("forces single-cycle-per-firing during backoff even in the hot tier — never a tight loop hammering a failing platform", () => {
    const plan = nextPollPlan({ consecutiveFailures: 1 }, NOW, { expiresAt: NOW + 1 });
    expect(plan.tier).toBe("hot");
    expect(plan.cyclesThisFiring).toBe(1);
  });

  it("backoff still respects which tier is active — a failing idle client does not suddenly poll at hot cadence", () => {
    const plan = nextPollPlan({ consecutiveFailures: 1 }, NOW, NO_INTEREST);
    expect(plan.tier).toBe("idle");
    expect(plan.cadenceMs).toBeGreaterThanOrEqual(IDLE_CADENCE_MS);
  });
});

describe("nextPollPlan — purity", () => {
  it("is deterministic: identical inputs produce identical output, no hidden state", () => {
    const a = nextPollPlan({ consecutiveFailures: 2 }, NOW, { expiresAt: NOW + 5000 });
    const b = nextPollPlan({ consecutiveFailures: 2 }, NOW, { expiresAt: NOW + 5000 });
    expect(a).toEqual(b);
  });
});
