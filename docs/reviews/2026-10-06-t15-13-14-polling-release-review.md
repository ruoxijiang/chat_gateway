# T15.13/T15.14 two-tier polling — staging release review

Date: 2026-10-06

## Scope

Healthy WeChat polling now has two tiers: 35-second hot polling while interest
is live, then a one-minute idle poll after interest expires. Successful
outbound and accepted inbound interaction interest now lasts ten minutes.
Failure backoff remains separate and capped at five minutes. This does not
change iLink reply-context validity or outbound-send allowance.

## Validation and independent review

- Full workspace suite: 89 files, 971 tests passed. Workspace type checks,
  lint/architecture checks, contract drift, documentation check, `git diff
  --check`, D1 migration list (none pending), and staging bundle dry-runs
  passed.
- Sequential independent review round 1 found one polling-cost/timing issue:
  the alarm planned up to six hot cycles once and could keep polling after the
  interest lease expired. The alarm now rechecks live status and interest
  between cycles. A regression first reproduced six calls after expiry, then
  passed with one in-flight call and a one-minute idle rearm.
- Fresh independent review round 2 found no actionable code or contract
  findings. The reviewer separately noted rollout/measurement caveats below.

## Staging deployment and smoke

Deployed in API → MCP → UI order on 2026-10-06. Versions before → after:

| Worker | Previous version | Staging version |
| --- | --- | --- |
| API | `db70e294-b495-425a-80be-b47117e6ec15` | `216d6047-9676-4d18-baae-fc84edd04f04` |
| MCP | `b52651f8-316b-4ce9-84c4-2213297a1838` | `9cda9f92-45b8-4384-b9c1-3fbbd568b7e3` |
| UI | `b8ed2a95-e112-40e8-856a-ee51ec36f830` | `414d694c-b06f-4891-8c79-c805d1c255e9` |

Read-only HTTP checks returned 200 from the API OAuth authorization-server
metadata, MCP OAuth protected-resource metadata, and UI login page. Before
deployment, staging client `f72466ad-4f67-48cc-8430-40a180fc5cc7` was
`connected`, with last successful poll at `2026-10-06T02:49:36.146Z`, zero
consecutive failures, and no last error. An immediate post-deployment D1 read
showed the same persisted state. A later read observed a successful poll at
`2026-10-06T02:54:54.990Z`, still `connected` with zero failures and no last
error. That first post-release poll was consistent with a previously armed
five-minute idle alarm. D1 health writes are throttled to five minutes, so
subsequent unchanged D1 timestamps cannot prove or disprove the new one-minute
cadence; finer-grained live timing remains unverified.

## Remaining evidence before production

- Existing idle DOs can retain an already-armed alarm as far as five minutes
  out. The one-minute cadence takes effect after that alarm or a new
  interaction causes replanning; do not count the transition window as a new
  cadence measurement.
- Existing five-minute interaction leases become ten-minute leases only after
  a fresh accepted inbound or successful outbound event. Observe a real
  hot-to-idle transition after such an event.
- Measure live idle inbound latency and Durable Object duration/cost on the
  revised schedule. Completed-alarm telemetry alone is only a lower bound;
  cross-check billed duration before treating cost as decision-grade.
- This is a staging release, not a production promotion or a 25-client
  capacity test. No WeChat message was sent as part of deployment smoke.
