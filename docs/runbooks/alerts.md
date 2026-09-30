# Alert response

## Before enabling the scheduled monitor

For each deployment environment, verify the following before deploying the
T11.3 monitor:

1. In Cloudflare **Compute → Email Service → Email Sending**, onboard the
   `worker.gtkrab.com` domain and wait for its DNS authentication records to
   become active. `watchdog@worker.gtkrab.com` is the configured sender.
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

`ALERT_DLQ_DEPTH_ENABLED` controls only DLQ-depth emails. It defaults safely
to enabled unless set exactly to `"false"`; it does not remove or drain a
dead-letter queue, and it does not disable client-failure or DO-duration
alerts. Staging currently sets it to `"false"` while its known one-message
test baseline remains for later inspection. Dev and production keep it enabled.

### Staging verification — 2026-08-23

With the least-privilege metrics secret installed, the 12:55 UTC scheduled run
queried the staging Analytics Engine dataset and Cloudflare accepted its
`dlq_depth` alert email from `watchdog@worker.gtkrab.com`. This verifies the
binding, sender-domain configuration, Queue monitoring, and Analytics Engine
query path; it does not replace checking the recipient inbox during a release.

## Client failures

Inspect the client's persisted health and platform error; re-pair only after confirming the owner can safely do so.

## DLQ depth

Inspect and repair the producer/consumer failure before replaying messages. Preserve the original envelope and idempotency key.

For `chat-gateway-outbound-dlq-*`, correlate `payload.decoded.messageId`
with the owner's `messages` row. New terminal failures record `failure_code`
and, for a recognized WeChat `sendmessage` rejection, a safe summary in
REST/MCP `failure_detail`; the redacted provider `errmsg` remains operator-only
in the DLQ. Older rows
predate this migration and cannot recover iLink's discarded `errmsg`; a
`ret=-2` alone does not prove a fixed quota or malformed payload. Do not
automatically replay old outbound content after a new inbound message. A
terminal `failed` row cannot be resent by replaying its old queue envelope or
idempotency key; both are deduplicated. Confirm the content is still wanted
and that no partial platform delivery occurred before explicitly creating a
new logical send with a new key.

When an API Message response gains fields, deploy the MCP Worker carrying the
matching strict output schema in the same staging release. Verify a read-only
`list_messages` call through MCP before declaring the release healthy; an old
MCP schema can reject a result *after* the API accepted or sent the message.
For already connected MCP clients, refresh the connection/tool definitions if
output validation still reports an unknown field. Never assume such a tool
error means the platform did not receive the send; reconcile by message ID
and idempotency key before any retry.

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
