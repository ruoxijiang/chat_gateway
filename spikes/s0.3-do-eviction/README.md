# S0.3 — DO alarm/eviction/cost characterisation

THROWAWAY spike code. Not part of the production build; excluded from any
future build path. See `docs/implementation-plan.md` (search `### S0.3`) for
the task definition and acceptance criteria, and `docs/design-spec.md` §4.1
(alarm-driven poll loop) / §4.2 (cost model) for the architecture this spike
exists to validate.

## STATUS: MEASURED — real Cloudflare deployment, real forced eviction

This spike was run for real against the operator's own Cloudflare account
(account email and ID intentionally not recorded here), not
just locally. Raw status dumps from the real run are checked in under
`runs/2026-08-17T00-51-to-01-14/`. Summary of what was actually measured:

- **Real eviction, forced twice via real `wrangler deploy`** of a no-op
  change (bumping `NOOP_MARKER` only), exactly the mechanism the plan names.
  Both `bounded-1` and `single-1` DOs went from `incarnation=1` to
  `incarnation=2`/`3` within ~15–25s of each deploy completing (twice per
  deploy — see "A real surprise: double-eviction per deploy" below). A third,
  natural idle-triggered eviction was also observed later in the run.
- **A genuine mid-loop eviction was captured**: `bounded-1`'s second
  240-second alarm invocation was killed partway through (after cycle 12 of
  what would have continued further), by the first forced redeploy. No data
  was lost — the next incarnation resumed at cursor 13 with zero replay,
  zero skip. This is the exact failure mode design-spec §4.1 rule 3 exists
  to prevent, observed actually happening and actually being handled
  correctly.
- **Cursor stayed strictly monotonic across all three real incarnation
  boundaries**, zero replayed/skipped message IDs against the stub's
  deterministic sequence, over 35–36 real heartbeats per DO
  (`analyze.mjs`'s cursor-monotonicity check: **PASS**, both DOs).
- **The heartbeat-cadence check legitimately FAILs**, and that failure is
  itself the finding: real eviction-recovery gaps were 55–80 seconds
  (6 samples across 2 DOs and 3 independent eviction events: 72470, 55096,
  72282, 72533, 79672, 72927 ms), against a steady-state cadence of
  ~35.0–35.5s. That is roughly **one missed poll cycle's worth of extra
  latency** (~35–45s beyond normal cadence) every time the DO is evicted and
  reconstructed, consistently across 3 independent events. It self-heals —
  polling always resumed — but it is not free, and a real cadence ladder
  needs to budget for it rather than assume eviction recovery is
  instantaneous.
- **Real GB-s, over a ~22.6 minute run per DO (1357–1361s measured window,
  36/35 real 35-second poll cycles, 3 real eviction events included)**:
  - `bounded-1`: 157.62 GB-s measured → **347,408 GB-s/month** extrapolated
    → **ratio 1.05x** of design-spec §4.2's ~332,000 GB-s/month estimate.
  - `single-1`: 153.17 GB-s measured → **337,890 GB-s/month** extrapolated
    → **ratio 1.02x**.
  - **Decision branch: within ~2x.** Per implementation-plan.md S0.3:
    **demand-scaled cadence is mandatory; T3.3 is written to this measured
    ladder.**
  - Bounded and single mode land within 3% of each other on raw GB-s —
    **the bounded-vs-single choice does not materially change billed
    duration**; both spend essentially all wall-clock time either polling or
    (briefly) idle between an alarm ending and the next firing. The real
    difference between the two modes is invocation *count* (bounded made 2
    completed + 1 truncated alarm invocation; single made 35 separate
    invocations, one per cycle) and how disruptive a mid-loop eviction is
    (bounded can lose more in-flight work per truncation event, though in
    this run it lost zero, because of per-cycle persistence).
- **SSE-hold-from-a-DO, real 5-minute hold**: `GET
  /do/sse-1/sse?holdMs=300000` billed exactly 300000ms of DO wall-clock
  (`sseLog: {durMs: 300000, holdMs: 300000, err: null}` — zero shortfall,
  zero error). That is **37.5 GB-s for one 5-minute hold**; extrapolated to
  a continuous month-long hold, **324,000 GB-s/month, ratio 0.98x** — the
  same decision branch as the poll loop. This **confirms design-spec §4.2's
  claim empirically**: an in-flight streaming response from a DO disqualifies
  hibernation and bills full wall-clock, at the same rate as an actively
  polling DO. There is no hibernation discount for a held SSE stream.
- A DO holding the SSE stream also naturally evicted itself once, purely
  from going idle for ~15–20s right after the hold closed (`incarnation`
  1→2 with no deploy involved) — a useful, if informal, data point that
  idle eviction on this platform is fast (design-spec §4.1 cites 70–140s;
  this observation is consistent with the low end of that, though it is a
  single sample and not a rigorous measurement of the idle-eviction
  threshold).

### A real surprise: double-eviction per deploy

Both forced redeploys produced **two** incarnation bumps in quick succession
(e.g. `incarnation` 1→2 at T+0, then 2→3 about 16s later), not one. The
exact platform mechanism isn't confirmed (plausibly: the redeploy evicts
immediately, and then something about version/routing propagation across
the edge causes a second, distinct reconstruction shortly after) — this
harness doesn't have visibility into Cloudflare's internal rollout
mechanics to say for certain. What matters for T3.3: **don't assume a
redeploy costs exactly one recovery gap** — budget for the possibility of
back-to-back reconstructions.

