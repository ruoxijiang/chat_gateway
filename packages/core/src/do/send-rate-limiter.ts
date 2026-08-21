/**
 * T6.3's deterministic per-client limiter policy. Storage and transport
 * live in ClientSessionDO; this module is intentionally pure so boundary
 * conditions can be proven without a Worker runtime.
 *
 * The default is conservative while platform limits remain undocumented:
 * twenty attempted sends in each one-minute fixed window. A fixed window is
 * deliberate here: the owning DO makes the counter atomic, durable, and
 * trivially inspectable; a client-specific maximum can later be lowered by
 * support without changing the algorithm.
 */
export const DEFAULT_SEND_RATE_LIMIT = { windowMs: 60_000, maxSends: 20 } as const;

export interface SendRateLimitPolicy {
  windowMs: number;
  maxSends: number;
}

export interface SendRateLimitCounters {
  windowStart: number;
  count: number;
}

export type SendRateLimitDecision =
  | { allowed: true; counters: SendRateLimitCounters }
  | { allowed: false; counters: SendRateLimitCounters; retryAfterMs: number };

function windowStartAt(now: number, windowMs: number): number {
  return Math.floor(now / windowMs) * windowMs;
}

/** Consumes one send permit. `maxSends` is also the explicit burst size at
 * a window boundary; never call platform code until an allowed decision has
 * been durably written by the owning DO. */
export function takeSendPermit(
  previous: SendRateLimitCounters | null,
  policy: SendRateLimitPolicy,
  now: number,
): SendRateLimitDecision {
  if (!Number.isInteger(policy.windowMs) || policy.windowMs <= 0) throw new Error("send rate-limit window must be a positive integer");
  if (!Number.isInteger(policy.maxSends) || policy.maxSends <= 0) throw new Error("send rate-limit maximum must be a positive integer");
  const windowStart = windowStartAt(now, policy.windowMs);
  const counters = previous?.windowStart === windowStart
    ? previous
    : { windowStart, count: 0 };
  if (counters.count >= policy.maxSends) {
    return { allowed: false, counters, retryAfterMs: Math.max(1, windowStart + policy.windowMs - now) };
  }
  return { allowed: true, counters: { windowStart, count: counters.count + 1 } };
}
