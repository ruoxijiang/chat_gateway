// Poll scheduler (T3.3) — the pure L0 half of design-spec §4.1/§4.2's
// alarm-driven, demand-scaled poll loop. Split out from ClientSessionDO
// deliberately (plan §3.3: "you cannot unit-test eviction... split it: a
// pure nextPollPlan(state, now, interest) plus a thin driver that only
// applies the plan") so the cadence *policy* is ordinary red-green-refactor
// TDD, with no DO, no storage, no clock mocking beyond passing `now` in.
//
// Current numbers are design-spec §4.2's two-tier correction (T15.13).
// The original T3.3/S0.3 three-tier cost evidence remains historical, not a
// measurement of the revised one-minute idle cadence.

/** design-spec §4.2 ladder: cadence while interest is active. Matches
 *  WeChat's own long-poll timeout (S0.3) — polling faster is impossible
 *  (the call blocks that long regardless), slower defeats "hot". */
export const HOT_CADENCE_MS = 35_000;

/** Bounded cycles per alarm firing while hot (design-spec §4.1 rule 2) —
 *  the one ceiling S0.3 actually measured cost/eviction behavior against. */
export const HOT_CEILING_MS = 240_000;

/** Cadence with no live interest lease. */
export const IDLE_CADENCE_MS = 60_000;

/** Preserve the old five-minute failure backoff independently of healthy idle
 * polling, which is now deliberately faster. */
export const MAX_BACKOFF_CADENCE_MS = 300_000;

/** The bounded reply window renewed by an accepted gateway/user interaction.
 * It is deliberately longer than a single hot long-poll so an ordinary human
 * reply has time to arrive, but expires without a permanent high-cadence
 * client. See design-spec §4.2, corrections T15.7 and T15.14. */
export const ACTIVE_INTERACTION_TTL_MS = 10 * 60_000;

/** `2^min(consecutiveFailures, this)` backoff multiplier cap. */
export const BACKOFF_MAX_EXPONENT = 5;

export type PollTier = "hot" | "idle";

export interface PollSchedulerState {
  /** Consecutive failed `pollOnce` cycles since the last success. Backoff
   *  input — see design-spec §4.2's "Backoff" paragraph. */
  consecutiveFailures: number;
}

export interface InterestState {
  /** Epoch ms after which this client is no longer "of interest"
   *  (design-spec §4.2). `null` = never registered. */
  expiresAt: number | null;
}

export interface PollPlan {
  tier: PollTier;
  /** ms between `pollOnce` cycles within this firing, and ms until the next
   *  alarm firing after this one's cycles complete. Already reflects
   *  backoff, if any. */
  cadenceMs: number;
  /** How many `pollOnce` cycles to run in this single alarm firing before
   *  re-arming (design-spec §4.1 rule 2's "bounded number of cycles"). */
  cyclesThisFiring: number;
}

function tierFor(now: number, interest: InterestState): PollTier {
  if (interest.expiresAt !== null && now < interest.expiresAt) return "hot";
  return "idle";
}

function baseCadenceFor(tier: PollTier): number {
  switch (tier) {
    case "hot":
      return HOT_CADENCE_MS;
    case "idle":
      return IDLE_CADENCE_MS;
  }
}

/**
 * The pure cadence decision (design-spec §4.1/§4.2). Given the current
 * failure-streak state, the current time, and the current interest
 * registration, decides which tier applies, what cadence to poll at, and
 * how many cycles to run in the alarm firing this plan is for.
 *
 * No I/O, no side effects, no `Date.now()` inside — `now` is a parameter so
 * this is trivially testable and reusable both for "what should this firing
 * do" and for "what should the *next* firing do" (the driver calls this
 * twice per alarm: once to size the current firing, once after the loop
 * — with a possibly-updated `consecutiveFailures` — to size the re-arm).
 */
export function nextPollPlan(state: PollSchedulerState, now: number, interest: InterestState): PollPlan {
  const tier = tierFor(now, interest);
  const baseCadence = baseCadenceFor(tier);

  if (state.consecutiveFailures <= 0) {
    const cyclesThisFiring = tier === "hot" ? Math.max(1, Math.floor(HOT_CEILING_MS / baseCadence)) : 1;
    return { tier, cadenceMs: baseCadence, cyclesThisFiring };
  }

  // Backoff: progressively less-frequent single pokes, never a tight
  // bounded loop hammering a failing platform within one firing.
  const exponent = Math.min(state.consecutiveFailures, BACKOFF_MAX_EXPONENT);
  const cadenceMs = Math.min(baseCadence * 2 ** exponent, MAX_BACKOFF_CADENCE_MS);
  return { tier, cadenceMs, cyclesThisFiring: 1 };
}