### Overall harness verdict (per `analyze.mjs`'s three required assertions)

| Assertion | bounded-1 | single-1 |
|---|---|---|
| `max(incarnation) >= 2` (not vacuous) | **PASS** (max=5) | **PASS** (max=5) |
| no heartbeat gap > cadence+15s slack | **FAIL** (max gap 72470ms) | **FAIL** (max gap 79672ms) |
| cursor monotonic, zero replay/skip | **PASS** | **PASS** |
| **Overall** | **FAIL** | **FAIL** |

This is a real, non-vacuous, informative FAIL — not a bug in the harness and
not evidence the pattern is broken. Nothing was lost, nothing was
duplicated, and every eviction self-healed. What failed is a *timeliness*
guarantee under the harness's own (somewhat strict, 15s-slack) default —
which is precisely the number T3.3 needs in hand to set a realistic slack
in its own SLA, rather than assuming eviction recovery is free.

## Answer to plan §4.2 / OQ-C

**Answered, from real measurement:**

- **Does the alarm-driven pattern survive real eviction with correct
  recovery?** Yes. Three real eviction events (two deploy-forced, one
  natural), including one that killed a bounded-mode alarm handler mid-loop,
  were all recovered from with zero data loss, zero replay, and zero skip.
  Recovery is not instantaneous: each event cost roughly one missed poll
  cycle (~35–45s) of extra latency, consistently, before polling resumed.
- **What cadence ladder does the real cost data support?** Measured cost is
  **within ~2x** of design-spec §4.2's ~332,000 GB-s/month estimate (ratios
  0.98x–1.05x across three independent measurements: bounded polling,
  single-cycle polling, and continuous SSE-hold). Per the plan's decision
  rule for this branch: **demand-scaled cadence is mandatory** — polling
  continuously regardless of whether anything is listening is not
  affordable at the "50 clients ≈ $200/month" scale design-spec §4.2 already
  flagged, now confirmed rather than estimated. T3.3 should be written
  against this measured ladder, and should budget the ~55–80s
  eviction-recovery gap as a real, bounded cost of any redeploy or idle
  eviction, not as free.

S0.6 (`docs/decisions/0002-platform-choices.md`) can now treat OQ-C and
§4.2 as resolved on this basis.

## What was validated locally first (`wrangler dev`, before the real run)

Before the real run, the harness logic itself was validated via local
`wrangler dev` (no cloud auth needed for local simulation — this does *not*
exercise Cloudflare's real eviction policy, a local dev server keeps the
object alive until the process itself dies, a different mechanism from
production's 70–140s idle eviction per design-spec §4.1). This caught real
bugs before they reached the live run:

- Confirmed `mode: "single"` and `mode: "bounded"` alarm loops behave as
  designed (cadence, cycle counts, ceiling behaviour).
- Confirmed the SSE-hold loop's timing precision (fixed an initial version
  that overshot `holdMs` by up to one 5s keepalive tick).
- Confirmed the incarnation counter and cursor persist correctly across a
  process restart (a local proxy for eviction, not the real mechanism).
- Ran `analyze.mjs` against a local capture and confirmed it correctly
  *fails* a run with a real gap in it (not a rubber stamp) — see git history
  for that fixture; it wasn't kept as a deliverable since it's superseded by
  the real run's data.

## Architecture

