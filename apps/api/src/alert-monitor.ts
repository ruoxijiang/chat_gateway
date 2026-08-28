import { ALERT_POLICY, evaluateAlerts, type Alert, type AlertSignal } from "@chat-gateway/core";
import { SafeLogger } from "@chat-gateway/core/redact";

const ALERT_DEDUP_WINDOW_MS = 6 * 60 * 60_000;
const ALERT_CLAIM_WINDOW_MS = 5 * 60_000;
const DO_MONTHLY_BUDGET_GB_SECONDS = 332_000;
const HOUR_MS = 60 * 60_000;
const DLQ_PREFIXES = ["inbound-dlq", "outbound-dlq", "client-events-dlq"] as const;

export interface AlertMonitorEnv {
  DB: D1Database;
  ALERT_EMAIL: Pick<SendEmail, "send">;
  ALERT_FROM: string;
  ALERT_TO: string;
  ALERT_ENVIRONMENT: string;
  ALERT_METRICS_DATASET: string;
  /** Set exactly to "false" to suppress only DLQ-depth email alerts. */
  ALERT_DLQ_DEPTH_ENABLED?: string;
  /** The account ID is config; only the token is a Wrangler secret. */
  ALERT_METRICS_ACCOUNT_ID?: string;
  /** Wrangler secret, intentionally absent from generated types. */
  ALERT_METRICS_API_TOKEN?: string;
}

export interface AlertMetricSource {
  dlqDepths(): Promise<Array<{ name: string; depth: number }>>;
  /** Total per-client alarm-handler wall time over the preceding hour. */
  doDurationMs(): Promise<Array<{ clientId: string; durationMs: number }>>;
}

interface CloudflareListQueuesResponse {
  success: boolean;
  result?: Array<{ queue_id?: string; queue_name?: string }>;
  result_info?: { page?: number; total_pages?: number };
}

interface CloudflareQueueMetricsResponse {
  success: boolean;
  result?: { backlog_count?: number };
}

interface AnalyticsResponse {
  data?: Array<{ client_id?: string; duration_ms?: number }>;
}

function analyticsDatasetIdentifier(dataset: string): string {
  // Analytics Engine accepts an unquoted table identifier. Keep the deployment
  // value within that grammar rather than emitting unsupported backtick quotes.
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dataset)) {
    throw new Error("ALERT_METRICS_DATASET must be an Analytics Engine identifier");
  }
  return dataset;
}

function requireMetricsConfig(env: AlertMonitorEnv): { accountId: string; token: string } | undefined {
  if (!env.ALERT_METRICS_ACCOUNT_ID || !env.ALERT_METRICS_API_TOKEN) {
    SafeLogger.info("Alert monitor: external metrics disabled until its account ID and API-token secret are configured", {
      event: "alert_metrics_not_configured",
    });
    return undefined;
  }
  return { accountId: env.ALERT_METRICS_ACCOUNT_ID, token: env.ALERT_METRICS_API_TOKEN };
}

/** Cloudflare's Queue metrics endpoint is point-in-time and reports exactly
 * the signal required here: unacknowledged messages currently in each DLQ.
 * Queue IDs are resolved by name at runtime so the deployment config need not
 * duplicate provider-generated resource IDs. */
