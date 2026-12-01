export type AlertSignal = "client_failures" | "poll_stalled" | "inbound_media_rejected" | "dlq_depth" | "do_duration";
export interface Alert {
  /** Stable condition identity used for email deduplication. */
  dedupeKey: string;
  signal: AlertSignal;
  runbook: string;
  summary: string;
  repeatAfterMs?: number;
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
  stalePollAfterMs: 15 * 60_000,
  mediaRejectionWindowMs: 24 * 60 * 60_000,
} as const;

/** Only a bounded reason code may enter an alert, never raw upstream text. */
export function pollingFailureReason(error: string | null): string {
  if (/^inbound WeChat media exceeds the (10|50) MiB hard limit$/u.test(error ?? "")) return "media_too_large";
  if (error === "-14") return "session_expired";
  return "poll_failed";
}

export function evaluateClientPollingAlerts(input: {
  clientId: string; consecutiveFailures: number; lastErrorCode: string | null;
  lastSuccessfulPollAt: number | null; pollingStartedAt: number;
  now: number; staleAfterMs: number;
}): Alert[] {
  const lastPoll = input.lastSuccessfulPollAt === null ? "never" : new Date(input.lastSuccessfulPollAt).toISOString();
  const alerts = evaluateAlerts({ clientId: input.clientId, consecutiveFailures: input.consecutiveFailures, dlqDepth: 0, doDurationRatio: 0 });
  for (const alert of alerts) alert.summary += ` Failures: ${input.consecutiveFailures}. Reason: ${pollingFailureReason(input.lastErrorCode)}. Last successful poll: ${lastPoll}.`;
  const reference = Math.max(input.pollingStartedAt, input.lastSuccessfulPollAt ?? 0);
  if (input.now - reference >= input.staleAfterMs) alerts.push({
    dedupeKey: `poll_stalled:${input.clientId}`, signal: "poll_stalled",
    runbook: "docs/runbooks/alerts.md#stalled-polling",
    summary: `Client ${input.clientId} has no successful poll within ${input.staleAfterMs / 60_000} minutes. Last successful poll: ${lastPoll}. Failures: ${input.consecutiveFailures}. Reason: ${input.consecutiveFailures ? pollingFailureReason(input.lastErrorCode) : "no_successful_poll"}.`,
  });
  return alerts;
}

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
