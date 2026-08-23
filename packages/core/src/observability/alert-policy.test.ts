import { describe, expect, it } from "vitest";
import { evaluateAlerts } from "./alert-policy.js";
describe("T11.3 alert policy", () => {
  it.each(["client_failures", "dlq_depth", "do_duration"] as const)("fires %s with a runbook", (signal) => {
    const input = signal === "client_failures" ? { consecutiveFailures: 3, dlqDepth: 0, doDurationRatio: 0 } : signal === "dlq_depth" ? { consecutiveFailures: 0, dlqDepth: 1, doDurationRatio: 0 } : { consecutiveFailures: 0, dlqDepth: 0, doDurationRatio: 0.8 };
    expect(evaluateAlerts(input)).toEqual([expect.objectContaining({ dedupeKey: expect.any(String), signal, runbook: expect.stringContaining("docs/runbooks/alerts.md#") })]);
  });
});
