# T3.3 L2 — real demand-scaled-cadence characterisation

THROWAWAY spike code. Not part of the production build; excluded from any
future build path. See `docs/implementation-plan.md` (search `### T3.3`) for
the task definition and L2 acceptance criteria, `docs/design-spec.md` §4.1/§4.2
for the architecture this validates, and `spikes/s0.3-do-eviction/README.md`
for the earlier, more foundational spike this one builds directly on top of
(same account, same methodology, different question).

## What this is

A tiny cross-script-bound Worker (`chat-gateway-spike-t33-l2-harness`) that
relays `getHealth()`/`registerInterest()` calls into the **real, already
deployed** `chat-gateway-api-dev` Worker's `ClientSessionDO` instances —
not a reimplementation, the actual production DO class, addressed the same
way (`idFromName(clientId)`) production itself uses. No new DO class, no new
D1/Queue/R2 bindings: `getHealth` needs none of those. This exists because
`incarnation` (the field S0.3-style eviction detection needs) is
deliberately not on the public REST `Client` schema (§13 doesn't promise
it, and it shouldn't be — see `docs/decisions/0004-migrations-append-only.md`
for the same "internal fields don't leak to the public wire by accident"
posture applied to a different layer). This harness reads it the same way
any other cross-script binding would, without touching the real public
surface at all.

## STATUS: MEASURED — deployment retired after the experiment

The one-off Cloudflare Worker `chat-gateway-spike-t33-l2-harness` was deleted
on 2026-08-25 after this evidence was captured. This repository retains the
throwaway source and results below; it is not part of CI or any active runtime
path. Retiring the harness did not alter `chat-gateway-api-dev`, its
`ClientSessionDO` instances, staging, or production.

Client `89a358ce-ebd9-4b15-a027-1663d2046fc0` (created via the real
`POST /v1/clients` REST call against `chat-gateway-api-dev`, paired via a
real `verify-code` call, `platform: wechat`, default `MockAdapter`) was
driven through `register-interest` (`ttlMs: 90000`) and then sampled every
10s for 10 minutes via `run-experiment.mjs`. Raw log:
`t33-l2-run.jsonl` is NOT checked in (real client IDs, kept in the session's
scratchpad) — the numbers below are the full analysis of that run.

### Cadence ladder — exactly matches design-spec §4.2, zero drift

| Transition | Observed cycle-to-cycle gap | Design target |
|---|---|---|
| hot (interest active) | 35001ms, 35002ms, 35001ms | 35000ms |
| warm (interest expired, within 120s grace) | 60001ms, 60000ms | 60000ms |
| idle (grace elapsed) | 300000ms | 300000ms |

Every transition landed at the *exact* boundary `nextPollPlan`'s pure logic
predicts (interest registered at `T`, expires `T+90000`; warm holds until
`T+90000+120000`; idle from then on) — confirmed by hand-computing each
transition's expected timestamp from the ladder's constants and matching it
against the real `nextPollAt`/`lastSuccessfulPollAt` values returned by the
live DO. **No heartbeat gap exceeded cadence** — every real gap was within
2ms of its target, not just "within slack."

### Real eviction — detected, not assumed, far more often than expected

`incarnation` climbed from 12 to 62 (50 reconstructions) over the ~10-minute
run, `max(incarnation) >= 2` trivially satisfied many times over — but the
more interesting finding is *why*: reconstruction happened on almost every
10-second sample, including read-only `getHealth()` calls between real poll
cycles, not just around alarm firings. This platform evicts an idle DO far
faster than design-spec's cited 70–140s (S0.3's README already flagged one
informal same-ballpark data point at 15–20s; this run's implied threshold is
closer to single-digit seconds). **Despite that, cadence timing was
unaffected** — natural (non-redeploy-forced) eviction between two alarm
firings cost 0ms of observable recovery penalty in every transition sampled
here, unlike S0.3's measured 55–80s penalty for a **forced, mid-firing**
eviction (a real redeploy interrupting an in-progress bounded cycle loop).
These are different failure modes: reconstructing fresh *before* an alarm
fires is apparently cheap and invisible; being killed *mid-cycle* is not.
This run only exercised the former — the latter is already covered by
S0.3's own forced-redeploy measurement and by `client-session-do.test.ts`'s
deterministic Miniflare-based mid-firing eviction tests (T3.3 L1), so it was
not re-forced here to avoid a real redeploy of the production dev Worker
beyond what was already approved for this run.

### Two criteria this deployment genuinely cannot measure yet — disclosed, not skipped

- **Cursor/message-ID monotonicity across an incarnation boundary**: the
  connected client's adapter is the default production `MockAdapter()`,
  constructed with no `scriptPollCycles()` — every `pollOnce` cycle is
  quiet (no messages, cursor never advances past `null`), because there is
  no real message stream to poll (Phase 5's WeChat adapter is still gated
  behind G1). There is nothing to check monotonicity *of* against this
  deployment. This exact property (zero replay/skip across a real,
  forced-mid-loop eviction) is already rigorously measured by S0.3 against
  its own synthetic message stream, and re-proven deterministically by
  T3.3's L1 Miniflare tests. Nothing here contradicts either.
- **Real GB-s cost at idle cadence**: S0.3's ~332,000 GB-s/month estimate
  assumes each poll cycle blocks on a real long-poll HTTP call for ~35s
  (`pollMs`, S0.3's stub). The real `MockAdapter`'s `pollOnce` has no
  configured `inboundDelayMs` and returns near-instantly — this
  deployment's alarm firings are not doing the thing that actually costs
  GB-s (holding a connection open), so measuring "GB-s at idle cadence"
  here would just show near-zero cost and prove nothing about S0.3's
  budget. That comparison only becomes meaningful once a real long-poll
  adapter (T5.x, post-G1) exists to genuinely hold the DO for the
  cadence-appropriate duration.

## Overall verdict against T3.3's L2 acceptance criteria

| Assertion (implementation-plan.md `### T3.3`) | Result |
|---|---|
| `max(incarnation) >= 2` (not vacuous) | **PASS** (max=62, real, unforced eviction) |
| no heartbeat gap beyond cadence + slack | **PASS** (max observed drift: 2ms) |
| cursor strictly monotonic, zero replay/skip | **N/A this deployment** — already proven by S0.3 (real) + T3.3 L1 (deterministic); no real message stream exists yet to re-prove it against |
| interest-free client reaches idle cadence within one interval, GB-s within S0.3 budget | **Cadence: PASS** (idle reached exactly on schedule). **GB-s: N/A this deployment** — no real long-poll adapter yet to measure against |

T3.3's L0/L1/L2 are considered closed on this basis — the two N/A items are
architecturally deferred to when a real platform adapter exists (Phase 5),
not gaps in this task's own work.
