#!/usr/bin/env node

// T11.4: query the same completed-DO-alarm telemetry that T11.3 alerts on,
// convert it to Cloudflare's 128-MiB billed GB-s unit, and emit a weekly
// reviewable Markdown lower-bound report. An eviction can stop alarm() before
// its finally block records the duration, so this is deliberately not an
// authoritative billing measurement or an automatic onboarding decision.
// This script intentionally never prints its API token or embeds it in a
// generated report.

export const DO_MONTHLY_PROJECTION_GB_SECONDS = 332_000;
export const LOWER_BOUND_DECISION = "INCONCLUSIVE — cross-check actual billed duration before choosing an S0.3 branch";
const HOURS_PER_30_DAY_MONTH = 30 * 24;

export function decisionForRatio(ratio) {
  if (ratio >= 10) return "≥10× — redesign before onboarding more clients";
  if (ratio <= 0.1) return "≤0.1× — always-on affordable; keep the interest signal";
  if (ratio <= 2) return "≤2× — demand-scaled cadence remains mandatory";
  // S0.3 names its ≤2× and ≥10× decisions but leaves the middle region
  // deliberately conservative: do not silently pick an architecture.
  return ">2× and <10× — pause onboarding and perform an architecture review";
}

export function summarizeDoDurations(rows, observedHours) {
  if (!Number.isFinite(observedHours) || observedHours <= 0) throw new Error("observedHours must be positive");
  return rows.map(({ clientId, durationMs }) => {
    const observedGbSeconds = durationMs / 1_000 * 0.125;
    const monthlyGbSeconds = observedGbSeconds * HOURS_PER_30_DAY_MONTH / observedHours;
    const ratio = monthlyGbSeconds / DO_MONTHLY_PROJECTION_GB_SECONDS;
    return {
      clientId,
      durationMs,
      observedGbSeconds,
      monthlyGbSeconds,
      ratio,
      decision: LOWER_BOUND_DECISION,
    };
  }).sort((a, b) => b.monthlyGbSeconds - a.monthlyGbSeconds);
}

export function renderMarkdownReport(summary, { dataset, observedHours, generatedAt = new Date().toISOString() }) {
  const lines = [
    "# T11.4 — Durable Object cost lower-bound report",
    "",
    `- Generated: ${generatedAt}`,
    `- Dataset: \`${dataset}\``,
    `- Observation window: ${observedHours} hours`,
    "- Method: `sum(duration_ms) / 1000 × 0.125 GB`, extrapolated to a 30-day month.",
    "- Measurement status: **lower bound only**. `do_alarm_duration` is written after a completed `alarm()` invocation; a Durable Object evicted mid-alarm can accrue billed time without producing this point.",
    "- Required before acting on an S0.3 branch: cross-check the observation window against Cloudflare's billed Durable Object duration (or interruption-safe per-cycle accounting), record the result, then apply the decision rule manually.",
    `- Baseline: ${DO_MONTHLY_PROJECTION_GB_SECONDS.toLocaleString()} GB-s/client/month (design-spec §4.2, S0.3).`,
    "",
    "| Client | Observed GB-s lower bound | Projected monthly GB-s lower bound | Ratio lower bound | Decision |",
    "| --- | ---: | ---: | ---: | --- |",
  ];
  if (summary.length === 0) lines.push("| _No observed clients_ | 0.00 | 0.00 | 0.00× | INCONCLUSIVE — collect a full observation window and billed-duration cross-check | ");
  for (const item of summary) {
    lines.push(`| ${item.clientId} | ${item.observedGbSeconds.toFixed(2)} | ${item.monthlyGbSeconds.toFixed(2)} | ${item.ratio.toFixed(2)}× | ${item.decision} |`);
  }
  return `${lines.join("\n")}\n`;
}

function option(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

export async function run({
  accountId = process.env.ALERT_METRICS_ACCOUNT_ID,
  token = process.env.ALERT_METRICS_API_TOKEN,
  dataset = process.env.ALERT_METRICS_DATASET,
  hours = Number(option("hours", "168")),
  fetchImpl = fetch,
} = {}) {
  if (!accountId || !token || !dataset) throw new Error("Set ALERT_METRICS_ACCOUNT_ID, ALERT_METRICS_API_TOKEN, and ALERT_METRICS_DATASET");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dataset)) throw new Error("ALERT_METRICS_DATASET must be an Analytics Engine identifier");
  if (!Number.isInteger(hours) || hours <= 0) throw new Error("--hours must be a positive integer");
  const query = `SELECT index1 AS client_id, SUM(_sample_interval * double1) AS duration_ms FROM ${dataset} WHERE timestamp > NOW() - INTERVAL '${hours}' HOUR AND blob1 = 'do_alarm_duration' GROUP BY index1`;
  const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: query,
  });
  const responseText = await response.text();
  if (!response.ok) throw new Error(`Cloudflare Analytics Engine cost query failed (HTTP ${response.status}): ${responseText.slice(0, 500)}`);
  let body;
  try {
    body = JSON.parse(responseText);
  } catch {
    throw new Error(`Cloudflare Analytics Engine cost query returned non-JSON data (HTTP ${response.status}): ${responseText.slice(0, 500)}`);
  }
  if (!Array.isArray(body.data)) throw new Error("Cloudflare Analytics Engine cost query returned no data array");
  const rows = body.data
    .filter((row) => typeof row.client_id === "string" && typeof row.duration_ms === "number")
    .map((row) => ({ clientId: row.client_id, durationMs: row.duration_ms }));
  return renderMarkdownReport(summarizeDoDurations(rows, hours), { dataset, observedHours: hours });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  run().then((report) => process.stdout.write(report)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
