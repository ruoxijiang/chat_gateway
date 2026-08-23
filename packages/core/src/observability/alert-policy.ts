export type AlertSignal = "client_failures" | "dlq_depth" | "do_duration";
export interface Alert {
  /** Stable condition identity used for email deduplication. */
  dedupeKey: string;
  signal: AlertSignal;
  runbook: string;
  summary: string;
}

export interface AlertInput {
  consecutiveFailures: number;
  dlqDepth: number;
  doDurationRatio: number;
  clientId?: string;
  dlqName?: string;
}

/** T11.3's reviewable source for deployment alert conditions. Cloudflare
 * dashboards should mirror these predicates; tests keep the intent stable. */
export const ALERT_POLICY = {
  consecutiveFailures: 3,
  dlqDepth: 1,
  doDurationRatio: 0.8,
} as const;

export function evaluateAlerts(input: AlertInput): Alert[] {
  const alerts: Alert[] = [];
  if (input.consecutiveFailures >= ALERT_POLICY.consecutiveFailures) alerts.push({
    dedupeKey: `client_failures:${input.clientId ?? "unknown"}`,
    signal: "client_failures",
    runbook: "docs/runbooks/alerts.md#client-failures",
    summary: `Client polling failures reached threshold${input.clientId ? ` (${input.clientId}).` : "."}`,
  });
  if (input.dlqDepth >= ALERT_POLICY.dlqDepth) alerts.push({
    dedupeKey: `dlq_depth:${input.dlqName ?? "unknown"}`,
    signal: "dlq_depth",
    runbook: "docs/runbooks/alerts.md#dlq-depth",
    summary: `${input.dlqName ?? "A dead-letter queue"} has ${input.dlqDepth} pending message${input.dlqDepth === 1 ? "" : "s"}.`,
  });
  if (input.doDurationRatio >= ALERT_POLICY.doDurationRatio) alerts.push({
    dedupeKey: `do_duration:${input.clientId ?? "namespace"}`,
    signal: "do_duration",
    runbook: "docs/runbooks/alerts.md#do-duration",
    summary: `Durable Object duration is trending toward budget${input.clientId ? ` (${input.clientId}).` : "."}`,
  });
  return alerts;
}
