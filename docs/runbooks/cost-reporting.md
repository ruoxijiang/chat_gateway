# T11.4 cost reporting

Run this only after the API Worker has been deployed with its Analytics Engine
dataset and `ALERT_METRICS_API_TOKEN` secret. The report generator queries the
last seven days by default and writes Markdown to standard output:

```sh
ALERT_METRICS_ACCOUNT_ID=... \
ALERT_METRICS_DATASET=chat_gateway_observability_prod \
ALERT_METRICS_API_TOKEN=... \
node scripts/report-do-cost.mjs > docs/reports/YYYY-MM-DD-do-cost.md
```

Do not put the token in a committed shell script or report. This report is a
**lower bound**, not a decision-grade billing measurement: the telemetry point
is written only when a Durable Object `alarm()` invocation completes. If the
object is evicted while an alarm is running, its accrued billed duration may be
missing from the report.

Before onboarding clients, cross-check the same observation window with
Cloudflare's billed Durable Object duration (or an interruption-safe per-cycle
measurement), record that comparison beside the generated report, and then
apply the S0.3 decision rules manually:

- **≤0.1×** S0.3 projection: always-on is affordable, though retain the
  interest signal.
- **≤2×**: demand-scaled cadence is mandatory.
- **≥10×**: stop onboarding and redesign before continuing.
- **Between 2× and 10×**: the original decision rules do not select an
  architecture; stop onboarding and record an architecture review.

An empty report is **INCONCLUSIVE**, not evidence of low cost. It means the
dataset contains no observed client alarm duration in the requested window.
The non-empty report is also **INCONCLUSIVE** until its lower bound has been
cross-checked with an interruption-safe, billed-duration source.
