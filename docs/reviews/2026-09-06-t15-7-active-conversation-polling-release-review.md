# T15.7 active-conversation polling — release review

Date: 2026-09-06

## Scope

An accepted interaction opens or renews a five-minute, per-client reply window.
A fresh inline REST/MCP send renews it after delivery; a queued send renews it
only when a later retry wins the guarded `queued -> sent` transition; and an
inbound platform message renews it only after the inbound queue accepts the
event. The existing scheduler keeps the client hot during that window, then
uses its two-minute warm grace and five-minute idle cadence after the final
accepted interaction. Idempotent replays, rejected sends, failed retries, and
failed inbound queueing do not renew the window.

The reply window is an optimization only. Failure to persist or arm its wake
does not invalidate an accepted inbound/outbound message or trigger a duplicate
send. For WeChat, an interaction explicitly makes the prior polling deadline
due so the immediate wake runs a real poll instead of presence refresh alone.

## Validation evidence

- API, DO, and outbound-queue integration tests cover fresh delivery, replay,
  inline failure/queued fallback, eventual queued-retry delivery, successful
  inbound queueing, failed inbound queueing, and best-effort renewal failure.
- Scheduler tests cover the normal quiet idle tier, immediate WeChat polling
  after activity, and concurrent registration while a normal rearm or WeChat
  presence refresh is suspended.
- Targeted Worker suite: 33 files, 370 tests passed.
- Workspace type checks, contract drift, documentation check, and
  `git diff --check` passed.

## Independent review and reconciliation

Three sequential review rounds found and resolved three blockers.

1. A reply-window persistence failure after a queued retry could have reported
   an already delivered platform message as retryable. Renewal is now outside
   the delivery result path and has a regression test proving the queue is
   acknowledged.
2. WeChat's presence-refresh guard could have re-armed the old idle deadline
   after an immediate interaction wake. The renewal now makes `nextPollAt`
   due, with a regression test proving a real poll occurs.
3. An older alarm could have overwritten a concurrent interaction wake after
   awaiting either health persistence or presence refresh. A per-incarnation
   wake generation prevents stale re-arms from replacing the newer alarm;
   deterministic regressions cover both interleavings.

## Staging deployment and live smoke

The reviewed API Worker was deployed to staging on 2026-09-06.

- API: `https://chat-gateway-api-staging.gtkrab.workers.dev`
- Version: `306726f0-344f-44f7-aefd-a07a1c4ea266`

Remaining live smoke: send a staging MCP message to the connected WeChat
account, reply within twenty seconds, and record the inbound message's
persisted timestamp and preceding outbound timestamp. Repeat with a few
alternating user/MCP messages less than five minutes apart, then verify the
client returns to the existing warm/idle schedule after activity stops. This
validates one client only; it does not satisfy the separate 25-client scale
requirement.
