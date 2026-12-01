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

The Cloudflare Cron runs every five minutes and emails the configured
recipient after three consecutive polling failures. The body includes the
streak, safe reason code and UTC last-success timestamp. `media_too_large`
means a gateway attachment policy failure, not an expired WeChat login.
Inspect persisted health; re-pair only for confirmed authentication trouble.
The unchanged condition is suppressed for six hours; recovery clears its
delivery state so a later failure alerts immediately.

## Stalled polling

`poll_stalled` reports connected clients with no successful poll for
`ALERT_POLL_STALE_AFTER_MINUTES` (15 by default, configured per environment).
It also catches a stopped alarm with zero recorded exceptions. This is based
on poll success, **not** time since the last inbound message. Quiet accounts
still poll and should not alert. Disabled owners, pairing, disconnected and
reauth states are excluded; reauth has its own lifecycle notification path.

`clients.polling_started_at` gives a fresh connection/reconnect its grace
period. Failed health writes do not move this anchor. Threshold values outside
15–1440 minutes fall back to 15, never silently disable the check. The minimum
accounts for throttled D1 health and bounded hot alarm firings. With the
five-minute Cron, detection can take up to one additional schedule interval.
Repeated stale-poll emails are deduplicated for six hours; a healthy run clears
the incident and permits immediate alerting if it happens again.

Inspect `clients.last_successful_poll_at`, `consecutive_failures`,
`last_error_code`, and `health_updated_at`. Use the API Worker's Cloudflare
Workers Logs to filter `client_poll_failed` or `inbound_media_rejected` and
`fields.clientId`. Logs are enabled in per-environment Wrangler observability
config, with automatic invocation logs disabled; application events use
SafeLogger. Do not paste tokens, CDN URLs, cursors, filenames or content in alerts.

## Inbound media rejected

`inbound_media_rejected` reports client-level oversized attachment incidents
from `inbound_media_rejections`, observed over the preceding 24 hours. One
unchanged client incident emails at most once per 24-hour window. It remains
independent of the optional DLQ-depth alerts and external analytics APIs.

The Inbox/MCP sees a fixed text placeholder under the original platform
message ID. No oversized bytes or CDN keys are stored. Subsequent messages
continue through the normal queue. A durable rejection may precede a delayed
placeholder when the queue is temporarily unavailable, so check polling and
queue health separately rather than assuming delivery from this alert alone.
Ask for a smaller attachment or another transfer method; do not raise the
memory guard or reset a cursor to silence the alert. Inspect exact incident
metadata by client ID; no message content is needed to diagnose it.

T15.18 raises the current incoming/outgoing plaintext limit to **50 MiB**
(52,428,800 bytes) using bounded streaming and private R2. Older incident rows
may describe the previous 10 MiB policy. Size acceptance is a gateway policy,
not a promise that WeChat accepts every file. Files traverse small Worker
buffers; complete files are persisted in R2, not retained in the isolate.

Media writes use sequential 5 MiB parts and two buffering transfers per
isolate. On failure the multipart upload is aborted. `.tmp/media/` objects
are deleted in the request's cleanup; configure a one-day R2 lifecycle for
expiration and incomplete-upload abortion on that prefix as crash protection.
An abort-only one-day rule for all prefixes cleans interrupted canonical
multipart writes without deleting complete attachments. Preserve unrelated
lifecycle rules. Never apply expiration to the normal attachment namespace.

MCP downloads above 10 MiB return `download_url`, `download_capability`, and
`expires_at`. A local host downloads with `Authorization` set exactly to that
capability; the URL contains no credential. It is valid for five minutes and
one claim, is rechecked against the original grant/security state, and is
audited before file bytes leave. Request a new capability after interruption.
REST/UI binary downloads continue streaming. Update API and MCP together so
the strict MCP output schema accepts either small base64 or large capability
metadata; never encode a 50 MiB file into an MCP transcript.

These checks run on Cloudflare, not in a desktop automation. They require the
scheduled Worker, D1 and Email Service to function. They are not an external
watchdog for an account-wide Cloudflare outage. Verify Cron executions and
Email Service acceptance as part of deployment; acceptance is not proof that
the destination inbox received a message.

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