export function cloudflareMetricSource(
  env: AlertMonitorEnv,
  fetchImpl: typeof fetch = fetch,
): AlertMetricSource | undefined {
  const config = requireMetricsConfig(env);
  if (!config) return undefined;
  const base = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}`;
  const headers = { authorization: `Bearer ${config.token}` };

  return {
    async dlqDepths() {
      const queues: Array<{ queue_id?: string; queue_name?: string }> = [];
      // Queue list responses are paginated. Discovering by name avoids
      // duplicating generated queue IDs in config, but must cover every page.
      for (let page = 1, totalPages = 1; page <= totalPages; page++) {
        const listed = await fetchImpl(`${base}/queues?page=${page}&per_page=100`, { headers });
        const body = await listed.json() as CloudflareListQueuesResponse;
        if (!listed.ok || !body.success || !body.result) throw new Error("Cloudflare Queue list request failed");
        queues.push(...body.result);
        totalPages = body.result_info?.total_pages ?? page;
      }
      const wanted = DLQ_PREFIXES.map((prefix) => `chat-gateway-${prefix}-${env.ALERT_ENVIRONMENT}`);
      const selected = queues.filter((queue) => queue.queue_name && wanted.includes(queue.queue_name) && queue.queue_id);
      if (selected.length !== wanted.length) throw new Error("Cloudflare Queue list did not include every configured DLQ");
      return Promise.all(selected.map(async (queue) => {
        const response = await fetchImpl(`${base}/queues/${queue.queue_id}/metrics`, { headers });
        const metrics = await response.json() as CloudflareQueueMetricsResponse;
        if (!response.ok || !metrics.success || typeof metrics.result?.backlog_count !== "number") {
          throw new Error(`Cloudflare Queue metrics request failed for ${queue.queue_name}`);
        }
        return { name: queue.queue_name!, depth: metrics.result.backlog_count };
      }));
    },
    async doDurationMs() {
      const dataset = analyticsDatasetIdentifier(env.ALERT_METRICS_DATASET);
      const query = `SELECT index1 AS client_id, SUM(_sample_interval * double1) AS duration_ms FROM ${dataset} WHERE timestamp > NOW() - INTERVAL '1' HOUR AND blob1 = 'do_alarm_duration' GROUP BY index1`;
      const response = await fetchImpl(`${base}/analytics_engine/sql`, {
        method: "POST",
        headers,
        body: query,
      });
      const responseText = await response.text();
      if (!response.ok) {
        throw new Error(`Cloudflare Analytics Engine query failed (HTTP ${response.status}): ${responseText.slice(0, 500)}`);
      }
      let body: AnalyticsResponse;
      try {
        body = JSON.parse(responseText) as AnalyticsResponse;
      } catch {
        throw new Error(`Cloudflare Analytics Engine query returned non-JSON data (HTTP ${response.status}): ${responseText.slice(0, 500)}`);
      }
      if (!Array.isArray(body.data)) throw new Error("Cloudflare Analytics Engine query returned no data array");
      return body.data
        .filter((row): row is { client_id: string; duration_ms: number } => typeof row.client_id === "string" && typeof row.duration_ms === "number")
        .map((row) => ({ clientId: row.client_id, durationMs: row.duration_ms }));
    },
  };
}

async function clientFailureAlerts(db: D1Database): Promise<Alert[]> {
  const rows = await db.prepare(
    "SELECT id, consecutive_failures FROM clients WHERE consecutive_failures >= ?",
  ).bind(ALERT_POLICY.consecutiveFailures).all<{ id: string; consecutive_failures: number }>();
  return rows.results.flatMap((row) => evaluateAlerts({
    clientId: row.id,
    consecutiveFailures: row.consecutive_failures,
    dlqDepth: 0,
    doDurationRatio: 0,
  }));
}

function durationRatio(durationMs: number): number {
  // 128 MiB is Cloudflare's billed allocation per active DO. Extrapolate one
  // observed hour to a 30-day month, matching design-spec §4.2/S0.3's unit.
  return (durationMs / HOUR_MS) * (30 * 24 * 60 * 60) * 0.125 / DO_MONTHLY_BUDGET_GB_SECONDS;
}

interface MetricAlertResult {
  alerts: Alert[];
  observedSignals: Set<AlertSignal>;
}

function dlqDepthAlertsEnabled(env: AlertMonitorEnv): boolean {
  // Keep the operational guardrail fail-closed: only an explicit per-deployment
  // false opts out. A missing or malformed value continues monitoring.
  return env.ALERT_DLQ_DEPTH_ENABLED !== "false";
}

async function metricAlerts(metrics: AlertMetricSource, dlqDepthEnabled: boolean): Promise<MetricAlertResult> {
  const alerts: Alert[] = [];
  const observedSignals = new Set<AlertSignal>();
  // The APIs are independent. A Queue outage must not hide a real DO-cost
  // alert, and Analytics Engine ingestion/query lag must not hide a DLQ.
  if (dlqDepthEnabled) {
    try {
      const dlqs = await metrics.dlqDepths();
      observedSignals.add("dlq_depth");
      alerts.push(...dlqs.flatMap((dlq) => evaluateAlerts({
        consecutiveFailures: 0,
        dlqDepth: dlq.depth,
        doDurationRatio: 0,
        dlqName: dlq.name,
      })));
    } catch (error) {
      SafeLogger.error("Alert monitor: Cloudflare Queue metrics collection failed", {
        event: "alert_queue_metrics_collection_failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } else {
    SafeLogger.info("Alert monitor: DLQ-depth email alerts disabled by deployment configuration", {
      event: "alert_dlq_depth_disabled",
    });
  }
  try {
    const durations = await metrics.doDurationMs();
    observedSignals.add("do_duration");
    alerts.push(...durations.flatMap((sample) => evaluateAlerts({
      clientId: sample.clientId,
      consecutiveFailures: 0,
      dlqDepth: 0,
      doDurationRatio: durationRatio(sample.durationMs),
    })));
  } catch (error) {
    SafeLogger.error("Alert monitor: Cloudflare Analytics Engine collection failed", {
      event: "alert_do_metrics_collection_failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { alerts, observedSignals };
}

async function claimAlert(db: D1Database, alert: Alert, now: number, token: string): Promise<boolean> {
  const result = await db.prepare(
    "INSERT INTO alert_deliveries (dedupe_key, signal, last_sent_at, last_message_id, claim_token, claim_expires_at) VALUES (?, ?, 0, '', ?, ?) ON CONFLICT(dedupe_key) DO UPDATE SET signal = excluded.signal, claim_token = excluded.claim_token, claim_expires_at = excluded.claim_expires_at WHERE alert_deliveries.last_sent_at <= ? AND (alert_deliveries.claim_expires_at IS NULL OR alert_deliveries.claim_expires_at < ?) RETURNING claim_token",
  ).bind(alert.dedupeKey, alert.signal, token, now + ALERT_CLAIM_WINDOW_MS, now - ALERT_DEDUP_WINDOW_MS, now).first<{ claim_token: string }>();
  return result?.claim_token === token;
}

async function releaseFailedClaim(db: D1Database, dedupeKey: string, token: string): Promise<void> {
  // A brand-new claim has no accepted delivery to preserve; an old delivery
  // retains its history and merely becomes available again once its window ends.
  await db.batch([
    db.prepare("DELETE FROM alert_deliveries WHERE dedupe_key = ? AND claim_token = ? AND last_sent_at = 0")
      .bind(dedupeKey, token),
    db.prepare("UPDATE alert_deliveries SET claim_token = NULL, claim_expires_at = NULL WHERE dedupe_key = ? AND claim_token = ? AND last_sent_at != 0")
      .bind(dedupeKey, token),
  ]);
}

async function sendAlert(env: AlertMonitorEnv, alert: Alert, now: number): Promise<boolean> {
  const token = crypto.randomUUID();
  if (!await claimAlert(env.DB, alert, now, token)) return false;
  try {
    const result = await env.ALERT_EMAIL.send({
      from: env.ALERT_FROM,
      to: env.ALERT_TO,
      subject: `[Chat Gateway] ${alert.signal}`,
      text: `${alert.summary}\n\nRunbook: ${alert.runbook}`,
    });
    await env.DB.prepare(
      "UPDATE alert_deliveries SET last_sent_at = ?, last_message_id = ?, claim_token = NULL, claim_expires_at = NULL WHERE dedupe_key = ? AND claim_token = ?",
    ).bind(now, result.messageId, alert.dedupeKey, token).run();
    return true;
  } catch (error) {
    await releaseFailedClaim(env.DB, alert.dedupeKey, token);
    throw error;
  }
}

async function clearResolvedDeliveries(
  db: D1Database,
  activeAlerts: readonly Alert[],
  observedSignals: ReadonlySet<AlertSignal>,
): Promise<void> {
  if (observedSignals.size === 0) return;
  const placeholders = [...observedSignals].map(() => "?").join(", ");
  const { results } = await db.prepare(
    `SELECT dedupe_key FROM alert_deliveries WHERE signal IN (${placeholders}) AND claim_token IS NULL`,
  ).bind(...observedSignals).all<{ dedupe_key: string }>();
  const active = new Set(activeAlerts.map((alert) => alert.dedupeKey));
  const resolved = results.filter((row) => !active.has(row.dedupe_key));
  if (resolved.length > 0) {
    await db.batch(resolved.map((row) => db.prepare("DELETE FROM alert_deliveries WHERE dedupe_key = ?").bind(row.dedupe_key)));
  }
}

/** Scheduled T11.3 entry point. Client failures always have a local D1 source;
 * Queue/Durable Object metrics join once the least-privilege metrics secret is
 * installed. A metrics outage never prevents a health-failure alert. */
export async function runAlertMonitor(
  env: AlertMonitorEnv,
  options: { metrics?: AlertMetricSource; fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<void> {
  const now = options.now?.() ?? Date.now();
  const metrics = options.metrics ?? cloudflareMetricSource(env, options.fetchImpl);
  const alerts = await clientFailureAlerts(env.DB);
  const observedSignals = new Set<AlertSignal>(["client_failures"]);
  if (metrics) {
    const metricResult = await metricAlerts(metrics, dlqDepthAlertsEnabled(env));
    alerts.push(...metricResult.alerts);
    for (const signal of metricResult.observedSignals) observedSignals.add(signal);
  }
  await clearResolvedDeliveries(env.DB, alerts, observedSignals);
  for (const alert of alerts) {
    try {
      if (await sendAlert(env, alert, now)) {
        SafeLogger.info("Alert monitor: email accepted", { event: "alert_email_accepted", signal: alert.signal });
      } else {
        SafeLogger.info("Alert monitor: duplicate condition suppressed", { event: "alert_email_deduplicated", signal: alert.signal });
      }
    } catch (error) {
      SafeLogger.error("Alert monitor: email delivery failed", {
        event: "alert_email_delivery_failed",
        signal: alert.signal,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
