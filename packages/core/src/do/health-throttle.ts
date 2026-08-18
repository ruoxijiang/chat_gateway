// Pure decision logic for T3.2's health write-through throttle (plan §3.2:
// this class of policy belongs at L0, fully TDD'd, injected-nothing).
//
// design-spec §13 / T3.2's "Tests first": the throttled write-through of
// health to `clients` (C1.1) fires on transition and on interval, not per
// cycle — every poll cycle updating D1 directly would defeat the point of
// alarm-driven, demand-scaled polling (§4.1/§4.2's whole cost argument).

export interface HealthWriteThroughDecision {
  /** Fire on a `status` transition (any change, in either direction) — an
   * operator watching `GET /v1/clients/{id}` must see a state change
   * promptly, not after up to one full interval of staleness. */
  statusChanged: boolean;
  /** The previous write-through timestamp, or null if this client's health
   * has never been written to D1 (always fires the first time). */
  lastWrittenAt: number | null;
  now: number;
  /** Minimum spacing between interval-triggered writes, when `statusChanged`
   * is false. */
  intervalMs: number;
}

export function shouldWriteThroughHealth(decision: HealthWriteThroughDecision): boolean {
  if (decision.statusChanged) return true;
  if (decision.lastWrittenAt === null) return true;
  return decision.now - decision.lastWrittenAt >= decision.intervalMs;
}
