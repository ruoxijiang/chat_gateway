export type AlertSignal = "client_failures" | "dlq_depth" | "do_duration";
export interface Alert { signal: AlertSignal; runbook: string; summary: string }

/** T11.3's reviewable source for deployment alert conditions. Cloudflare
 * dashboards should mirror these predicates; tests keep the intent stable. */
export const ALERT_POLICY = {
  consecutiveFailures: 3,
  dlqDepth: 1,
  doDurationRatio: 0.8,
} as const;

export function evaluateAlerts(input: { consecutiveFailures: number; dlqDepth: number; doDurationRatio: number }): Alert[] {
  const alerts: Alert[] = [];
  if (input.consecutiveFailures >= ALERT_POLICY.consecutiveFailures) alerts.push({ signal: "client_failures", runbook: "docs/runbooks/alerts.md#client-failures", summary: "Client polling failures reached threshold." });
  if (input.dlqDepth >= ALERT_POLICY.dlqDepth) alerts.push({ signal: "dlq_depth", runbook: "docs/runbooks/alerts.md#dlq-depth", summary: "A dead-letter queue has pending work." });
  if (input.doDurationRatio >= ALERT_POLICY.doDurationRatio) alerts.push({ signal: "do_duration", runbook: "docs/runbooks/alerts.md#do-duration", summary: "Durable Object duration is trending toward budget." });
  return alerts;
}
