# Alert response

## Before enabling the scheduled monitor

For each deployment environment, verify the following before deploying the
T11.3 monitor:

1. In Cloudflare **Compute → Email Service → Email Sending**, onboard the
   `lazycakestudios.net` domain and wait for its DNS authentication records to
   become active. `watchdog@lazycakestudios.net` is the configured sender.
2. Verify `rjiang@lazycakestudios.net` as an Email Service destination. The
   `ALERT_EMAIL` binding restricts both addresses in `apps/api/wrangler.jsonc`;
   update its matching `ALERT_FROM`/`ALERT_TO` variables and restriction lists
   together for a different deployment recipient.
3. Create a least-privilege Cloudflare API token with **Queues: Read** and
   **Account Analytics: Read**, scoped to this account. Install it as the
   `ALERT_METRICS_API_TOKEN` secret in each API Worker environment. The
   account ID is non-secret per-environment Wrangler configuration; the token
   never belongs in source control.
4. Deploy, then confirm one benign scheduled execution can query the three
   named DLQs and the environment's Analytics Engine dataset. A missing secret
   deliberately leaves only the D1-backed client-failure monitor enabled and
   emits `alert_metrics_not_configured`; failed Cloudflare Queue and Analytics
   Engine requests emit `alert_queue_metrics_collection_failed` and
   `alert_do_metrics_collection_failed`, respectively.

The monitor is scheduled every five minutes. It sends an unchanged condition
at most once every six hours; successful Email Service message IDs are stored
in D1's `alert_deliveries` table for that deduplication.

## Client failures

Inspect the client's persisted health and platform error; re-pair only after confirming the owner can safely do so.

## DLQ depth

Inspect and repair the producer/consumer failure before replaying messages. Preserve the original envelope and idempotency key.

## DO duration

Treat this as an **early-warning lower bound**, not a billing or onboarding
decision. The monitor uses completed DO alarm-handler wall time from Analytics
Engine, extrapolated at Cloudflare's 128-MiB billed allocation to §4.2's
30-day, 332,000 GB-s per-client budget. An eviction mid-alarm can accrue billed
time without producing the completed-alarm telemetry point.

At 80% of budget, pause additional onboarding long enough to run the mandatory
billed-duration (or interruption-safe per-cycle) cross-check in
`cost-reporting.md`. Only that recorded comparison may select an S0.3 cadence
or architecture branch.
