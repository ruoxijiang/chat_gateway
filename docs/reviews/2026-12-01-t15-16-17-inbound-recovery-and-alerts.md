# T15.16 / T15.17 — inbound recovery and Cloudflare alerts

Date: 2026-12-01. Times below are UTC unless explicitly stated otherwise.
Scope: staging only; no production rollout, re-pair, manual cursor reset,
manual WeChat send, or intentional live-client fault injection.

## Separate implementation commits

- `8b72b6e` — isolate oversized inbound media, bounded CDN reads, durable
  rejection metadata and visible placeholders; preserve normal retry semantics.
- `f2786d0` — Cloudflare-hosted stalled/failing polling and media alerts,
  stable reconnect grace, safe application logs, tests and runbooks.

Neither changes public REST/MCP response schemas. A rejected attachment becomes
a text notice under its original platform message ID; its oversized bytes
are not retained. Actual D1/R2/network/queue failures still prevent cursor
advancement until the input is safely accepted.

## Sequential independent review and reconciliation

T15.16 round 1: no blocking findings. Non-blocking finding: CI's root Vitest
projects omitted the WeChat adapter, so its new regressions would not run in
CI. Added that project and retained byte-exact crypto-vector checks using
efficient binary equality. Round 2 confirmed no remaining findings.

T15.17 round 1: no blocking findings. Non-blocking finding: bulk account
deactivation needed to clear the new polling-start anchor when disconnecting
clients. Fixed its SQL update and added a lifecycle assertion. Round 2
confirmed no remaining findings. The reviewer could not rerun pnpm under its
sandbox dependency precheck; the main agent ran the checks below, with no new
dependencies installed. Reviews were sequential, not simultaneous rounds.

## Automated checks

- Full root suite, now including WeChat: **105 files / 1,115 tests passed**,
  including a repeat after both review reconciliations.
- Workspace type checks, static/architecture checks and contract drift passed.
- Coverage gates passed without lowering thresholds: core L0 lines 99.51%,
  mock adapter lines 100%. Corrected the pre-existing instrumentation boundary
  for D1-only lifecycle/revocation modules, which remain exercised by real
  Worker integration tests, and covered the mock attachment preparation method.
- Staging API deployment dry runs passed.
- Regression coverage includes response-length/body cancellation, exact
  boundaries, declared oversized file rejection despite an expired CDN URL,
  placeholder identity/context, later messages in the same batch, durable
  incident-before-queue ordering, duplicate incident handling, and transient
  D1/R2/network/queue failures.
- Alert tests cover zero-error stalled polling, never-successful clients,
  reconnect grace, disabled/terminal exclusions, repeated safe error details,
  threshold validation, concurrent claims, send retry, recovery/re-alert,
  24-hour incident suppression, partial collection failure and notification
  before even a hung external metrics request.

## Observed staging recovery

Initial health: the affected connection had 187 consecutive failures, last
successful poll 2026-11-30 12:04:42, with the current error
`inbound WeChat media exceeds the 10 MiB hard limit`. The other connection
continued polling successfully. This was a per-connection cursor blockage,
not a gateway-wide HTTP outage.

Migration 0015 succeeded before the first rollout. API version
`e1c65b71-5c16-4389-93e6-36fff7878602` processed the real rejection at
03:45:43 and resumed newer inbound records. A subsequent metadata query found
eight inbound records and eight distinct platform IDs after the fix. By
03:52:42, the affected client's persisted failure streak was zero, its error
was null, and its last successful poll was 03:52:20.

Migration 0016 succeeded before the alerting rollout. Final API version:
`488cbffe-334f-4437-9661-c871cf15294e`. At 04:00:41 both clients were
connected with zero failures and null errors; last successful polls were
03:59:12 and 03:59:04 respectively. Health is throttled to D1, so these are
observed persisted timestamps, not a claim of per-second telemetry.

## Observed Cloudflare alert delivery

Cloudflare settings confirmed:

- Cron `*/5 * * * *` retained.
- `ALERT_POLL_STALE_AFTER_MINUTES="15"` deployed.
- Existing sender/recipient retained; staging DLQ-depth email opt-out retained.
- Workers Logs enabled and persisted at full application-log sampling;
  automatic invocation logs disabled. Application events use SafeLogger.

The real 04:00 scheduled run accepted an `inbound_media_rejected` email at
**04:00:31 UTC / 12:00:31 Taipei time**. D1 `alert_deliveries` recorded a
nonempty provider message ID and a completed claim for this new signal.
This verifies the deployed Cron → D1 evidence → Email Service path for the
actual incident. Provider acceptance is not proof of recipient inbox delivery.

Stale/repeated-failure emails were verified with local synthetic conditions;
live polling was not deliberately stopped to manufacture an outage. No
desktop monitor or automatic `ret=-2` log-check job was added. The monitor
still depends on its scheduled Worker, D1 and Email Service, so it is not an
external watchdog for an account-wide Cloudflare failure.

## Pre-deployment plan/spec sync checkpoint

Matches: §4.1 cursor acceptance/retry ordering, §10 append-only migrations and
durable storage, §12 secret-free application logging, and §13 persistent
health plus independent Cloudflare-hosted notification. Spec and task entries
were amended with the correction before/same commit as implementation.
No unresolved doc/code divergence or review finding remains.
