import { describe, expect, it } from "vitest";
import { ALERT_POLICY, evaluateAlerts, evaluateClientPollingAlerts, pollingFailureReason } from "./alert-policy.js";
describe("T11.3 alert policy", () => {
  it.each(["client_failures", "dlq_depth", "do_duration"] as const)("fires %s with a runbook", (signal) => {
    const input = signal === "client_failures" ? { consecutiveFailures: 3, dlqDepth: 0, doDurationRatio: 0 } : signal === "dlq_depth" ? { consecutiveFailures: 0, dlqDepth: 1, doDurationRatio: 0 } : { consecutiveFailures: 0, dlqDepth: 0, doDurationRatio: 0.8 };
    expect(evaluateAlerts(input)).toEqual([expect.objectContaining({ dedupeKey: expect.any(String), signal, runbook: expect.stringContaining("docs/runbooks/alerts.md#") })]);
  });
});

describe("T15.17 polling health policy", () => {
  const now = 1_800_000_000_000;
  const base = { clientId: "client", consecutiveFailures: 0, lastErrorCode: null,
    lastSuccessfulPollAt: now, pollingStartedAt: now - 30 * 60_000, now, staleAfterMs: ALERT_POLICY.stalePollAfterMs };
  it("alerts a stopped poller even when no exceptions have been counted", () => {
    expect(evaluateClientPollingAlerts({ ...base, lastSuccessfulPollAt: now - 15 * 60_000 })).toMatchObject([{ signal: "poll_stalled" }]);
  });
  it("gives a reconnected client a fresh grace period and catches never-successful clients", () => {
    expect(evaluateClientPollingAlerts({ ...base, lastSuccessfulPollAt: null, pollingStartedAt: now - 14 * 60_000 })).toEqual([]);
    expect(evaluateClientPollingAlerts({ ...base, lastSuccessfulPollAt: null })).toMatchObject([{ signal: "poll_stalled", summary: expect.stringContaining("never") }]);
    expect(evaluateClientPollingAlerts({ ...base, lastSuccessfulPollAt: now - 60 * 60_000, pollingStartedAt: now })).toEqual([]);
  });
  it("reports the concrete size rejection with count/time but never arbitrary provider text", () => {
    const [alert] = evaluateClientPollingAlerts({ ...base, consecutiveFailures: 187, lastErrorCode: "inbound WeChat media exceeds the 10 MiB hard limit" });
    expect(alert?.signal).toBe("client_failures");
    expect(alert?.summary).toContain("187"); expect(alert?.summary).toContain("media_too_large");
    expect(alert?.summary).toContain(new Date(now).toISOString());
    expect(pollingFailureReason("-14")).toBe("session_expired");
    const unsafe = "https://cdn.example/?token=secret";
    expect(evaluateClientPollingAlerts({ ...base, consecutiveFailures: 3, lastErrorCode: unsafe })[0]?.summary).not.toContain(unsafe);
  });
  it("keeps failure and stale-poll conditions independent", () => {
    expect(evaluateClientPollingAlerts({ ...base, consecutiveFailures: 3, lastSuccessfulPollAt: null }).map(alert => alert.signal)).toEqual(["client_failures", "poll_stalled"]);
    expect(evaluateClientPollingAlerts({ ...base, lastSuccessfulPollAt: now - 5_000 })).toEqual([]);
  });
});