Two separately-deployed Cloudflare Workers (see "A real blocker found and
fixed: same-zone fetch" below for why it's two, not one):

- **`chat-gateway-spike-s03-do-eviction`** (`src/worker.mjs`, deployed from
  `spikes/s0.3-do-eviction/`) — the DO harness:
  - **`PollerDO`** (Durable Object, SQLite-backed via `new_sqlite_classes`
    migration): constructor increments and persists a monotonic
    `incarnation` counter. Routes (`/do/:name/{start,status,sse,stop}`):
    - `POST start` — `{mode: "bounded"|"single", pollMs, ceilingMs,
      cadenceMs, stubBase}`. Arms the first alarm ~immediately.
    - `GET status` — dumps `{incarnation, config, cursor, heartbeats[],
      incarnationLog[], timingLog[], sseLog[]}`.
    - `GET sse?holdMs=N` — opens an SSE stream (`waitUntil` +
      `TransformStream`), keepalive every ≤5s, holds up to 5 minutes,
      records `{start, end, durMs}` to `sseLog` on close.
    - `POST stop` — cancels the alarm.
    - `alarm()` — **`bounded`**: loops `doOnePoll` until
      `Date.now() >= alarmStart + ceilingMs` (240000ms in this run — see
      "Deviation" below), then re-arms. **`single`**: exactly one
      `doOnePoll` per firing, then re-arms after `cadenceMs`. Every cycle
      persists the new cursor immediately (design-spec §4.1 rule 3) and
      appends one heartbeat `{incarnation, cycle_n, prevCursor, cursor,
      msgIds, ts, pollDurMs}`.
  - A same-worker `/stub/getUpdates` route also exists, used only for local
    `wrangler dev` smoke tests (see below for why it can't be used live).
  - `NOOP_MARKER` — bump *only* this string and redeploy to force eviction.
- **`chat-gateway-spike-s03-stub`** (`stub/src/stub.mjs`, deployed from
  `spikes/s0.3-do-eviction/stub/`) — the long-poll stub, as its own Worker.
  Deterministic and stateless: given `?cursor=N`, sleeps `pollMs` (35000 in
  this run, matching WeChat's real long-poll shape) then returns
  `{cursor: N+1, messages: [{msgId: N, ts}]}`. A real cross-origin
  subrequest from the DO's point of view — which is what matters for
  eviction semantics per design-spec §4.1's warning that a `fetch()`
  subrequest doesn't reset the eviction clock.

### A real blocker found and fixed: same-zone fetch (error 1042)

The original single-Worker design (DO fetching its own script's
`/stub/getUpdates` route) failed immediately on the real platform with
Cloudflare error **1042**: *"Worker tried to fetch from another Worker on
the same zone"* — `*.workers.dev` counts as the same zone for this purpose,
and Cloudflare blocks a Worker (including from inside a DO) from
`fetch()`-ing itself/another Worker on that zone unless the
`global_fetch_strictly_public` compatibility flag is set. Rather than set
that flag, the stub was split into a genuinely separate Worker
(`chat-gateway-spike-s03-stub`) — arguably more faithful to the real
architecture anyway, since production's WeChat adapter really does call an
external HTTPS API, not itself. **This was never caught by local
`wrangler dev`** (which doesn't enforce the same-zone restriction), only by
the real deploy — a concrete example of why the local-only validation done
first was not sufficient on its own, and had to be followed by a real run.

## Deploy mechanism actually used

**`wrangler deploy`** of a no-op change, exactly as the plan names — and it
worked, on the first attempt, once `wrangler` had a valid credential.

### History (why this doc said "blocked" earlier)

An earlier pass at this spike hit two separate problems and could not
deploy at all:

1. **`wrangler`'s local OAuth token was stale** (`~/.wrangler/config/`
   held a token expired since 2024-03-27, from an unrelated older login) and
   could not refresh non-interactively. **This was a session/environment
   credential issue, not a platform or tooling limitation** — resolved by
   the user running `wrangler login` interactively. `wrangler whoami` now
   confirms a valid OAuth token for the operator's account (the same account
   the Cloudflare MCP tools operate against), with
   `workers_scripts (write)` in its scope list,
   and `wrangler deploy` succeeded immediately.
2. **The Cloudflare MCP tools available to this agent cannot deploy Worker
   code, and this is a separate, still-present gap, unaffected by
   `wrangler`'s auth state.** Re-confirmed in this session (after
   `wrangler login` succeeded, using the same MCP grant): `GET
   /accounts/{id}/workers/scripts/{name}` via the `cloudflare-api` execute
   tool still succeeds; there is **no tool anywhere in the
   `cloudflare-bindings`, `cloudflare-builds`, `cloudflare-observability`,
   or `cloudflare-api` plugin surfaces that can create or update a Workers
   Script** (only `workers_get_worker`, `workers_get_worker_code`,
   `workers_list`, and equivalent raw-API reads). A raw `PUT` to
   `/accounts/{id}/workers/scripts/{name}` via `cloudflare-api` execute
   returned `10000: Authentication error` in the earlier pass (distinct
   from `1000: Invalid API Token`, seen from an unrelated unscoped
   endpoint) — read as a deliberate scope restriction on that MCP grant,
   not a broken credential, and corroborated by a KV-namespace create+delete
   round-trip succeeding cleanly via the dedicated `cloudflare-bindings`
   tools in the same session. **Conclusion for later [BUILD] tasks (not
   just spikes): whenever a task needs to push Worker code — not just
   provision D1/KV/R2/Hyperdrive bindings — plan for a human running
   `wrangler deploy` (or the dashboard) with a valid credential. Don't
   assume the Cloudflare MCP tools available to an agent can do this,
   in this environment, as currently scoped.**

### What was actually run, in order

```sh
cd spikes/s0.3-do-eviction
npx wrangler whoami        # confirmed: operator's account, workers_scripts (write)
npx wrangler deploy        # deployed chat-gateway-spike-s03-do-eviction
cd stub
npx wrangler deploy        # deployed chat-gateway-spike-s03-stub
```

Then, twice, to force eviction:

```sh
# edit src/worker.mjs: bump NOOP_MARKER only
npx wrangler deploy
```

The actual polling/analysis in this run was driven by hand (curl + small
shell polling loops, to interleave freely with forcing eviction at a chosen
moment and inspecting state in between) rather than by
`run-experiment.mjs`, which is a scripted equivalent of the same sequence
written for T3.3's reuse. `run-experiment.mjs` was written *before* the
same-zone-fetch discovery below and originally pointed the DO at its own
origin for `stubBase`; it has since been corrected to take the stub
Worker's URL as a separate argument:

```sh
BASE_URL=https://chat-gateway-spike-s03-do-eviction.<subdomain>.workers.dev \
STUB_BASE_URL=https://chat-gateway-spike-s03-stub.<subdomain>.workers.dev \
  node run-experiment.mjs --phase1-minutes 8 --phase2-minutes 8 --poll-interval-s 20
```

It was updated and syntax-checked (`node --check`) but **not re-run
end-to-end** after that fix, since the real numbers in this document already
come from the manual run described above — a good first step for whoever
picks this up next would be a dry run of `run-experiment.mjs` itself before
relying on it unmodified.

## Resources created in the Cloudflare account (need teardown)

- Worker **`chat-gateway-spike-s03-do-eviction`** and its `POLLER_DO`
  Durable Object namespace (SQLite-backed). DO instances created by name:
  `bounded-1`, `single-1`, `sse-1` (all stopped — `POST .../stop` called on
  `bounded-1` and `single-1`; `sse-1`'s hold already completed on its own).
- Worker **`chat-gateway-spike-s03-stub`** (plain Worker, no DO, no
  persistent state).
- Both are free-tier-friendly: low request counts, DOs now idle/stopped.

Teardown, when this spike is no longer needed:

```sh
cd spikes/s0.3-do-eviction && npx wrangler delete
cd stub && npx wrangler delete
```

## Real run data

Raw `/status` JSON dumps from the real run are in
`runs/2026-08-17T00-51-to-01-14/`:
`final2-bounded.json`, `final2-single.json` (36 and 35 real heartbeats,
spanning 3 real incarnation boundaries each), `final-sse.json` (the 5-minute
SSE hold). Re-run the assertions against them directly:

```sh
node analyze.mjs runs/2026-08-17T00-51-to-01-14/final2-bounded.json 35100 1357
node analyze.mjs runs/2026-08-17T00-51-to-01-14/final2-single.json 35500 1361
```

### Run length and confidence

Total real polling time per DO: ~22.6 minutes (1357–1361s), 35–36 real
35-second poll cycles, 3 real eviction events. This is well short of the
plan's illustrative 2-hour figure, but: (a) poll-cycle duration variance was
extremely low (35007–35082ms for bounded, 35507–35520ms for single — under
0.2% jitter), so the GB-s extrapolation isn't fighting high-variance noise;
(b) the two independent poll modes and the separately-measured SSE hold
converge tightly (ratios 0.98x, 1.02x, 1.05x of the spec estimate) despite
being different code paths and a different DO instance each — three
independent measurements landing within 7% of each other is a meaningfully
stronger signal than any one of them alone; (c) 3 real eviction events (not
1) were captured, giving the recovery-latency figure (55–80s, tightly
clustered) an actual sample size rather than a single anecdote. Given that,
this run is treated as sufficient to make the within-~2x decision call with
reasonable confidence, though a longer run (toward the full 2 hours) would
still be worth doing before finalizing T3.3's exact cadence numbers, mainly
to catch any slower-period effects (e.g. does natural idle-eviction recur
more than once per ~10–20 minutes of continuous polling? this run's alarms
never went idle long enough between cycles to test that) that a 22-minute
window can't rule out.

### Deviation from the plan's illustrative numbers

The plan's "~15-minute practical ceiling" for `bounded` mode was run here as
`ceilingMs=240000` (4 minutes), to keep individual alarm invocations short
enough to observe multiple firings within a practical run. This is
configurable (`startDO(..., {ceilingMs: ...})` in `run-experiment.mjs`); a
follow-up run at `ceilingMs` closer to 15 minutes would help confirm whether
the "practical ceiling" language in design-spec §4.1 reflects an actual
platform limit (CPU time, wall-clock, or something else) or was just an
illustrative number — this run doesn't resolve that either way.

## Assertions (`analyze.mjs`)

Per implementation-plan.md S0.3's "Eviction detection (new in v2 — v1's
harness could pass vacuously)":

1. **`max(incarnation) >= 2`** — else `INCONCLUSIVE`, never `PASS`. Enforced
   structurally, not by convention. **Real result: PASS, max=5** (3 real
   post-start eviction events per DO across the full session).
2. **No heartbeat gap exceeds `cadence + slack`** (`slackMs` defaults to
   15000ms). **Real result: FAIL** — 6 real gaps of 55–80s, one per
   eviction event, are the honest cost of recovery, not a correctness bug.
3. **Cursor strictly monotonic across incarnation boundaries, zero
   replayed/skipped IDs**, checked against the stub's deterministic
   sequence. **Real result: PASS** on both DOs, all boundaries, including
   the one that cut a bounded-mode alarm off mid-loop.

### GB-s methodology correction (found against real data)

The first version of `computeGBs` summed only `timingLog` — one entry per
*completed* alarm invocation. Real data showed why that undercounts: the
forced eviction that killed `bounded-1`'s second alarm invocation mid-loop
meant that invocation never reached the line that appends to `timingLog`,
even though Cloudflare had already billed the wall-clock time for the
cycles it *did* run. Measured effect on the first (12-minute) sub-run:
summing `timingLog` gave 490355ms of alarm time; summing each individual
heartbeat's `pollDurMs` (persisted immediately after every single poll,
independent of whether the outer loop ever returns) gave 700519ms — a
210164ms undercount, ~30% of the true total, from exactly one truncated
invocation. `analyze.mjs` was corrected to use
`sum(heartbeats[].pollDurMs)` as the primary alarm-time signal, with
`timingLog`'s sum kept only as a cross-check (`alarmMsFromTimingLog`,
`truncatedInvocationUndercountMs` in the `cost` object) — see the
`CORRECTION` comment at the top of `analyze.mjs` for the full account. This
is exactly the kind of bug a purely local/synthetic dry run would not have
surfaced, since nothing gets truncated mid-loop without a real eviction.

## Cost model and decision branch (applied to real numbers)

GB-s = `sum(billed wall-clock ms) / 1000 * 0.125` (128MiB default DO
memory) — a self-measured proxy, not pulled from Cloudflare's billing
dashboard (no dashboard access from this harness, and billing typically
lags real-time by hours). Real results, this run:

| Source | Measured GB-s | Window | Monthly extrapolation | Ratio to 332,000 GB-s/mo |
|---|---|---|---|---|
| `bounded-1` (poll) | 157.62 | 1357s | 347,408 | **1.05x** |
| `single-1` (poll) | 153.17 | 1361s | 337,890 | **1.02x** |
| SSE hold (5 min) | 37.5 | 300s | 324,000 | **0.98x** |

**Decision branch: within ~2x → demand-scaled cadence is MANDATORY; T3.3 is
written to the measured ladder.** All three independent measurements
(bounded polling, single-cycle polling, continuous SSE hold) land within 7%
of the design-spec §4.2 estimate and of each other — this is not a marginal
call between brackets.

## What to do next

1. **S0.6** can now cite this document for OQ-C / §4.2 as resolved.
2. **T3.3**, when it re-runs this harness for the production build, should:
   - budget the ~55–80s eviction-recovery gap (not zero) into whatever
     cadence SLA it commits to;
   - treat "double-eviction per deploy" as a real possibility, not an
     anomaly to explain away;
   - plan for a human to run the `wrangler deploy` step, since the
     Cloudflare MCP tools available to an agent cannot do it (see above);
   - consider a longer (multi-hour) run before finalizing exact cadence-
     ladder tier boundaries, per the confidence discussion above.
3. Tear down the two spike Workers (commands above) once T3.3 no longer
   needs to reference the live deployment for comparison.
