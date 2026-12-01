# Chat Gateway — Implementation Plan (v2, targeting design-spec v0.2)

Status: **proposed**. Companion to `docs/design-spec.md` (v0.2) and `CLAUDE.md`.
This document is *only* about sequencing, contracts, and acceptance — it does not
restate or revise the design. Where it recommends deviating from the spec it says
so explicitly and marks it `DEVIATION`, which per `CLAUDE.md` §4 means the spec
amendment lands **before or with** the code, never after.

**Revision note (v1 → v2).** v1 was audited by an independent reviewer against
the spec and `CLAUDE.md`. Changes made in response, kept visible rather than
silently overwritten: S0.2 was on the critical path but absent from the schedule
and S0.1 was unbounded (now scheduled and timeboxed, plan §5); `connect()` could not
express §11's interactive pairing, exactly the flaw the v0.1 spec review caught
for `sendMessage` (C1.3 now carries a pairing sub-interface, and `capabilities.typing`
now has a method to satisfy); C1.1 was missing four columns downstream tasks
require; T4.1's router-drift guard would have gone red the moment auth landed
(C1.2 now has a three-part route registry); S0.3's eviction harness could pass
vacuously (now has an incarnation counter and an INCONCLUSIVE verdict); "Phases
1–4 are 100% reusable if OQ5 fails" was overstated (now an explicit
survives/written-off table); S0.5 had no contingency branch; T5.3 was four tasks
under one ID.

**Revision note (v2 → v2.1).** Round-2 review found that the C1.3 pairing fix
created a dependency cycle (C1.3 FINAL required a test powered by T3.1, which
required Phase 1 FINAL), that plan §2's "T3.3 is scheduled behind G1" claim
contradicted the schedule, which put it before G1, and that three section numbers
collided across documents. Fixed in plan §4 (PROVISIONAL is now defined
semantically, and C1.3's expressibility test moved onto a contract-local stub),
by deferring T3.3 past the G1 decision point, and by the reference convention
below.

**Section-reference convention.** A bare `§N` always refers to
`docs/design-spec.md`. References to *this* document are written **`plan §N`**;
references to the working instructions are written **`CLAUDE.md §N`**. This
matters because both documents have a §4.2 and a §5 that mean different things.

Three rules govern the whole plan and are enforced task-by-task below:

1. **Contracts before implementation.** Phase 1 produces reviewable interface
   artifacts (DDL, OpenAPI/JSON Schema, typed TS interfaces, RPC/SSE envelopes).
   No implementation task starts until every contract it names is **FINAL** —
   with exactly two documented exceptions, governed by plan §4. Implementation
   tasks *implement* a contract; they never invent shapes.
2. **Tests first, always.** Every `[BUILD]` task is written red → green →
   refactor. Each states **Tests first** (assertions written and failing before
   implementation) then **Implementation**. "Done when" is always *"the listed
   tests pass"*, never prose.
3. **`CLAUDE.md` process is part of the plan, not adjacent to it.** Every
   `[BUILD]` task in this plan qualifies for the `CLAUDE.md` §3 post-feature
   review loop — all of them touch the adapter interface, a Durable Object, D1
   schema/migrations, auth/scope enforcement, crypto/redaction, queue semantics,
   or a public REST/MCP surface, which `CLAUDE.md` §3.1 says qualify *at any
   size*. **Each phase ends with a `CLAUDE.md` §5 drift check before the next
   phase begins**; drift checks
   are not run per-commit. Tasks marked `[OPS]`, `[CONTRACT]`, `[SPIKE]`, or
   `[DECISION]` are loop-exempt (their deliverable is a written artifact, which
   is itself the review) — but a `[CONTRACT]` artifact still needs a human
   reviewer to mark it FINAL, and `[SPIKE]` output still gets read before
   anything depends on it.

Task markers: **[SPIKE]** (throwaway; answers a question; TDD-exempt, see
plan §3.4),
**[CONTRACT]** (reviewable artifact, no runtime code), **[BUILD]** (production
code, strict TDD, review-loop-qualifying), **[OPS]** (drill, measurement, or
review; deliverable is a written result, not code), **[DECISION]** (a ruling).

---

## 0. Ground truth: what actually exists today

Checked live against the Cloudflare account attached to this session (2026-08-16):

| Resource | State |
|---|---|
| Workers | 2 unrelated (`tortoise`, `tortoise-development`) — no name collisions |
| D1 databases | **none** — every database in §10 is greenfield |
| R2 buckets | **none** — R2 has never been enabled on this account |
| KV namespaces | 4 unrelated (`OPENAI*`, `SENDGRID*`) — no collisions |
| Repo | `CLAUDE.md`, `docs/design-spec.md`, `LICENSE`, `README.md`. No code, no `package.json`, no wrangler config. |

Consequences folded into Phase 2: R2 needs first-time enablement (a subscription
step, not just a bucket create), and Queues (§10) requires the Workers **Paid**
plan — confirm before any task depends on a queue.

Three platform facts verified against current Cloudflare docs, because the plan's
shape depends on them:

1. **A plain `fetch()` subrequest never keeps a Durable Object alive** — the
   lifecycle docs state this explicitly; only outbound *TCP/WebSocket*
   connections defer eviction, and only for up to 15 minutes. This confirms
   §4.1: a long-poll adapter built on `fetch()` genuinely must be alarm-driven.
2. **The alarm handler has a ~15-minute ceiling** — the "practical ceiling" §4.1
   step 2 gestures at, and a hard bound on one alarm firing's work.
3. **`node:crypto` is fully supported** under `nodejs_compat`, and for
   `compatibility_date >= 2026-08-04` (today qualifies) `nodejs_compat` and
   `nodejs_compat_v2` are **on by default**. §14's "decide `nodejs_compat`
   explicitly" is largely moot — but AES-128-**ECB** and MD5 availability in
   `workerd`'s OpenSSL build still needs S0.4, not an assumption.

---

## 1. Open-question dependency register (§15)

No task silently answers one of these (`CLAUDE.md` §2). Each is **BLOCKING**
(work stops until a human rules) or **DEFERRABLE** (a stated assumption lets work
proceed, with the cost of being wrong bounded and named).

| ID | Question (spec ref) | Ruling needed by | Status | Assumption to proceed |
|---|---|---|---|---|
| **OQ5** | `iLink-App-Id` / multi-tenant ToS viability (§12 risk 1, §15 Q5) | **End of Week 4** (see plan §5); hard gate on Phase 5 | **RESOLVED (2026-08-17) by product-owner risk-acceptance ruling — gate G1 is open.** See `docs/decisions/0001-ilink-viability.md` addendum. Not a Tencent/OpenClaw confirmation — desk research found none available; the user accepted the risk given a personal/small-scale intended deployment, not broad public commercial multi-tenant use. Re-open OQ5 if scale grows past that. | Proceed under the generic `iLink-App-Id: "bot"` (no alternate registration path exists per the memo's evidence). §12's WeChat-specific risks (app-id/ToS, end-user ban exposure) remain live and are accepted, not resolved. |
| **OQ2** | Human login: password vs upstream IdP (§7.1, §15 Q2) | Before T7.1 | DEFERRABLE to end of Phase 6 | **C1.4** defines a `SessionProvider` interface; ship email+password as the reference implementation, an IdP as a second one. Safe because §7 already separates human login from the OAuth AS, and the seam is contract-fixed in Phase 1. |
| **OQ4** | Per-client rate limits: platform- or gateway-imposed, and who owns the counter (§12, §15 Q4) | Before T6.3 | DEFERRABLE to Phase 5 | Conservative gateway-side ceiling in the client DO using DO-storage counters (§10) from day one; platform limits are additional discovered constraints. Safe: a too-strict ceiling degrades throughput but cannot corrupt state; no ceiling risks §12's end-user ban. |
| **OQ6** | Expose `allowFrom` management to end users? (§15 Q6) | Before T10.3; **schema shape frozen at C1.1** | DEFERRABLE to Phase 5 | C1.1 stores `allow_from` as an N-capable list; phase-1 behaviour is **owner-only** and no API mutates it. Safe: only a UI plus one endpoint is added later, and §2's "no adding contacts" non-goal makes the restrictive default conservative. |
| **OQ-A** | Voice: transcode SILK or pass raw bytes (§14) | Before T5.5; **affects C1.2 media content types** | DEFERRABLE | Pass raw SILK through as an opaque attachment (`audio/silk`). Safe: `silk-wasm` against the 10MB bundle limit is real risk with no phase-1 payoff, and passthrough is forward-compatible. |
| **OQ-B** | Does the gateway own `needs_reauth` email, or defer to subscribers (§11) | Before T6.4; **affects C1.5 webhook events** | DEFERRABLE | Emit the `client.needs_reauth` webhook and surface UI status; no gateway-sent email in phase 1. |
| **OQ-C** | "One DO per client, always-on" default (§4.2) | Before T3.3 (now scheduled after the G1 decision point, plan §5) | **Answered by design; validated by S0.3** | Demand-scaled alarm cadence from day one (§4.2's own recommendation), never a fixed hot loop. S0.3's cost branches (below) can overturn even this. |
| **OQ-D** | History persistence for phase-2 platforms (§15 Q3 remainder) | Phase 13 | DEFERRABLE — out of phase-1 scope | WeChat forces full persistence (§6); C1.1 is platform-agnostic so a "short buffer" mode is a retention policy, not a migration. |
| **OQ7** | `notifystart` keepalive cadence vs. demand-scaled polling (§15 Q7, new from S0.2) | Before T3.3/T5.x | DEFERRABLE to Phase 5 | Send `notifystart` on its own fixed short interval, independent of `getUpdates` cadence — decay window observed empirically as "a few minutes" during S0.2 but not precisely measured; T3.3/T5.6 should measure it properly and size the interval, not guess. |

---

## 2. Gate G1 — the launch-blocking gate, and what a negative outcome actually costs

**Status: OPEN as of 2026-08-17**, by product-owner risk-acceptance ruling —
see `docs/decisions/0001-ilink-viability.md` addendum. This is *not* a
Tencent/OpenClaw confirmation (desk research found none obtainable); the user
accepted the residual ToS/ban-exposure risk given a personal/small-scale
intended deployment, and asked that OQ5 be re-opened if usage grows past that
scale. §12's WeChat-specific risks remain live and are carried, not resolved.
Phase 5 (WeChat adapter) and S0.2 (fixture recording, previously G1-gated
because it touches the live service) may now proceed. The rest of this
section (the negative-outcome cost table) stays in the plan **unexecuted but
current** — if OQ5 is later re-opened and resolves negative, this is still
the correct pivot.

Original gate condition, retained for reference: **no Phase 5 task starts
until OQ5 is answered in writing** (`CLAUDE.md` §2). Phase 4, the
MockAdapter-backed API vertical slice, was deliberately designed G1-independent
regardless of how G1 resolved.

If OQ5 is re-opened later and resolves negative, pull Phase 13 forward: Telegram Bot API becomes the
phase-1 adapter (§6 rates it materially lower-risk: `roster: true`,
`history: true`, webhook-driven rather than long-poll). **v1 of this plan claimed
Phases 1–4 would then be "100% reusable." That was overstated** — the pairing and
poll-loop work is genuinely WeChat-shaped:

| Survives a negative OQ5 | Written off (WeChat-specific) |
|---|---|
| C1.1 minus the WeChat columns (`ilink_*`, `base_url`, `get_updates_buf`) | **C1.5b** — the pairing SSE event union is QR-scan-shaped (`qr_issued`, `qr_refreshing`, `verify_code_required`, `redirecting`); Telegram pairing is a pasted bot token |
| C1.2, C1.3, C1.4, C1.6 (the interfaces are the point) | T3.1's fake **pairing** machine (the rest of `MockAdapter` survives) |
| Phase 2 in full | **T3.3's alarm-driven cadence ladder** — phase-2 platforms are webhook-driven, so the §4.1 pattern and its §4.2 cost ladder do not apply. This is the riskiest milestone in the plan *and* the least transferable. |
| Phase 4 in full (MockAdapter-backed) | All of Phase 5 |
| Phases 7, 8, 9 in full (auth, API completion, MCP) | T10.2 (pairing SSE UI) |
| T3.2, T3.4 (DO skeleton, inbound queue path) | T6.2's interest wiring, insofar as it exists to control poll cadence |

Two structural consequences follow, and **both are scheduling commitments, not
just observations**:

1. **C1.5b is split out of C1.5** and is one of the two contracts permitted to
   remain PROVISIONAL past the Phase 1 barrier (plan §4), so a negative OQ5
   discards one annex rather than reopening a FINAL contract.
2. **T3.3 is scheduled *after* the G1 decision point** (plan §5, Week 5), not
   before it. v2 asserted this while the diagram still placed all of Phase 3 in
   Weeks 3–4; the schedule, not the sentence, was wrong. T3.3 is simultaneously
   the riskiest milestone in the plan and the least transferable work in it, so
   it should not be built until we know whether it transfers. This costs nothing:
   T3.3's only dependents are T5.3, T6.2, and T11.4 — all post-G1 — and **no
   Phase 4 task depends on it**, so the G1-independent vertical slice proceeds on
   its original schedule. T3.1, T3.2, and T3.4 stay in Weeks 3–4.

---

## 3. Testing strategy — what "tests first" concretely means here

### 3.1 Test tiers

| Tier | Runner | Real dependencies | Used for |
|---|---|---|---|
| **L0 — pure** | Vitest, plain Node | none; everything injected | All decision logic: pairing state reducer, poll-cadence policy, scope/grant matrix, idempotency rules, capability gating, redaction, ciphertext-size math, message normalisation. **The majority of the codebase must be L0-testable — a design requirement, not a testing preference.** |
| **L1 — workerd/Miniflare** | `@cloudflare/vitest-pool-workers` | local D1, R2, KV, Queues, DO; `runInDurableObject`, `runDurableObjectAlarm`, `SELF.fetch` | Binding-level behaviour: migrations and constraints, DO storage persistence, alarm re-arm, queue producer/consumer wiring, routing, SSE framing. |
| **L2 — deployed dev env** | soak/characterisation harness against `chat-gateway-*-dev` | real D1/R2/Queues/DO on Cloudflare; **external platform faked by a stub Worker** | What Miniflare does not reproduce: genuine 70–140s eviction, the ~15-min alarm ceiling, billed duration, cold-start rehydration. |
| **L3 — live external** | manual / nightly, never CI-gating | real iLink + a throwaway WeChat account | Protocol conformance and fixture recording only; its job is to detect fixture drift, not to provide coverage. |

### 3.2 Where TDD is straightforward

Pure logic, ordinary red-green-refactor, all L0: OAuth scope and enumerated-grant
checks (T7.4), idempotency semantics (T4.3/T4.4), capability gating and the 501
path (T3.1/T5.7), redaction (T2.5), the error taxonomy (T2.7), the pairing
**reducer** (T5.2), the cadence **policy** (T3.3), AES/MD5 size arithmetic
(T5.5). Each is pure because we are choosing to structure it that way.

### 3.3 Where TDD is hard — the required strategy

- **DO alarm / eviction / cost (§4.1, §4.2).** You cannot unit-test eviction.
  Split it: a pure `nextPollPlan(state, now, interest)` (L0, fully TDD'd) plus a
  thin driver that only applies the plan. The driver gets L1 tests via
  `runDurableObjectAlarm()` and explicit instance-discard. Real eviction and
  billing get the **L2 characterisation harness delivered by S0.3 before T3.3's
  implementation exists** — with an incarnation counter so a green run cannot be
  vacuously green (S0.3).
- **WeChat long-poll and pairing against a real external API (§11, §14).** Three
  layers: (a) an `IlinkTransport` seam (C1.3) is the only thing touching the
  network, so protocol behaviour above it is L0-tested against **fixtures
  recorded by S0.2**; (b) a stub Worker replays those fixtures — errors and
  redirects included — for L1/L2; (c) one L3 smoke suite, manual. Any transition
  S0.2 could not record live is marked `@unvalidated` in code and release notes;
  synthetic tests never imply coverage of an unobserved protocol state.
- **D1 / R2 / Queues.** Never hand-mock bindings. L1 with real local emulation
  gives real constraint violations, which hand-mocks silently miss.
- **SSE / pairing stream (§11).** Event *sequence* comes from the pure reducer
  (L0); framing, reconnect, and close behaviour is L1 via `SELF.fetch`.
- **Cost.** Not testable — measured. S0.3 sets the baseline and the decision
  rules; T11.4 runs the ongoing measurement.

### 3.4 What is exempt

Phase 0 spikes only. Throwaway, deleted or archived when their question is
answered, never imported by production code (enforced by T2.1). Their obligation
is **artifacts**: fixtures, golden vectors, harnesses, measurements that later
phases' tests consume.

### 3.5 CI enforcement

The pipeline fails on: any L0/L1 failure; **line coverage below 90% in
`packages/core` and 85% in `packages/adapters/*`, ratcheting upward only** (an
explicit threshold, because an unnumbered "no regression" gate is unenforceable);
contract drift (T8.3's router↔OpenAPI check, C1.3's type-level tests, T2.4's
schema-drift check); a `console.*` outside `SafeLogger`; a content-returning
route without an audit write; any `DELETE` path on
`messages`/`contacts_cache`/`audit_log`; a hardcoded `iLink-App-Id` literal.

---

## 4. Contract status: FINAL, PROVISIONAL, and what each permits

Every Phase 1 contract is marked **FINAL** at the barrier **except two**:

1. **C1.3's `IlinkTransport` annex** — the WeChat-specific transport shape
   (headers, body envelope, redirect handling). PROVISIONAL until S0.2's fixtures
   land, because freezing an observed-traffic contract with zero observed traffic
   is how §14's transcription errors become code. The *platform-agnostic* body of
   C1.3 — including the pairing sub-interface — goes FINAL on schedule.
2. **C1.5b (pairing SSE union)** — PROVISIONAL until G1 resolves (plan §2),
   because a negative OQ5 discards it wholesale.

**What PROVISIONAL means (corrected in v2.1).** v2 said a PROVISIONAL contract
"blocks only the tasks that name it," enumerated as T5.1/T5.2 and T10.2. That was
both wrong by omission — T3.1 also names C1.5b — and wrong in kind, since an
enumerated list silently misclassifies any task added later. The rule is now
semantic:

> A PROVISIONAL contract **may be built against**. Consumers implement against
> the current draft and re-run their suites if it is amended, absorbing the
> delta. Only tasks whose output is **expensive to redo** wait for FINAL.

Applied: **T5.1 and T5.2 wait** for the annex (their entire Tests-first layer is
fixture-bound; rewriting it discards the adapter's TDD foundation) and **T10.2
waits** for C1.5b (rendered states and reconnect behaviour across a changed event
union is a UI rewrite). **T3.1 does not wait** — `MockAdapter`'s event emitters
are cheap to amend, and blocking it would stall Phase 3 behind a Week-4 gate for
no benefit.

**No contract's FINAL status may depend on implementation-phase work.** C1.3's
pairing-expressibility test therefore runs against a **contract-local reference
stub shipped inside `contracts/`** as part of the C1.3 deliverable — not against
`MockAdapter`. v2 had C1.3 FINAL requiring a test powered by T3.1, which required
Phase 1 FINAL: a cycle in which no task could legally start. T3.1 re-runs that
same test against the production `MockAdapter` as a regression, which is where it
belongs.

---

## Phase 0 — Decisions and de-risking spikes

Throwaway code in `spikes/<id>/`, excluded from the production build.

### S0.1 [SPIKE/DECISION] iLink App-Id and ToS viability — **gate G1, timeboxed**
- **Produces**: `docs/decisions/0001-ilink-viability.md`.
- **Implements**: §12 risk 1, §15 Q5.
- **Work**: `docs.openclaw.ai` on app-id registration and terms; inspect
  `Tencent/openclaw-weixin@cef0bfc3` for any registration path beyond the
  hardcoded `"bot"`; direct outreach to Tencent/OpenClaw for a ruling on
  third-party, commercial, multi-tenant operation.
- **Timebox (new in v2)**: **10 business days from first outreach**, and no later
  than the end of Week 4 regardless. On expiry the memo is filed as **"no answer
  obtainable"**, which plan §1 defines as a *negative* result: G1 stays shut and
  the Telegram-first branch in plan §2 triggers. Document-review findings that arrive
  before the deadline can close it early — a clear "not permitted" is as
  actionable as a clear "permitted" and should be filed the day it is found.
- **Done when**: the memo states one of {permitted with own app-id / permitted
  under generic id / not permitted / no answer obtainable}, with evidence, and a
  named decision to proceed, pivot, or stop. If the answer is *permitted with own
  app-id*, the memo must also record where that ID comes from operationally,
  because T2.2 and T5.1 treat it as per-environment config, not a constant.
- **Depends on**: nothing. Start day 1.

### S0.2 [SPIKE] iLink protocol conformance + **fixture recording** — G1-gated, critical path

**Status: done (2026-08-17).** Run live against the real service with a real
WeChat account, immediately after G1 opened. Full findings, seven real
protocol corrections (now folded into `docs/design-spec.md` §14), and the
fixture corpus are in `spikes/s0.2-fixture-recording/README.md`. Headline:
every correction was a case that returned HTTP 200 while silently doing
nothing visible client-side — the protocol gives no error signal for a wrong
field, wrong encoding, or wrong HTTP method on send/media paths. `wait`,
`confirmed`, `expired`, `getupdates` with and without messages, one send,
and one full media round trip (upload → CDN → **visually confirmed rendered
in WeChat by the human operator**, after fixing four separate silent-failure
bugs found live) are all covered. `need_verifycode` and `scaned_but_redirect`
were not reproduced (normal pairing never triggered them) — marked
unrecorded, `@unvalidated` per plan §3.3. New open question filed: §15 Q7 /
plan §1 OQ7 (`notifystart` keepalive cadence vs. demand-scaled polling —
the WeChat client's "connected" indicator decays over real time and needs
refreshing independent of message-poll cadence).

- **Produces**: a Node script running the §14 pairing flow, one `getupdates`
  cycle, one text send, one media round trip — and `fixtures/ilink/*.json`:
  recorded, redacted request/response pairs for every state reached, plus a
  README listing states that could **not** be reproduced.
- **Implements**: §14 pairing flow and messaging table, §3.
- **Scheduling (new in v2)**: **starts the day G1 opens**; must complete **at
  least 5 working days before T5.1 begins**, because T5.1/T5.2's entire
  Tests-first layer replays this corpus and C1.3's transport annex cannot go
  FINAL without it (plan §4). If G1 opens late, T5.1 slips by the same amount —
  this edge is drawn explicitly in plan §5's diagram rather than left implicit.
  **Waived (decision 0005, 2026-08-20, explicit user direction)**: T5.1 may
  start 2026-08-20, 4 working days before the buffer would otherwise clear
  (2026-08-24) — see `docs/decisions/0005-s0.2-lead-time-waived.md` for why
  the buffer existed, what specifically stays unverified as a result
  (`need_verifycode`/`scaned_but_redirect`, both already `unrecorded`/
  `@unvalidated` below), and the new production-detection requirement this
  waiver is conditioned on (folded into T5.2's entry).
- **Done when**: a real QR scan yields `bot_token`/`ilink_bot_id`/
  `ilink_user_id`; an inbound message is observed; a reply is delivered; and the
  corpus covers at least `wait`, `expired` + refresh, `confirmed`, `getupdates`
  with and without messages, one send, one media upload — and, if reproducible,
  `need_verifycode` and `scaned_but_redirect`. Unreproduced states are listed as
  **unrecorded**, which is what T5.2 marks `@unvalidated`.
- **Depends on**: S0.1 (G1 open).
- **Why it matters**: §14 is transcribed from source, not observed traffic. The
  states most likely to be wrong are exactly the ones that make T5.2 and T10.2
  hard, and this corpus is what makes TDD of the adapter possible at all.

### S0.3 [SPIKE] DO alarm/eviction/cost characterisation — **riskiest early milestone**
- **Produces**: measurements; **the L2 soak harness** that becomes T3.3's
  failing-first acceptance test; the recommended cadence ladder.
- **Implements**: §4.1 (all four rules), §4.2, OQ-C.
- **Work**: a minimal DO against a fake 35-second long-poll stub Worker.
  Compare (a) alarm handler running N bounded cycles to the ~15-min ceiling vs.
  (b) one poll per alarm firing — survival and billed duration; measure GB-s over
  a 2-hour run against §4.2's ~332,000 GB-s/month projection; force eviction
  mid-cycle and check cursor sufficiency.
- **Eviction detection (new in v2 — v1's harness could pass vacuously)**: the DO
  persists a **monotonic incarnation counter incremented in its constructor**,
  and writes a per-cycle heartbeat `{incarnation, cycle_n, cursor, ts}` to DO
  storage. The harness asserts:
  1. `max(incarnation) >= 2` — otherwise it reports **INCONCLUSIVE, not PASS**,
     so a run where the DO simply stayed warm can never masquerade as proof that
     recovery works;
  2. no gap between consecutive heartbeats exceeds `cadence + slack`;
  3. the cursor is strictly monotonic **across an incarnation boundary**, with
     zero replayed and zero skipped message IDs (checked against the stub's
     emitted sequence).
  **Forcing mechanism, named explicitly**: `wrangler deploy` of a no-op change
  mid-run, which evicts live objects (a code update is one of the documented
  eviction causes). Fallback if that proves unreliable: delete/recreate the DO
  namespace binding target in the dev environment. Whichever is used is recorded
  in the harness README, since T3.3 re-runs it.
- **Also measure (new in v2)**: the cost of **holding an SSE response open from a
  DO** for up to 5 minutes — T10.2's pairing stream does exactly this, and per
  §4.2 an in-flight response disqualifies hibernation and bills wall-clock. Cheap
  to measure now, expensive to discover in Phase 10.
- **Decision rules, all branches (v1 only stated the middle one)**:
  - measured cost **within ~2x** of §4.2's estimate → demand-scaled cadence is
    **mandatory**; T3.3 is written to the measured ladder;
  - **≥10x** → one-DO-per-client-always-on is not viable at all; escalate to a
    design change *before* Phase 3 (candidates: one poller DO fanning out over
    many clients, or accepting minutes-scale latency for everyone) and amend
    spec §4 per `CLAUDE.md` §4;
  - **≤0.1x** → always-on is affordable; the cadence ladder drops to an
    optimisation, but the interest signal (T6.2) is still built, because it is
    cheap and it is what makes the ladder available later without rework.
- **Done when**: the comparison, the ladder, the SSE-hold measurement, and a
  runnable harness that currently fails (or reports INCONCLUSIVE) against a stub
  DO.
- **Depends on**: nothing. **Start day 1, parallel with S0.1.**

### S0.4 [SPIKE] Crypto + media buffering feasibility
- **Produces**: a feasibility note and **golden vectors** (plaintext → MD5,
  ciphertext size, ciphertext MD5) that T5.5's L0 tests assert against.
- **Implements**: §14 media upload + runtime implications, §10 R2 note.
- **Done when**: (a) `createHash('md5')` and `createCipheriv('aes-128-ecb', …)`
  confirmed working in `workerd`, or a fallback chosen (vetted pure-JS MD5; ECB
  synthesised from `SubtleCrypto` AES-CBC with a zero IV, block by block);
  (b) the padding convention reproducing the reference client's ciphertext size
  byte-for-byte documented and captured as golden vectors; (c) peak memory and
  CPU ms measured for 1/5/10/25MB files inside a DO, yielding a **recommended
  hard max attachment size** and a `limits.cpu_ms` value.
- **Depends on**: nothing. (Uses synthetic data — not G1-gated.)
- **DEVIATION, resolved (S0.4)**: criterion (c) as written assumed peak memory
  is directly measurable inside a DO. It isn't: `spikes/s0.4-crypto-feasibility/`
  found `process.memoryUsage()` under `nodejs_compat` is a stub in `workerd`
  that always returns zero, and Cloudflare's own docs confirm the 128MB
  per-isolate limit "is enforced only when deployed to Cloudflare's network,
  not in local development" — confirmed further by a 150MB synthetic payload
  completing without error under both `vitest-pool-workers` and
  `wrangler dev --local`, neither of which would survive on real
  infrastructure. CPU time (the other half of (c)) *was* directly measured
  (wall-clock, inside real `workerd`, at all four sizes). Peak memory is
  instead an **analytical estimate** (~2.5–3× plaintext size, reasoned from
  the buffer-copy shape of encrypt+double-MD5), clearly labeled as such, not
  a measurement — see `spikes/s0.4-crypto-feasibility/README.md` §4 for the
  full reasoning and the resulting 10MB max-attachment-size /
  `limits.cpu_ms: 5000` recommendation. Re-validate against the platform's
  per-invocation Memory Usage dashboard metric once an adapter using this is
  actually deployed.

### S0.5 [SPIKE] OAuth server library fit — **with both schedule branches**

**Status: done (2026-08-17). Branch A — adopt.** `cloudflare/workers-oauth-provider`'s
`props: any` channel carries an arbitrary `clientIds: [...]` array through
authorize → token → API-side `ctx.props`, independent of its own `scope:
string[]` model — verified by execution (cloned the library, ran its own
28/28 conformance suite, plus a custom spike test injecting `clientIds` and
confirming it survives both a fresh token and a refresh-token exchange
across all 4 MCP auth spec revisions), not just by reading its README. Phase
7 stays as sized, remains parallel with Phases 5–6 from Week 3 — no schedule
change. See `spikes/s0.5-oauth-fit/` and `docs/decisions/0003-oauth-library-fit.md`.

- **Produces**: a ruling that C1.4 and Phase 7's *shape and size* depend on.
- **Implements**: §7 (scope model + per-`Client`-ID enumeration).
- **Work**: prove whether `cloudflare/workers-oauth-provider` carries an
  arbitrary enumerated client-ID array through authorize → token → API-side
  introspection.
- **Done when** — one of two branches is chosen **and the schedule updated
  accordingly** (v1 left both outcomes identically sized, which was wrong given
  the plan's own claim that this is the likeliest misfit):
  - **Branch A — adopt.** Phase 7 stays as sized below and remains safely
    parallel with Phase 5 from Week 3.
  - **Branch B — fork or hand-roll.** T7.3 splits into **T7.3a AS-core**
    (authorize/token/refresh/revoke, PKCE, code storage) and **T7.3b
    conformance + hardening**; Phase 7 grows by roughly two weeks, stops being
    safely parallel (it now needs a dedicated owner rather than spare capacity),
    and T7.4's matrix work cannot start until T7.3a lands. Record the revised
    dates in plan §5 the day the branch is chosen.
- **Depends on**: nothing.

### S0.6 [DECISION] Platform and product decisions memo

**Status: done (2026-08-17). Phase 0 is complete.** OQ2/OQ4/OQ6/OQ-A/OQ-B
all ruled DEFERRABLE with a named, dated assumption (no change from plan §1
— this memo consolidates rather than re-decides them). The Workers-static-
assets DEVIATION is **adopted with explicit user sign-off**, not taken
unilaterally — discussed and confirmed before `docs/design-spec.md` was
amended. `docs/design-spec.md` §4/§7/§11 updated accordingly (every "Pages"
reference replaced). See `docs/decisions/0002-platform-choices.md`.

- **Produces**: `docs/decisions/0002-platform-choices.md`.
- **Contents**: rulings (or explicit "assume X, revisit by date Y") for OQ2, OQ4,
  OQ6, OQ-A, OQ-B; environments (`chat-gateway-{api,mcp,ui}` × `{dev,staging,prod}`);
  and:
  - **DEVIATION (recommended)**: build the UI as **Workers static assets**, not
    Pages. Cloudflare's current guidance treats Workers static assets as the
    forward path (Pages Functions has a narrower feature matrix, notably around
    Durable Objects and observability), and §11's UI needs an SSE endpoint far
    more natural in a Worker. Spec §4/§11 says "Pages" — amend it per
    `CLAUDE.md` §4 or reject this deliberately.
- **Done when**: merged, and every OQ row has a status other than "unknown".
- **Depends on**: S0.3, S0.4, S0.5 (their outcomes are inputs).

---

## Phase 1 — Interface contracts (**no implementation may start before this**)

Deliverables are reviewable artifacts, not running code. Each is marked **FINAL**
in `docs/contracts/README.md` with date and reviewer. After FINAL, changes go
through a versioned amendment — a PR touching the contract *and* every dependent
task's tests. Contracts are also the source of the failing tests Phase 2+ starts
from: schemas generate validators, C1.3 generates the conformance suite, C1.1
generates constraint tests. Contract status (FINAL vs PROVISIONAL) is governed by
plan §4. ~1 week; independently reviewable, so parallelisable across people.

### C1.1 [CONTRACT] `contracts/schema.sql` — the D1 schema as real DDL
- **Contains**: `users`; `clients` (`platform`, `status`, `credential_blob`,
  `key_id`, `ilink_bot_id`, `ilink_user_id`, `base_url`, `get_updates_buf`,
  `allow_from`, **plus the denormalised health columns
  `last_successful_poll_at`, `consecutive_failures`, `last_error_code`,
  `health_updated_at`** — new in v2: §13 requires per-client health and T11.1
  requires "which clients are stuck, and since when?" answerable in *one* query,
  which is impossible by fanning out across N per-client DOs; the DO remains the
  writer of record and updates these on state transition and on a throttled
  interval, never per poll cycle); `conversations` (`type`, `external_id`,
  `context_token`); `messages` (**`client_id`** — new in v2, referenced by the
  unique constraint but never declared in v1 — plus `direction`, `content_type`,
  `body`, `attachment_id`, `external_id`, `idempotency_key`, `sent_at`,
  `status`); `contacts_cache`; `attachments`; `oauth_clients`; `oauth_grants`;
  `oauth_grant_clients` (the §7 enumerated set as a **relation**, queryable and
  revocable per client); `audit_log`; `webhook_subscriptions`; and
  **`user_disclosure_acks`** (`user_id`, `disclosure_key`, `text_version`,
  `acked_at`) — new in v2, because T10.3 must persist the §12 risk-2
  acknowledgement and no column existed for it in a schema frozen ~8 weeks
  earlier.
- **Constraints**: `UNIQUE(client_id, idempotency_key)` for outbound dedup (§5),
  and — new in v2 — **`UNIQUE(client_id, external_id) WHERE external_id IS NOT
  NULL`** for *inbound* dedup, which T3.4's "exactly once" test requires and
  which `idempotency_key` cannot provide because inbound messages have none.
- **Implements**: §5, §10, §7, §13, §12.
- **Done when**: reviewed and FINAL; applies cleanly to an empty D1; and the
  review checklist confirms (i) **every column referenced by any task's
  Tests-first section in this plan exists in this DDL** — a mechanical
  cross-read, and the check that would have caught all four v1 omissions;
  (ii) no documented flow needs `DELETE` on
  `messages`/`contacts_cache`/`audit_log` (§2); (iii) `allow_from` is N-capable
  (**OQ6** hedge); (iv) `key_id` supports rotation without migration (§12);
  (v) the current D1 per-database size limit is checked and the row/GB threshold
  for archival recorded as a comment (retention itself is deferred — see the
  deferred list).
- **Depends on**: S0.6.

### C1.2 [CONTRACT] `contracts/openapi.yaml` — the full route registry
- **Contains** three explicitly separated registries (new in v2 — v1 defined C1.2
  as "every §8 endpoint," which made T4.1's "no route outside C1.2" guard go red
  the moment auth or SSE landed, and the fix-under-pressure would have been to
  weaken the very assertion that enforces §2's non-goals):
  1. **Public API** — every §8 endpoint with complete request/response bodies,
     headers (`Idempotency-Key` **required** on send), pagination cursors, and
     per-route error sets; JSON Schema for every §5 entity. Plus, per the C1.3
     `typing` fix, **`POST /v1/conversations/{id}/typing`**.
  2. **Auth surfaces** — `/authorize`, `/token`, `/register`, `/login`,
     `/logout`, `/consent` (Phase 7).
  3. **Streaming surfaces** — `GET /v1/clients/{id}/pairing/events` (Phase 10).
- **DEVIATION**: §8 lists neither the pairing SSE route nor a typing endpoint,
  yet §11 requires SSE/WebSocket pairing progress and §6 declares
  `capabilities.typing: true` for WeChat. Amend spec §8 to add both (or drop
  typing entirely — see C1.3), per `CLAUDE.md` §4, before T4.1.
- **Implements**: §8, §5, §2, §6, §11.
- **Done when**: FINAL; lints clean; a generated typed client compiles; and the
  review confirms no path matches `POST /v1/conversations`, `DELETE /v1/messages/*`,
  or any `/contacts` write verb.
- **Depends on**: C1.1, C1.3 (entity shapes), S0.6.

### C1.3 [CONTRACT] `contracts/adapter.ts` — the fully typed `PlatformAdapter`
- **Contains**: §6's sketch expanded to real types — `ClientStatus` (including
  the generalised `pairing` state, §6/§11), `OutboundContent`, `InboundMessage`,
  `MessageReceipt`, `AttachmentRef`, `Conversation`, `Contact`, `EncryptedBlob`,
  the `capabilities` record — plus two additions new in v2:
  - **A pairing sub-interface.** §6's `connect(credentials): Promise<ClientStatus>`
    cannot express §11's interactive pairing (5-minute TTL, QR render, an SSE
    feed, a *blocking* wait on a user-entered verify code, up to 3 QR refreshes,
    a mid-flight host redirect) — this is the same "unimplementable signature"
    class of defect the v0.1 spec review caught for `sendMessage`. The contract
    therefore adds `beginPairing(opts): PairingSession` where `PairingSession`
    exposes `events: AsyncIterable<PairingEvent>`, `submitVerifyCode(code)`, and
    `abort()`; **`connect()` is reserved for non-interactive credential restore**
    (rehydrating a paired client after eviction). `PairingEvent` is
    platform-agnostic; its WeChat-shaped concrete union lives in C1.5b.
    **DEVIATION**: amend spec §6's interface accordingly, per `CLAUDE.md` §4.
  - **`setTyping(replyTarget, on: boolean): Promise<void>`**, gated by
    `capabilities.typing`. v1 declared the capability with no method to satisfy
    it anywhere in the stack, while T5.3d asserted it was satisfied. Either this
    method plus C1.2's endpoint exists, or `capabilities.typing` and that
    assertion are deleted; the contract review must choose one and record it.
    (§9's MCP tool list deliberately does not include typing — that asymmetry is
    fine and is documented in C1.6.)
  - The **network seam interface** every adapter exposes so its logic is
    L0-testable; the WeChat `IlinkTransport` annex is PROVISIONAL per plan §4.
  - **A contract-local reference pairing stub** in `contracts/` — a C1.3
    deliverable, not implementation code — whose only job is to drive the
    expressibility test below. New in v2.1: v2 pointed that test at
    `MockAdapter`, which made a Phase 1 contract's FINAL status depend on a
    Phase 3 task that itself could not start until Phase 1 was FINAL (plan §4).
- **Implements**: §6, §11, §3, §2.
- **Done when**: FINAL (annex excepted); the file compiles; **the type-level test
  that adding a create/delete/mutate method to a conforming adapter fails
  compilation is written and passing** (§2/§6 enforced by shape); and **a driver
  test proves the entire §11 pairing sequence is expressible through the
  interface with no adapter-specific escape hatch** — the **contract-local
  reference stub** driving **every** C1.5b event, including the blocking
  verify-code wait and the mid-flight host redirect. Compiling and type-checking
  is not sufficient evidence that the interaction is expressible. T3.1 later
  re-runs this same test against the production `MockAdapter` as a regression.
- **Depends on**: S0.6; annex depends on S0.2; C1.5b's draft `PairingEvent`
  union for the expressibility test (co-developed within Phase 1 — C1.3 defines
  the type, C1.5b concretizes it, C1.3's test consumes it back; not a forward
  reference to implementation-phase work). **Nothing in Phase 2 or later** — a
  contract that cannot be certified from inside Phase 1 is a broken contract.

### C1.4 [CONTRACT] Auth, scope, session, and error contracts
- **DEVIATION, resolved (C1.2/C1.3 round-1 review, 2026-08-17)**: this entry
  originally listed six scopes. C1.2's route registry needed to gate three
  mutating client-lifecycle routes (`createClient`, `deleteClient`,
  `submitVerifyCode`) that had no home in the read-only `clients:read` —
  design-spec.md §7 now defines a seventh scope, `clients:manage`, for
  exactly these. C1.4 must treat all seven as the closed set.
- **Contains**: the seven scopes (`clients:read`, `clients:manage`,
  `messages:read`, `messages:send`,
  `media:write`, `admin:metadata`, `admin:content`); the token claim/props shape
  carrying the enumerated `Client` ID set (per S0.5's branch); **the
  `SessionProvider` interface** (the **OQ2** seam); the machine-readable error
  taxonomy including `501 capability_unsupported` (§6) and the prose-carrying
  "cannot originate a conversation" error (§2/§8); the audit-log record shape.
- **Implements**: §7, §12, §2, §6.
- **Done when**: FINAL; a route→required-scope table covers **every** C1.2 route
  in all three registries (auth routes marked "unauthenticated by design"), and
  that table is the generator input for T7.4's matrix.
- **Depends on**: S0.5, C1.2.

### C1.5 [CONTRACT] Internal wire contracts: RPC, queues, webhooks
- **Contains**:
  - **Worker → DO RPC**: `connectClient`, `disconnect`, `send`, `setTyping`,
    `getHealth`, `beginPairing`, `submitVerifyCode`, `subscribePairing` — typed
    args and results, including the §13 health triple, **and an explicit
    statement of how the DO forwards `submitVerifyCode`/`subscribePairing` into
    the adapter's `PairingSession`** (v1 put these on the DO with nothing saying
    how they reached the adapter).

    **Correction (T3.2, 2026-08-18):** named `connect` through Phase 1. Renamed
    to `connectClient` — `DurableObject` (`@cloudflare/workers-types`) reserves
    a `connect(socket: Socket)` lifecycle hook for the TCP Sockets API on every
    subclass, so `ClientSessionDO` cannot implement `ClientSessionRpc` with a
    same-named, incompatibly-signatured `connect` member; confirmed by `tsc`
    rejecting the override, not assumed. Also fixed in the same task: `SetTypingOk`
    was `Record<string, never>`, unsatisfiable inside `RpcResult<T>` (`{ok:true}
    & T` needs `true` to conform to `T`'s index signature, and that signature
    demanded `never`) — changed to `Record<never, never>`. Neither defect was
    caught by C1.4/C1.5's FINAL review because no Phase 1 test ever constructed
    a real value of either type, only used them in type positions.
  - **Queue envelopes**: inbound-event and outbound-send shapes, `idempotency_key`
    propagation (§5/§10), DLQ metadata.
  - **Webhook payloads**: `message.received`, `client.needs_reauth` (§11), HMAC
    signature scheme, version field. (**OQ-B** noted on the event.)
- **Implements**: §4, §10, §11, §13.
- **Done when**: FINAL; the queue envelopes are proven sufficient by writing
  T3.4's persistence test against them before either side exists.
- **Depends on**: C1.1, C1.3.

### C1.5b [CONTRACT — **PROVISIONAL until G1**] Pairing SSE event union
- **Contains**: the event union the UI consumes for the §11 state machine —
  `qr_issued`, `waiting`, `scanned`, `verify_code_required`, `redirecting`,
  `qr_refreshing` (with attempt count ≤3), `confirmed`, `failed{reason}` — plus
  reconnect/resume semantics and close conditions.
- **Implements**: §11, §14.
- **Status**: split from C1.5 in v2 and permitted to stay PROVISIONAL per
  plan §4, because a negative OQ5 discards this union wholesale (plan §2's
  table). Per plan §4's semantics, T3.1 **builds against this draft** and
  re-runs on amendment; only T10.2 waits for FINAL.
- **DEVIATION, resolved (Phase 1 drift check, 2026-08-18)**: this line
  originally named "the UI's state-machine test" as the sufficiency proof —
  the same cyclical-dependency defect C1.3's own v2→v2.1 correction already
  fixed once (a Phase 1 contract's FINAL status can't depend on a Phase 10
  task's test artifact that itself can't exist until Phase 1 is FINAL). No UI
  or `MockAdapter` exists inside Phase 1, so no such test was or could be
  written here. What actually proves sufficiency: C1.3's contract-local
  reference stub (`contracts/reference-pairing-stub.ts`) drives **every**
  C1.5b event at least once — including the mutually-exclusive `confirmed`
  and `failed` terminals, via two separate scripted sessions
  (`beginReferencePairing`/`beginReferencePairingFailure`) — exercised by
  `contracts/adapter.conformance.test.ts`. T10.2 (below) is the task that
  writes the actual UI-rendering test, starting fresh from this contract, not
  continuing an existing one.
- **Done when**: the union is proven **sufficient** by C1.3's contract-local
  reference stub driving every C1.5b event through `PairingSession`, including
  the blocking verify-code wait and both terminal outcomes (see DEVIATION
  above); marked FINAL when G1 opens and S0.2 confirms the observed states.
- **Depends on**: C1.3 (`PairingEvent`), S0.2 for FINAL.

### C1.6 [CONTRACT] MCP tool schemas
- **Contains**: `list_clients`, `list_conversations`, `list_messages`,
  `send_message`, `upload_media`, `list_contacts` — full input/output JSON
  Schemas, each annotated with the C1.2 endpoint it translates to and the C1.4
  scope it requires; plus a documented note that §9's list deliberately excludes
  typing and admin surfaces.
- **Implements**: §9, §4.
- **Done when**: FINAL; every tool maps 1:1 to a C1.2 public-registry endpoint
  with no field the REST contract lacks — the reviewable guarantee against §4's
  drift concern and the source of T9.2's parity test.
- **Depends on**: C1.2, C1.4.

---

## Phase 2 — Foundations

### T2.1 [BUILD] Repo, toolchain, workspace boundaries
- **Tests first**: architecture tests asserting `apps/api` cannot import the
  decrypt path (T2.6), `apps/mcp` cannot import domain logic, and nothing imports
  `spikes/*`. **These run against deliberately-violating fixture modules checked
  in under `test/fixtures/arch-violations/`** — v1 claimed they would "fail red
  against an empty workspace," which is false: with no importers, the rule is
  vacuously satisfied. The fixtures are the red.
- **Implementation**: pnpm workspace — `packages/core`, `packages/adapters/*`,
  `apps/api`, `apps/mcp`, `apps/ui`, `contracts/`, `migrations/`, `spikes/`;
  TypeScript strict; Vitest configured for L0 and L1 projects; Wrangler pinned.
- **Done when**: the fixtures are correctly rejected, real code passes, and
  `pnpm test` runs L0 + L1 in one command on a clean clone.
- **Depends on**: Phase 1 FINAL.

### T2.2 [BUILD] Wrangler configuration and environments
- **Tests first**: a `bindings-check` test failing if any binding referenced in
  code is absent from any environment, or if `compatibility_date` is below
  `2026-08-04`; plus a test that **`ILINK_APP_ID` is present as per-environment
  config** and that no source file contains a hardcoded app-id literal (new in
  v2: if S0.1 returns "permitted with own app-id," that value is deployment
  config and a secret-ish value, not the reference client's `"bot"` constant).
- **Implementation**: per-app configs with DO migrations, D1/R2/KV/Queues
  bindings, `limits.cpu_ms` from S0.4, three environments; secrets and vars via
  `wrangler secret` / `vars` — including `ILINK_APP_ID` and the master key.
- **Implements**: §4, §10, §14, §12.
- **Done when**: both checks pass and `wrangler deploy --dry-run` succeeds for all
  apps × environments.
- **Depends on**: T2.1, S0.1 (for the app-id's operational source), S0.4.

### T2.3 [BUILD] Account resource provisioning
- **Tests first**: an idempotency test — running provisioning twice creates no
  duplicate bucket/database/queue and exits 0.
- **Implementation**: scripted creation of D1 databases, R2 buckets (**including
  first-time R2 enablement — this account has none**), the OAuth/session KV
  namespace, four queues (inbound, inbound-DLQ, outbound, outbound-DLQ).
- **Done when**: the idempotency test passes and IDs are committed to wrangler
  configs.
- **Depends on**: T2.2.

**Correction from an earlier draft (T2.3, 2026-08-18):** the "Done when" above
used to also require "the Workers Paid plan is confirmed (Queues
prerequisite)." That prerequisite no longer exists. Checked directly against
current Cloudflare docs while starting this task: Queues moved onto the
Workers Free plan (`developers.cloudflare.com/changelog/post/2026-02-04-queues-free-plan/`
— 10,000 ops/day, 24h retention vs. 14 days on Paid), and Durable Objects with
the SQLite storage backend — which is what T2.1/T2.2 already configured for
`ClientSessionDO`, and the only backend this plan uses — are also available on
Free (100,000 requests/day, 13,000 GB-s/day;
`developers.cloudflare.com/durable-objects/platform/pricing/`). D1/R2/KV all
have free tiers too (R2 needs one-time enablement, not a paid plan). None of
this rules out landing on Paid eventually — production-scale usage, especially
DO duration, plausibly exceeds Free's daily caps — but that's a capacity
decision for later, not a blocker for provisioning dev/staging/prod now.

**Second correction (2026-08-18, found deploying to a real account):**
the above is only true for Queues/DOs/D1/R2/KV in isolation. It missed
`apps/api/wrangler.jsonc`'s `"limits": { "cpu_ms": 5000 }` (S0.4's
recommendation for the WeChat adapter's media-upload path, design-spec.md
§14) — `limits.cpu_ms` is itself a Workers Paid-plan-only config key; Free
plan enforces a fixed CPU cap per invocation with no way to raise it via
`wrangler.jsonc`, and a real deploy of `apps/api` fails outright with that
key present on a Free-plan account, regardless of API token scopes. Net
result: **the Workers Paid plan prerequisite is back**, not because of
Queues/DOs, but because of this one setting — confirmed against a real
deploy attempt, not assumed. Decision: keep `cpu_ms: 5000` as-is (it's
correct forward-looking config for Phase 5, gated behind G1 and not yet
implemented) and upgrade the account to Workers Paid, rather than stripping
the setting now and re-adding it later.

### T2.4 [BUILD] Migrations from `contracts/schema.sql`
- **Implements contract**: **C1.1**.
- **Tests first** (L1, real local D1): migrations apply to an empty DB and are
  idempotent; a duplicate `(client_id, idempotency_key)` raises a constraint
  error; **a duplicate `(client_id, external_id)` on inbound raises one too**;
  every FK rejects an orphan; the data layer exposes no delete for
  `messages`/`contacts_cache` and no update/delete for `audit_log`.
- **Implementation**: `migrations/0001_init.sql` derived mechanically from C1.1,
  a typed data-access layer, CI wiring.
- **Done when**: those pass, plus a drift test asserting the applied schema
  matches `contracts/schema.sql`.
- **Depends on**: T2.3, C1.1.
- **Correction (`docs/decisions/0004-migrations-append-only.md`, found via
  T3.3's L2 run, 2026-08-20)**: this task's original discipline — keep
  `migrations/0001_init.sql` byte-identical to `contracts/schema.sql` by
  editing it in place whenever the schema changes — only holds before the
  first real deploy. T4.2 and T4.3 both followed it correctly and it still
  produced a real bug: the real dev D1 database, migrated once on
  2026-08-18, silently never received either post-deploy column, because
  Wrangler tracks "applied" by filename and both edits landed inside the
  already-applied `0001_init.sql`. Migrations are append-only from here on
  (`0001_init.sql` is now frozen; schema changes land as new `000N_*.sql`
  files); the drift test now replays the full migration sequence instead of
  diffing one file. See the decision doc for full detail.

### T2.5 [BUILD] Redaction module — **ships before the first adapter line**
- **Tests first** (L0): a property/fuzz suite feeding synthetic secrets — bearer
  tokens, `bot_token`, `ilink_bot_id`, `ilink_user_id`, AES keys,
  `encrypt_query_param`, `get_updates_buf`, message bodies — nested in arrays, in
  `Error.cause`, in URL query strings, and inside already-stringified JSON,
  asserting none reach output; plus a lint-rule test that a bare `console.log` in
  `packages/adapters` fails the build.
- **Implementation**: `packages/core/redact` + `SafeLogger` as the sole logging
  entry point.
- **Implements**: §12 ("a required, tested module, not a guideline"), §13;
  `CLAUDE.md` §6.
- **Depends on**: T2.1.

### T2.6 [BUILD] Credential encryption and key ring
- **Tests first**: round-trip encrypt/decrypt across two `key_id` generations; a
  rotation test re-wrapping all blobs to a new `key_id` with **no** schema
  change; T2.1's architecture fixture proving `apps/api` cannot reach the decrypt
  path.
- **Implementation**: envelope encryption — per-client data key wrapped by a
  versioned master key in a Worker secret; decrypt helpers exported only to the
  DO package.
- **Implements**: §12, §10; `CLAUDE.md` §6.
- **Depends on**: T2.1, T2.4.

### T2.7 [BUILD] Error taxonomy implementation
- **Implements contract**: **C1.4**.
- **Tests first** (L0): every taxonomy entry maps to its documented status and
  machine code; a `false` capability flag produces `501` with a human-readable
  reason (§6); the origination error body carries the §2 prose, not just a code.
- **Done when**: those pass and the taxonomy is generated from C1.4, not
  duplicated.
- **Depends on**: C1.4, T2.1.

### T2.8 [BUILD] CI/CD
- **Tests first**: **each CI check script is unit-tested directly against inline
  good/bad inputs** (v1 required seven deliberately-broken fixture branches —
  real ongoing maintenance cost for the same signal). The seven checks: L0/L1
  pass, coverage thresholds (plan §3.5), contract drift, `console.*` outside
  `SafeLogger`, unaudited content route, forbidden `DELETE` path, hardcoded
  app-id.
- **Implementation**: typecheck → lint → L0 → L1 (ephemeral D1) → contract-drift
  → `deploy --dry-run`; auto-deploy `dev` on main, manual promotion beyond.
- **Done when** (missing entirely in v1): every check script's unit tests pass;
  the pipeline runs green end-to-end on `main`; and a single verification PR
  containing one representative violation is confirmed to fail the pipeline
  before being closed unmerged.
- **Depends on**: T2.4, T2.5, T2.7.

**Correction from an earlier draft (T2.8, 2026-08-18):** the "L0 → L1" split
above implied two separate pipeline stages. T2.1 already made a deliberate
implementation choice ahead of this task — `pnpm test` aggregates every
workspace project's L0 *and* L1 Vitest projects into one command/one process
(vitest.config.ts's `projects` array) — and T2.8 doesn't re-split them back
apart for CI: the GitHub Actions workflow runs `pnpm test` as one "test (L0 +
L1)" step, not two. Ephemeral D1 for the L1 projects is what
`@cloudflare/vitest-pool-workers` already provides per test file (isolated
Miniflare D1, torn down after); no separate provisioning step was needed.
"Lint" has no dedicated linter in this repo (T2.1 through T2.7 didn't need
one — see test/no-bare-console.test.ts's own header) — it's implemented as a
CI step running the check-script test files specifically
(test/no-bare-console.test.ts, test/wrangler-config.test.ts,
test/schema-migration.test.ts, test/unaudited-content-route.test.ts,
test/architecture.test.ts), which the full `pnpm test` step also runs;
running them twice is a deliberate, cheap redundancy for faster/clearer CI
failure attribution, not a mistake.

**Second correction (T2.8, 2026-08-18, found in review):** plan §3.5's 90%
line-coverage floor for `packages/core` is measured **excluding
`src/db/**` and `src/do/**`**, not the whole package
(`packages/core/vitest.config.ts`'s `coverage.exclude`). This is a platform
constraint discovered while implementing T2.8, not a scope-shrinking choice:
`@vitest/coverage-v8` instruments via Node's inspector `Session` API, which
`workerd` does not implement, so V8 line coverage cannot be collected for
code that only runs under `@cloudflare/vitest-pool-workers`'s L1 environment
— confirmed empirically during T2.8, not assumed. `src/db` and `src/do`
correctness is instead verified by `apps/api`'s own L1 tests
(`db-constraints.test.ts`, `db-foreign-keys.test.ts`) passing, not by a
coverage percentage over those paths.

---

## Phase 3 — Client Session Durable Object and the adapter boundary

T3.1, T3.2, and T3.4 are platform-agnostic, validated with `MockAdapter`, and
**not** blocked by G1 — they run in Weeks 3–4. **T3.3 is deliberately deferred
past the G1 decision point** (plan §2, plan §5): its §4.1 pattern and §4.2 cost
ladder apply only to long-poll platforms, so it is the least transferable work in
the plan, and nothing in Phase 4 depends on it.

### T3.1 [BUILD] `MockAdapter` + adapter conformance suite
- **Implements contract**: **C1.3**; **C1.5b** (PROVISIONAL — built against per
  plan §4, with this suite re-run if the union is amended; T3.1 does **not** wait
  for C1.5b FINAL, because `MockAdapter`'s emitters are cheap to amend).
- **Tests first**: the conformance suite *is* the test — written before any
  adapter exists, asserting capability gating (a `false` flag yields the C1.4
  501, never an empty success), inbound handler ordering, `idempotencyKey`
  required on `sendMessage`, `setTyping` present iff `capabilities.typing`, and
  the type-level absence of create/delete/mutate methods.
- **Implementation**: `MockAdapter` with a scriptable inbound feed, injectable
  failures, a fake long-poll delay, and a fake `PairingSession` able to emit
  every C1.5b event including the blocking verify-code wait and host redirect.
- **Implements**: §6, §11, §2.
- **Done when**: `MockAdapter` passes the suite; the suite is exported as the gate
  every future adapter must clear; and C1.3's pairing-expressibility test,
  **re-run here against the production `MockAdapter`, is green** — it was first
  satisfied in Phase 1 by the contract-local reference stub, so this is a
  regression check, not the criterion's first satisfaction (v2 had it the other
  way round, which cycled).
- **Depends on**: C1.3, T2.1, T2.7. (Not C1.5b — see plan §4.)

### T3.2 [BUILD] `ClientSessionDO` skeleton
- **Implements contract**: **C1.5** (RPC shapes).
- **Tests first** (L1): every C1.5 RPC round-trips with contract-shaped
  args/results; an eviction-simulation test (discard the instance via
  `runInDurableObject`, re-enter) proves credentials, poll cursor, pairing state,
  health counters, and rate-limit counters survive; `getHealth()` returns the §13
  triple; **the throttled write-through of health to `clients` (C1.1) fires on
  transition and on interval, not per cycle.**
- **Implementation**: the DO class, storage layout, constructor rehydration
  (including the incarnation counter S0.3 relies on).
- **Implements**: §4, §4.1 rule 3, §10, §13.
- **Depends on**: T2.4, T2.6, T3.1, C1.5.

### T3.3 [BUILD] Alarm-driven poll scheduler with demand-scaled cadence — **scheduled after G1**
- **Implements contract**: C1.5; **OQ-C**.
- **Scheduling (corrected in v2.1)**: this task starts in **Week 5, after the G1
  decision point**, not with the rest of Phase 3. It is the least transferable
  work in the plan (plan §2's table: phase-2 platforms are webhook-driven, so
  neither §4.1's alarm pattern nor §4.2's cost ladder survives a negative OQ5),
  so it should not be built before we know whether it transfers. Deferring costs
  nothing: no Phase 4 task depends on it, and its only dependents — T5.3, T6.2,
  T11.4 — are all post-G1 anyway.
- **Tests first**, three layers, all before implementation:
  1. **L0** — `nextPollPlan(state, now, interest)` is pure; tests cover the
     hot/warm/idle ladder from S0.3, interest TTL expiry, the bounded cycle
     count, and backoff after consecutive failures.
  2. **L1** — `runDurableObjectAlarm()` drives the driver: the cursor persists
     **after every cycle** (not at exit); the alarm re-arms before return; a
     discard-and-re-enter mid-cycle resumes from the persisted cursor with zero
     duplicates and zero drops against `MockAdapter`'s emitted sequence; a
     static-analysis test asserts no unbounded loop in the DO package (§4.1's
     named anti-pattern).
  3. **L2** — **S0.3's harness, already written and failing**, now with real
     eviction *detected* rather than assumed: `max(incarnation) >= 2` or the run
     is **INCONCLUSIVE** (never a pass); no heartbeat gap beyond `cadence +
     slack`; cursor strictly monotonic across the incarnation boundary with zero
     replayed or skipped IDs; an interest-free client drops to idle cadence
     within one interval at a GB-s within the S0.3 budget.
- **Implementation**: the §4.1 pattern — bounded cycles per firing,
  persist-then-re-arm — plus the §4.2 cadence ladder driven by an interest
  registration with a TTL in DO storage.
- **Implements**: §4.1 (all four rules), §4.2; `CLAUDE.md` §6.
- **Depends on**: S0.3 (harness + ladder + cost branch), T3.1, T3.2.
- **Note**: this and T5.2 are where being wrong is *silent* rather than loud —
  §4.1 exists precisely because the naive version fails without surfacing an
  error. The L2 harness with incarnation detection is the only thing that catches
  it, and it is also the least transferable work in the plan if OQ5 fails
  (plan §2).
- **DEVIATION, adopted (T3.3 round-1 review, 2026-08-20):** the L1
  static-analysis check's actual scope is narrower than this entry's own
  "no unbounded loop in the DO package" wording — it checks specifically
  `alarm()`'s own method body (brace-matched, `test/no-unbounded-poll-loop.
  test.ts`), not every file under `packages/core/src/do/`. A literal
  whole-package grep would also have to special-case `consumePairingEvents`'
  pre-existing `for (;;)` (draining a `PairingSession` generator, bounded by
  the pairing TTL — a different device than eviction-clock-relevant polling,
  not the anti-pattern §4.1 names). Scoping to `alarm()` is deliberate, not
  an oversight, but this entry never said so; recorded here per CLAUDE.md §4
  rather than left as a silent gap between plan wording and shipped test.
- **T3.3 status (2026-08-20): L0, L1, and L2 done — task closed.** L0/L1
  (`poll-scheduler.ts` + `poll-scheduler.test.ts`; `alarm()`/
  `registerInterest()` + `client-session-do.test.ts`'s new describe blocks;
  `no-unbounded-poll-loop.test.ts`), two review rounds converged. **L2**:
  run for real against the deployed `chat-gateway-api-dev` dev Worker via
  `spikes/t3.3-l2-harness/` (a throwaway cross-script-bound harness,
  read-mostly `getHealth()`/`registerInterest()` relay — no new production
  surface). Full results and the acceptance-criteria table:
  `spikes/t3.3-l2-harness/README.md`. Summary: the hot→warm→idle cadence
  ladder matched design-spec §4.2 exactly (max observed drift 2ms across
  6 real transitions); real eviction was detected, not assumed
  (`incarnation` 12→62 over a 10-minute run, unforced); natural
  (non-redeploy) eviction between alarm firings cost zero observable
  recovery penalty, distinct from S0.3's already-measured 55–80s penalty
  for a *forced, mid-firing* eviction (not re-forced here — already covered
  by S0.3 for real and by this task's own L1 Miniflare tests
  deterministically). Two of L2's four criteria are architecturally N/A
  against the current MockAdapter-backed dev deployment (cursor/message
  monotonicity — no real message stream exists pre-Phase-5; GB-s at idle
  cadence — `MockAdapter.pollOnce` has no real long-poll hold to bill for)
  and are disclosed as deferred to when a real platform adapter exists,
  not gaps in this task. This unblocked, as a side effect: found and fixed
  a real, unrelated D1 schema-drift bug on the live dev database — see
  `docs/decisions/0004-migrations-append-only.md`.

### T3.4 [BUILD] Inbound event path (DO → Queue → D1)
- **Implements contract**: **C1.5** (queue envelopes), **C1.1**.
- **Tests first** (L1, real local Queues + D1): 1,000 mock messages across 20
  conversations land exactly once each — **enforced by C1.1's
  `UNIQUE(client_id, external_id)`, not by application-level best effort**; a
  poisoned message reaches the DLQ without blocking the queue; the conversation's
  `context_token` reflects the most recent inbound message (§5).
- **Implementation**: DO producer + consumer Worker persisting
  `conversations`/`messages`/`contacts_cache`.
- **Implements**: §10, §5, §6.
- **Depends on**: T2.4, T3.2, C1.5.

---

## Phase 4 — API Worker vertical slice (dev auth) — **G1-independent by design**

An end-to-end path before either the real platform or the real auth server
exists, so both swap in against a suite that already passes.

### T4.1 [BUILD] Routing and DO addressing
- **Implements contract**: **C1.2**.
- **Tests first**: a router-drift test asserting every C1.2 path is routed and
  **no route exists outside C1.2's combined public + auth + streaming registry**
  (v2 wording — v1's "outside §8" would have gone red at Phase 7 and invited
  weakening the very assertion that enforces §2); an architecture test asserting
  `apps/api` makes no outbound `fetch()` to any platform host (§4).
- **Implementation**: typed router, `clientId → DO id` via `idFromName` on a
  stable client UUID, request/response validation generated from C1.2.
- **Depends on**: C1.2, T2.7, T3.2.
- **DEVIATION, adopted (T4.1 round-1 review, 2026-08-19):** "request/response
  validation generated from C1.2" shipped as **request-body validation,
  hand-mirrored from C1.2** (`apps/api/src/request-validation.ts`), not
  generated, and with **no response validation at all** yet. Neither
  narrowing was disclosed in a plan/spec doc when the code landed — only in
  that file's own header comment — which the review correctly flagged as a
  CLAUDE.md §4 process gap (the doc note is supposed to land with the code,
  not be inferable only from a source comment). Recorded here after the
  fact, per that same rule, rather than left silent going forward.
  Reasoning, unchanged from the original comment: `openapi-typescript`
  (already used for `openapi-types.ts`) only emits compile-time TS types,
  not a runtime validator, and adding a generic JSON-Schema-runtime library
  (ajv or similar) is a new third-party dependency subject to `CLAUDE.md`
  §7's install-review process — out of proportion for the five request
  bodies Phase 4 needs validated so far (`createClient`, `submitVerifyCode`,
  `sendMessage`, `setTyping`; `uploadMedia`'s multipart body and the four
  auth-registry JSON bodies are explicitly out of this task's scope, see
  that file's header). Kept honest against drift by a cross-check test
  (`test/request-validation.test.ts`) that re-parses `openapi.yaml`'s own
  text, the same technique `contracts/auth.route-table.test.ts` already
  uses for `ROUTE_SCOPE_TABLE`. Response validation is deferred, not
  dropped: there is nothing to validate yet — no handler produces a real
  response body until T4.2/T4.3 land — so it is each of those tasks'
  responsibility to validate its own response shape against C1.2 as it
  builds the real handler, not a gap T4.1 could have meaningfully filled
  with no response to check.

### T4.2 [BUILD] Client lifecycle endpoints
- **Tests first**: full lifecycle against `MockAdapter` including every pairing
  state; `GET /v1/clients/{id}` returns the §13 health triple sourced from C1.1's
  denormalised columns; **a test enumerating every response field of every client
  endpoint and asserting no credential material is ever present** (§12).
- **Implementation**: `GET/POST /v1/clients`, `GET/DELETE /v1/clients/{id}`,
  `POST /v1/clients/{id}/verify-code`.
- **Implements**: §8, §11, §13, §12.
- **Depends on**: T4.1, T3.1, T3.2.

### T4.3 [BUILD] Conversation / message / contact / media / typing endpoints
- **Tests first**: a repeated `POST` with the same `Idempotency-Key` returns the
  original receipt and produces exactly one adapter `sendMessage`; a missing key
  is a **428** (`idempotency_key_required`), not a silent accept; with mock
  capabilities `{roster:false, history:false}` a paginated history read that
  exhausts what the gateway persisted returns **`has_more: false` with
  `history_complete: false`** — a normal `200`, not an error — so a caller can
  tell "our cache ends here" from "the conversation ended here" (§6); the
  typing endpoint returns 501 when `capabilities.typing` is false.
  **Correction (T4.3, 2026-08-19):** this line previously said "a missing key
  is a 400" and "a history request beyond the persisted window returns the
  C1.4 structurally-absent error" — neither matches the FINAL C1.2 contract.
  `openapi.yaml`'s `IdempotencyKey` parameter states "Absent ⇒ `428`" verbatim,
  and `packages/core/src/errors/taxonomy.ts`'s `STATUS_BY_CODE` has always
  mapped `idempotency_key_required` to `428`, not `400` — the plan text was
  simply never updated to match once C1.4 settled on `428` (an RFC 6585
  status, chosen over `400` precisely so "no key" is distinguishable from
  "malformed body" by status code alone). There is also no
  "structurally-absent" error code anywhere in C1.2's `ErrorCode` enum, and
  `listMessages`'s own `responses:` block declares no `501` — there was never
  a contract for this prose to describe; `history_complete` (added to
  `MessagePage` alongside `has_more`) is how C1.2 actually represents "nothing
  more, and we can't say whether that's because the conversation ended or our
  cache does" (its own schema description, verbatim: "False with
  `has_more: false` is a legitimate, expected combination... Without this flag
  a caller cannot tell 'conversation started here' from 'our cache starts
  here'"). Found implementing T4.3, before any code shipped against the wrong
  reading.
- **Implementation**: the six endpoints, validated against C1.2 schemas.
- **Implements**: §8, §5, §6.
- **Depends on**: T4.1, T3.4.

### T4.4 [BUILD] Outbound send queue with retry/backoff
- **Implements contract**: C1.5 (outbound envelope).
- **Tests first** (L1): an adapter failing its first two attempts yields exactly
  one delivered message and a final `sent` status, the retry reusing the original
  `idempotency_key`; a permanently failing send reaches the DLQ and flips the
  message to `failed` with a surfaced reason; **a send attempted while the client
  is `needs_reauth` fails fast** rather than holding for the cooldown (§11).
- **Implements**: §10, §5, §6, §11; `CLAUDE.md` §6.
- **Depends on**: T4.3, T3.4, C1.3 (the `needs_reauth` status member). The
  *behaviour* that produces `needs_reauth` for WeChat lands in T5.6; here it is
  driven by `MockAdapter` forcing the status, so this task does **not** depend on
  Phase 5.

---

## Phase 5 — WeChat / iLink adapter — **gated on G1 (OQ5)**

Lives entirely in `packages/adapters/wechat`; nothing outside it learns the word
"iLink". v1 folded inbound/outbound/media/session-health into a single T5.3;
v2 splits them into four committable tasks (`CLAUDE.md` §2 wants the task ID in
the commit subject and §3 runs the review loop per qualifying unit — four commits
sharing one ID broke both, on the largest and costliest-to-under-review task).

### T5.1 [BUILD] iLink HTTP client behind the `IlinkTransport` seam
- **Implements contract**: **C1.3** (annex FINAL by now, per plan §4 — T5.1 and
  T5.2 are the two tasks that wait, because their tests are fixture-bound).
- **Tests first**: replaying the S0.2 corpus asserts requests are byte-equivalent
  **except for a documented exclusion list — `X-WECHAT-UIN` (regenerated per
  request by design), `SKRouteTag` when unset, and any timestamp/nonce field** —
  with a separate test asserting `X-WECHAT-UIN` *differs* across two consecutive
  calls (v1 asserted both byte-equivalence and per-call variation without
  reconciling them); a `baseurl`/`redirect_host` durably switches subsequent
  calls **and survives a simulated DO restart** (L1); `iLink-App-Id` is read from
  `env.ILINK_APP_ID`, never a literal; no test log contains a `bot_token` (run
  through T2.5's assertions).
- **Implementation**: the §14 endpoint set with the common header block
  (`AuthorizationType`, `Authorization`, `iLink-App-Id`,
  `iLink-App-ClientVersion`, `X-WECHAT-UIN`, optional `SKRouteTag`), the
  `base_info` envelope, per-client base-URL handling.
- **Implements**: §14, §12.
- **Depends on**: G1 open, ~~S0.2 complete ≥5 working days prior~~ **waived,
  decision 0005 (2026-08-20)** — S0.2 itself must still be complete (it is),
  T2.2 (app-id config), T2.5, C1.3 annex FINAL.

### T5.2 [BUILD] Pairing state machine — a **pure reducer** plus a thin driver
- **Implements contract**: **C1.3** (`PairingSession`), **C1.5b**, C1.5 (RPC
  forwarding).
- **Tests first**:
  - **L0** — `pairingReducer(state, event) → {state, effects, sseEvent}` driven
    through **every** §11/§14 transition from the S0.2 fixtures: `wait`,
    `scaned`, `need_verifycode` (blocking on user input), `verify_code_blocked`,
    `scaned_but_redirect` (silent host switch), `expired` (three refreshes,
    with the **fourth** consecutive expiry terminating rather than looping),
    `binded_redirect` (success, no token overwrite), `confirmed`, and the
    5-minute TTL. Every emitted event is asserted to be in the C1.5b union.
  - **Driver seam (L0)** — injected DO-storage callbacks observe persistence
    on every transition; TTL expiry leaves a cleanly re-pairable client with
    no orphaned alarm; on
    `confirmed`, `bot_token` is stored encrypted (T2.6) and `allow_from` is
    seeded with the owner **only** (**OQ6**). The generic C1.5
    `submitVerifyCode` → live `PairingSession` forwarding is already proven
    by T3.2's DO test surface; this task proves the concrete WeChat driver at
    its injected storage/persistence seam.
- **Implementation**: reducer first (all L0 green), then the driver.
- **Implements**: §11, §14, §5, §6.
- **Honesty rule**: any transition S0.2 could not record live is marked
  `@unvalidated` in code and release notes. Synthetic tests do not count as
  coverage of an unobserved protocol state.
- **Production detection requirement (decision 0005, 2026-08-20)**: the
  static `@unvalidated` marker above is not sufficient on its own — the
  reducer must emit a distinctly-tagged `SafeLogger` structured log line
  (e.g. `unvalidated_protocol_state_observed`, carrying which state and the
  client id) the first time a real pairing attempt actually reaches
  `need_verifycode` or `scaned_but_redirect`, so a wrong assumption is
  grep/alert-able in production rather than silently absorbed. A test
  asserting this log line fires on the transition is part of this task's
  Tests-first bar, not optional polish. See `docs/decisions/
  0005-s0.2-lead-time-waived.md` for why this is required (the condition
  the S0.2 lead-time waiver was made under).
- **Depends on**: T5.1, T3.2, C1.5b.

**Correction (T5.2, 2026-08-21):** this entry previously implied that T5.2
would select the concrete WeChat session in the production API DO. That is
not safe at this point in the task order: `PlatformAdapter` also owns polling,
outbound messaging, media, and typing, whose real implementations are T5.3–
T5.6. Selecting a pairing-only adapter would make those live operations reach
mock or unimplemented behavior. T5.2 therefore delivers the reducer and thin
driver behind injected DO storage/credential seams; T5.7, once the complete
adapter passes conformance, owns the composition-root dispatch from
`apps/api/src/client-session-do.ts`. This changes task sequencing and tests,
not the C1.3/C1.5 runtime contract or the §11 pairing behavior.

**Correction (T5.2 review, 2026-08-21):** the earlier T5.2 wording said the
third expiry terminated. That contradicted design-spec §11/§14 and C1.5b,
which permit three `qr_refreshing` attempts; the fourth expiry terminates.

### T5.3 [BUILD] Inbound messaging (`getupdates`)
- **Tests first** (L0 against fixtures, L1 for persistence): `WeixinMessage`
  parsing (`from_user_id`/`to_user_id`/`group_id`/`message_type`/`message_state`/
  `context_token`/`item_list`); `TOOL_CALL_*` items ignored; a message from a
  `from_user_id` outside `allow_from` is dropped **and counted**, not processed;
  `longpolling_timeout_ms` honoured; the cursor persisted after every cycle
  (§4.1 rule 3); `message_state: GENERATING` parsed but not surfaced (deferred).
- **Done when**: those pass and the adapter feeds T3.4's queue path unchanged.
- **Depends on**: T5.1, T3.3, T3.4.

### T5.4 [BUILD] Outbound messaging (`sendmessage`)
- **Tests first**: the stored `context_token` is threaded onto every reply, and a
  send without one is prevented or warned exactly as the reference client does
  (asserted, not assumed); **one `MessageItem` per request**, a caption emitted
  as a separate text message (§6); the wire `client_id` equals the gateway
  `idempotency_key` (§5); a send into a never-observed conversation is impossible
  at this layer (§2).
- **Depends on**: T5.1, T5.3 (context tokens come from inbound), T4.4.

**Correction (T5.4, 2026-08-21):** an observed WeChat group message carries
two non-interchangeable reply fields: its `group_id` (the conversation's
`external_id`) and `to_user_id` (persisted internally as `reply_to_user_id`).
The inbound consumer advances that reply target atomically with the newest
`context_token`, and the DO passes both to the adapter; neither is caller
input. The primary request maps `idempotency_key` to `client_id` exactly; the
required distinct caption request deterministically uses
`${idempotency_key}:caption`, retaining retry safety without inventing a
second API-level message idempotency key.

**Correction (T5.3/T5.4, 2026-09-05):** the earlier direct-message mapping
treated inbound `to_user_id` as both the direct conversation identity and reply
target. Recorded iLink traffic shows that it is the paired bot identity in a
direct inbound message; the actual reply destination is `from_user_id`. Direct
conversations are therefore keyed by, and reply through, the observed
`from_user_id`. The group rule above is unchanged: `group_id` remains the
conversation identity and `to_user_id` remains its separate reply target. The
schema migration repairs only legacy direct rows with exactly one observed
participant; it clears reply context from ambiguous legacy rows rather than
guessing a recipient.

### T5.5 [BUILD] Media (upload, download, R2)
- **Tests first**: **L0 golden vectors from S0.4** for plaintext size/MD5,
  ciphertext size, ciphertext MD5; L1 for `getuploadurl` → encrypt → `POST` →
  `CDNMedia`, and inbound download+decrypt into R2 at
  `{clientId}/{attachmentId}`; an oversized attachment is rejected **at the API
  boundary before any DO memory is committed**; L2 confirms the max-size upload's
  bounded buffer shape matches S0.4's analytical 2.5–3× headroom estimate
  (local workerd cannot measure deployed-isolate peak memory). **OQ-A**: `VOICE`/SILK passes
  through as an opaque `audio/silk` attachment.
- **Implements**: §14 media upload, §10 R2 note.
- **Depends on**: T5.1, T5.4, S0.4, T2.3 (R2 enabled).

### T5.6 [BUILD] Session health, reauth, and typing
- **Tests first**: an injected `errcode -14` flips status to `needs_reauth`,
  emits the C1.5 webhook **exactly once per transition** (not per failed poll),
  and causes subsequent sends to fail fast for the 1-hour cooldown (§11);
  `getconfig`/`sendtyping` implement `setTyping()` and thereby satisfy
  `capabilities.typing` (or, if C1.3's review dropped typing, this assertion and
  the capability are deleted together — not left dangling as in v1);
  `msg/notifystart`/`notifystop` fire on channel start/stop; health writes
  through to C1.1's `clients` columns.
- **Implements**: §14, §11, §13, §6.
- **Depends on**: T5.1, T5.3, T3.2, T6.1 (webhook emission — if Phase 6 has not
  landed, the test asserts the queue publish and T6.1 completes the delivery).

### T5.7 [BUILD] Capability declaration and cache-only reads
- **Tests first**: a transport spy asserts **zero** upstream requests for
  `listConversations`/`listContacts`/`fetchHistory` (§6's `roster:false`); a
  history request predating the first observed message returns the C1.4
  structurally-absent result — `200` with `history_complete:false`, never an
  empty response that claims history is complete; **the WeChat adapter passes
  T3.1's shared conformance suite with its current C1.3 ReplyTarget fixture.**
- **Implementation**: `capabilities = {roster:false, history:false, typing:true}`
  plus cache-backed reads, then replace the API composition root's temporary
  `MockAdapter` default with the complete platform-keyed WeChat dispatch
  (including T5.2's pairing-session driver).
- **Depends on**: T5.3, T5.6, T3.1.

### T5.8 [OPS] Live smoke run (L3)
- **Deliverable**: a manual run on a throwaway account — inbound text → reply →
  inbound image → outbound image + caption — plus a diff of observed traffic
  against the S0.2 corpus, filed as fixture-drift findings.
- **Loop-exempt**: written result is the review. Does not substitute for T5.1–T5.7
  coverage; its job is drift detection.
- **Depends on**: T5.7.

**Result (2026-08-22): passed on a throwaway WeChat account.** The manual
run confirmed pairing, inbound text, outbound text, encrypted file upload,
an actual outbound image plus caption visible in WeChat, and an inbound JPEG
received as a type-2 `image_item` with a CDN reference. Its ciphertext was
downloaded and AES-128-ECB/PKCS#7-decrypted in memory to a valid JPEG; no
credentials, message identifiers, or CDN URLs were retained in the repository.
The run exposed one implementation gap: outbound images had been encoded as
generic files. `0b85ff2` corrected that to WeChat's type-2 `image_item` shape
(including encrypted padded size); parser and regression coverage were added
at the same time. No additional fixture drift was observed.

---

## Phase 6 — Delivery guarantees, webhooks, and rate limits

### T6.1 [BUILD] Webhook subscriptions
- **Implements contract**: **C1.5** (payloads + signature scheme).
- **Tests first**: a reference verifier validates the HMAC over body+timestamp;
  replayed timestamps are rejected; a failing endpoint backs off, reaches the
  DLQ, and auto-disables **without** affecting message persistence.
- **Implements**: §10, §11.
- **Depends on**: T3.4, T2.4, C1.5.

### T6.2 [BUILD] Interest signal wiring
- **Tests first** (L0 policy, L1 wiring): attaching a webhook subscription moves
  a client from idle to hot cadence within one interval; removing it returns the
  client to idle; both transitions are visible in the health endpoint and logged.
- **Implements**: §4.2.
- **Depends on**: **T6.1 and T3.3** (needs both the subscription source and the
  cadence ladder — an ordering an executor would plausibly get wrong).

### T6.3 [BUILD] Per-client send rate limiting — **OQ4**
- **Tests first**: L0 for the limiter policy (window, burst, per-client
  override); L1 that a burst beyond the ceiling yields `429` with `Retry-After`
  and the excess is **not** silently dropped from the queue.
- **Implementation**: DO-storage counters (atomic, read-your-writes per §10).
- **Implements**: §12, §10, §15 Q4.
- **Flag**: the Workers `ratelimit` binding (GA) is deliberately **not** used
  here — approximate and not shared across locations, whereas §10 requires atomic
  per-client counting. It remains right for coarse per-IP/per-token edge
  protection in T8.4.
- **Depends on**: T3.2, T4.4.

### T6.4 [BUILD] Reauth notification path — **OQ-B**
- **Tests first**: exactly one `client.needs_reauth` webhook per transition into
  that state, across a sequence of many consecutive poll failures.
- **Depends on**: T6.1, T5.6.

**Status: done (2026-08-22).** T5.6's durable per-client outbox records one
event for each `connected → needs_reauth` transition and T6.1 delivers its
signed webhook. The L1 regression drives eight subsequent alarm firings after
an injected iLink `errcode -14` and proves no duplicate lifecycle event is
published; separate outage/reconnect tests prove the pending outbox remains
durable and each later, distinct transition receives its own event.

---

## Phase 7 — Auth: human sessions and the OAuth 2.1 authorization server

Parallel with Phases 5–6 **only under S0.5 Branch A**; under Branch B this phase
needs a dedicated owner and grows by ~2 weeks (S0.5).

### T7.1 [BUILD] Human session layer — **OQ2**
- **Implements contract**: **C1.4** (`SessionProvider`).
- **Tests first**: login/logout/rotation; CSRF rejection; cookie flags; **and a
  second `SessionProvider` implementation (an OIDC stub) written in tests to
  prove the seam holds with no change outside the module**.
- **Implementation**: email+password (scrypt via `node:crypto` — `argon2` is
  *not* available in `workerd`), sessions in KV.
- **Implements**: §7.1.
- **Depends on**: C1.4, T2.4, T4.1 (routes live in the auth registry).
- **T7.1 status (2026-08-20): done.** `packages/core/src/auth/scrypt.ts`
  (`node:crypto` scrypt, self-describing `scrypt$N$r$p$salt$hash` format,
  `timingSafeEqual`, constant-work fake hash on malformed/absent stored
  values so a bad `users.password_hash` can't create a timing oracle) +
  `kv-session-provider.ts` (`KvSessionProvider`, `SESSIONS` KV + `DB` D1,
  C1.4's `SessionProvider<EmailPasswordCredentials>`). `/login`/`/logout`
  land in `apps/ui/src/index.ts` per `openapi.yaml`'s `servers:` override
  (UI Worker, not the API Worker T4.1's registry entry might suggest at a
  glance — `docs/contracts/README.md`'s C1.1 note explains the shared
  `SESSIONS` KV binding). CSRF: double-submit cookie (`cg_csrf`, not
  HttpOnly, checked against `X-CSRF-Token` on `/logout`), new design not
  previously in the spec — documented inline in `openapi.yaml`'s file
  header ADDITION note, scoped to the one route that exists today. Tests:
  `packages/core/src/auth/scrypt.test.ts` (7, L0) +
  `apps/ui/test/session-routes.test.ts` (15, L1, real KV+D1 via
  Miniflare) — login success/wrong-password/unknown-email/malformed-body;
  logout valid-CSRF/missing-CSRF/mismatched-CSRF/no-session-idempotent;
  cookie flag assertions (HttpOnly on `cg_session`, not on `cg_csrf`;
  Secure/SameSite=Lax/Path=/ on both); `KvSessionProvider.rotate()`
  success + reject-on-dead-session (no REST route for rotation yet, so
  the provider is the only place this criterion could be proven);
  `invalidate()` idempotency. Second-`SessionProvider` seam proof: reused
  `contracts/session-provider-stub.ts`'s `OidcSessionStub` (newly exported
  from `contracts/package.json` for this cross-package test use) driven
  through the same assertions as `KvSessionProvider` — `Session` field-set
  parity and identical `validate()`/`rotate()`/`invalidate()` behavior
  downstream of `authenticate()`, proving OQ2's ruling holds against the
  real implementation, not just the two stubs `auth.session-provider.
  test.ts` already covered. Full repo suite: 623/623 passing; `packages/
  core`'s coverage gate still passes with `kv-session-provider.ts`
  excluded (workerd-only, real coverage comes from the consuming L1 suite
  above, per the established `client-session-do.ts` pattern).
  **Round-1 review (2026-08-20, no blocking findings)** fixed two
  non-blocking items: `openapi.yaml`'s `CsrfToken` header parameter was
  `required: true` unconditionally, mismatching `/logout`'s actual
  conditional enforcement — changed to `required: false` with prose
  describing the rule; and `apps/ui/src/index.ts`'s hand-matched
  `/login`/`/logout` routes had no drift guard against
  `contracts/auth.ts`'s `ROUTE_SCOPE_TABLE` — added
  `apps/ui/test/route-drift.test.ts`. Also deduplicated `scrypt.ts`'s
  base64 helpers against `crypto/key-ring.ts`'s already-public ones.
  **Round-2 review (2026-08-20)** found one blocking, mechanical
  regression from the round-1 dedup: removing scrypt.ts's two
  100%-covered local helpers shrank `packages/core`'s instrumented line
  count, dropping actual coverage to 99.37% against a threshold
  (`vitest.config.ts`) still carrying the pre-dedup 99.39% figure —
  `autoUpdate` only ratchets upward, so it did not self-correct. Fixed by
  setting the threshold to the real current value (99.37).

### T7.2 [BUILD] Admin bootstrap
- **Tests first**: the bootstrap secret is rejected as a live credential after
  first run; the created admin can rotate its own credential and can be disabled
  — none of it requiring a redeploy.
- **Implements**: §7 admin credential.
- **Depends on**: T7.1.
- **T7.2 status (2026-08-20): done.** No HTTP surface existed anywhere for
  any of §7's three named capabilities (bootstrap, credential rotation,
  disabling) — all three designed from scratch this task, documented
  doc-first in design-spec.md §7's correction note before the code, per
  CLAUDE.md §4. `POST /admin/bootstrap` (`packages/core/src/auth/
  admin-bootstrap.ts`'s `bootstrapAdmin()`/`adminExists()`): "one-time" is
  enforced by checking whether any `users.is_admin = 1` row already exists,
  not a consumed-flag on the secret; wrong secret and "admin already
  exists" are uniformly rejected (`401`, same convention as `authenticate()`
  never distinguishing why); the bootstrap secret itself is compared via
  SHA-256-then-`timingSafeEqual` so unequal-length inputs don't leak via
  early return. On success, mints a session exactly like `/login`. `POST
  /account/password` (`KvSessionProvider.changePassword()`): requires the
  live `oldPassword` even though the caller already holds a valid session,
  so a hijacked session cookie alone cannot lock the real owner out;
  requires CSRF like `/logout`. Disabling: `users.disabled` column
  (migration `0005_users_disabled.sql`), checked in both
  `authenticate()` (blocks new logins) and, deliberately, `validate()`
  too (kills an already-live session immediately — the entire point of
  "disabled if compromised" is incident response) — the extra D1 read
  this adds to every `validate()` call is a disclosed, accepted tradeoff,
  not an oversight. No self-service HTTP route flips `disabled` in this
  task — a direct D1 write is enough to satisfy "none of it requiring a
  redeploy," and a real admin-management surface (who may disable whom)
  is a separate, unscoped design question. Both new routes hosted by the
  UI Worker, same `servers:` override pattern as `/login`/`/logout`.
  `ROUTE_SCOPE_TABLE` grew from 23 to 25 operations (`bootstrapAdmin`,
  `changePassword`); every count assertion referencing the old totals
  (`contracts/auth.route-table.test.ts`, `docs/contracts/README.md`'s C1.2/
  C1.4 rows) updated in the same change. Tests: `apps/ui/test/
  admin-bootstrap.test.ts` + `admin-bootstrap-success.test.ts` (the one
  bootstrap test needing a genuinely clean D1 slate lives in its own file —
  vitest-pool-workers storage isolation is per-file, not per-test, and
  `bootstrapAdmin()`'s "one-time" check is global, not per-email, so it
  cannot share a file with any test that deliberately seeds an admin row);
  covers bootstrap success/wrong-secret/already-bootstrapped/short-password/
  malformed-body, password-change success/wrong-old-password/missing-CSRF/
  no-session/short-new-password, and disabled-enforcement at both
  `authenticate()` and `validate()` (including re-enabling). Full repo
  suite: 642/642 passing; `arch:check` 6/6; schema-migration drift test
  19/19 (the new `disabled` CHECK constraint is caught by
  `checkClausesOf()`, T3.3's drift-test machinery, without modification);
  `packages/core`'s coverage gate unaffected (`admin-bootstrap.ts` excluded
  from L0 coverage for the same workerd-only-instrumentation reason as
  `kv-session-provider.ts`, real coverage from the apps/ui L1 suite above).
  **Round-1 review (2026-08-20)** found one blocking, two non-blocking.
  Blocking: `bootstrapAdmin()`'s "one and only admin" guarantee was a pure
  application-level check-then-insert (`adminExists()` then `INSERT`) — a
  TOCTOU race letting two concurrent correct-secret calls both create an
  admin row. Fixed with a DB-level guarantee, `idx_users_single_admin`
  (`contracts/schema.sql`, `migrations/0006_users_single_admin_index.sql`),
  a partial unique index on `users(is_admin) WHERE is_admin = 1` — same
  pattern as `idx_messages_client_idempotency`; the losing `INSERT`'s
  constraint violation is folded into the existing uniform-rejection catch.
  Verified via a standalone `node:sqlite` check and a new concurrency
  regression test (`apps/ui/test/admin-bootstrap-concurrency.test.ts`,
  real `Promise.all`-driven concurrent requests against Miniflare D1; 5
  consecutive clean runs). Non-blocking, both fixed: `handleChangePassword`
  and `handleBootstrapAdmin` (`apps/ui/src/index.ts`) each had one D1 call
  that could throw on a transient error and was unwrapped —
  `KvSessionProvider.validate()`'s new disabled-check read (violating its
  own documented "null, not an error" contract if left uncaught at the call
  site) and the post-bootstrap `authenticate()` call respectively. Both now
  translate any throw to `internal_error` (500) at the call site rather
  than the interface itself, since `SessionProvider.validate()`'s
  null-not-error guarantee should hold for every implementation, not just
  this one. Full repo suite after fixes: 643/643 passing (45 files);
  `typecheck`/`arch:check`/schema-migration drift all clean; coverage gate
  unaffected (97.72/91.46/97.67/99.37, unchanged — `admin-bootstrap.ts`
  stays excluded from L0). **Round-2 review (2026-08-20): no new blocking
  findings — converged.** The reviewer independently stress-tested the
  concurrency regression test itself (temporarily degraded
  `idx_users_single_admin` to a non-unique index, confirmed the test then
  fails with two admin rows created, reverted) to prove it's load-bearing
  rather than vacuously passing. Three non-blocking notes: (i) the INSERT
  try/catch in `admin-bootstrap.ts` also folds a hypothetical transient D1
  error into the uniform `401` — already disclosed as intentional in that
  function's own doc comment (avoids a user-enumeration leak via a
  distinct email-collision message), no change; (ii) no test exercised the
  specific "no admin exists yet, but the requested email already belongs
  to an existing non-admin user" path through the INSERT-catch — added
  (`apps/ui/test/admin-bootstrap.test.ts`, placed before any test in the
  file seeds an admin row, since `adminExists()`'s pre-check would
  otherwise short-circuit before ever reaching the path under test); (iii)
  `handleChangePassword`'s existing catch around the final `UPDATE`
  folding a hypothetical transient error into the same `401` as "wrong old
  password" is consistent with `changePassword()`'s own throw-based
  uniform-rejection contract (unlike `validate()`'s null-not-error
  contract, which round-1 specifically fixed) — correct as designed, no
  change. Full suite after closing (ii): 644/644 passing (45 files).
  **T7.2 closed.**

### T7.3 [BUILD] OAuth 2.1 authorization server *(splits into T7.3a/T7.3b under S0.5 Branch B)*
- **Tests first**: a conformance suite — PKCE required, no implicit grant, exact
  redirect-URI matching, one-time codes, revocation effective within the KV cache
  TTL, tokens introspectable by the API Worker.
- **Implements**: §7.2, §10.
- **Depends on**: S0.5 (branch), C1.4, T7.1.
- **Status (2026-08-22): done.** The pinned, reviewed Branch-A provider
  (`@cloudflare/workers-oauth-provider` 0.10.3) now serves `/authorize`,
  `/token`, `/register`, and OAuth discovery from the API Worker. `OAUTH_KV`
  is an alias of the existing per-environment session KV namespace; the two
  stores use disjoint prefixes (`session:` vs provider-owned `client:`,
  `grant:`, and `token:`), so they share quota without sharing records.
  `/authorize` validates the full request before redirecting only to the
  trusted UI login origin; it never auto-approves a grant. T7.5 supplies the
  session-aware consent completion, while T8.1 moves `/v1` behind the
  provider's protected-resource handler. The L1 conformance test exercises
  dynamic registration, S256-only PKCE, implicit-flow rejection, exact
  redirect URI matching, one-time authorization-code exchange, API-local
  encrypted-props introspection, and immediate effective revocation. A
  code-digest-keyed Durable Object leases each authorization-code exchange:
  the provider's non-atomic KV consume is therefore entered by only one
  request at a time; a simultaneous exchange returns `temporarily_unavailable`
  or observes `invalid_grant`, never a second token.

### T7.4 [BUILD] Scope + enumerated-grant enforcement
- **Implements contract**: **C1.4** (the route→scope table is the generator input).
- **Tests first**: a generated matrix over (scope × endpoint × in-grant /
  out-of-grant client) covering every C1.2 route, asserting explicitly: a
  `messages:read` token **cannot** send; a grant does **not** extend to a client
  added after issuance (403 + re-consent path); `admin:metadata` cannot read any
  message body anywhere. A C1.2 route added without a scope entry fails the
  generator — the drift guard.
- **Implements**: §7, §12.
- **Depends on**: **T4.1** (the router is the matrix's route source) **and T7.3**.
- **Status (2026-08-22): done.** `ROUTE_SCOPE_TABLE` is now the single
  executable policy input: the generated core matrix proves every scoped route
  accepts its declared scopes and rejects each required scope when absent, and
  the existing compile-time table-exhaustiveness guard rejects a C1.2 operation
  added without an entry. A second live matrix drives every client-addressed
  OAuth route with an in-grant and omitted client (including form, nested
  conversation, and stream routes). The API Worker's production boundary
  resolves a grant and applies that policy before any scoped route handler runs,
  returning the standard `unauthenticated` or `insufficient_scope` envelope.
  The pairing stream's `oauth2-or-session` alternative validates its UI session
  and client ownership instead; its OAuth leg still requires `clients:read` and
  an enumerated client. The UI Worker proxies the browser-facing stream through
  its API service binding, so its host-only session cookie is never expected to
  cross Worker origins. T8.1 replaces only the temporary dev-grant resolver with
  provider-token introspection. The runtime suite also locks in that
  `messages:read` cannot send and `admin:metadata` cannot read message bodies.

### T7.5 [BUILD] Consent screen at client-ID granularity
- **Tests first**: the rendered page never offers an "all my clients, including
  future ones" option; re-consent for one added client does not re-grant others.
- **Implements**: §7.
- **Depends on**: T7.3, T7.4.

### T7.6 [BUILD] Audit logging
- **Implements contract**: C1.4 (record shape).
- **Tests first**: a test enumerating every C1.2 route `contracts/auth.ts`'s
  `CONTENT_ROUTES_REQUIRING_AUDIT` names, asserting each writes exactly one
  `audit_log` row (actor, token id, client id, conversation id, count,
  timestamp) — **so a new content route added without an audit write fails
  CI** rather than depending on reviewer diligence. Covers both `admin:content`
  access and third-party reads (§12 requires both). **Correction (Phase 1
  drift check, 2026-08-18)**: this line previously said "every C1.2 route
  returning message bodies," which is narrower than §12's actual rule (every
  `admin:content` access, not only message-body reads) and than what
  `openapi.yaml`'s `adminListUserConversations` route already commits to in
  its own description. `CONTENT_ROUTES_REQUIRING_AUDIT` is now the
  authoritative generator input — read it, don't re-derive "which routes
  need an audit write" from §12's prose a second time.
- **Depends on**: T7.4, T2.4.

---

## Phase 8 — API Worker completion

### T8.1 [BUILD] Swap dev auth for real auth
- **Tests first** (v1 had none, on the one task whose job is proving nothing else
  changed): a test asserting the Phase 4 suite's **only** modification is the
  token-acquisition helper — enforced by a diff check scoped to that single
  fixture file, so "passes unchanged except for token acquisition" is a bounded,
  machine-checked claim rather than an open exception clause; plus a grep test
  that the dev shim no longer exists anywhere in the tree.
- **Implementation**: replace the shim with C1.4 token verification.
- **Depends on**: T7.3, T7.4, T4.2, T4.3.

### T8.2 [BUILD] Admin endpoints
- **Tests first**: metadata routes succeed with `admin:metadata` alone; content
  routes reject it; both content routes write audit rows.
- **Implements**: §8, §7.
- **Depends on**: T8.1, T7.6.

### T8.3 [BUILD] Public API documentation generation
- **Tests first**: the drift test (router ⟷ C1.2 ⟷ published docs) fails on any
  mismatch; a docs test asserts the §2 origination constraint and the WeChat
  history constraint appear in the **overview**, not only an error appendix.
- **Implements**: §2, §6, §8.
- **Depends on**: T8.2, C1.2.

### T8.4 [BUILD] Edge protections
- **Tests first**: per-token/per-IP limits produce correct 429 semantics and do
  not interfere with T6.3's per-client ceiling; oversized requests and timeouts
  are rejected with taxonomy errors.
- **Depends on**: T8.1, T6.3.

---

## Phase 9 — MCP Worker (stateless proxy)

### T9.1 [BUILD] Stateless MCP server
- **Implements contract**: **C1.6**.
- **Tests first**: an L1 test that the handler serves `initialize`/`tools/list`
  matching C1.6 schemas exactly.
- **Implementation**: the SDK-v2 `createMcpHandler` and `McpServer` factory from
  `@modelcontextprotocol/server`, mounted directly as a Worker `fetch` handler.
  Do **not** add Cloudflare's broad `agents` package solely for its thin HTTP
  wrapper, and do **not** use `McpAgent`, which is deprecated and feature-frozen,
  matching §4's note.
- **Depends on**: C1.6, T7.3 (tokens), T8.1.

### T9.2 [BUILD] Tool wrappers + REST parity
- **Tests first**: (a) an architecture test that `apps/mcp` imports no domain
  logic, touches no binding except the API Worker service binding, and never
  inspects scopes; (b) **a parity test driving each tool and its corresponding
  C1.2 endpoint with equivalent inputs, asserting identical results and identical
  errors** — the automated guard against §4's drift concern.
- **Implements**: §9, §4; `CLAUDE.md` §6.
- **Depends on**: T9.1, T8.3.

---

## Phase 10 — Web UI

### T10.1 [BUILD] Shell and auth
- **Tests first**: component/route tests for login, client list, status, and
  health rendering, driven by C1.2-generated fixtures (no live backend).
- **Implementation**: SPA on Workers static assets (per S0.6's DEVIATION) or
  Pages if that deviation is rejected.
- **Depends on**: **T7.1** (login must exist), T4.2, C1.2.

### T10.2 [BUILD] Pairing UI over SSE
- **Implements contract**: **C1.5b** (FINAL by now — G1 has resolved).
- **Tests first**: every C1.5b event renders a distinct, correct UI state (driven
  from `MockAdapter`); a dropped connection reconnects and **resumes from current
  state** without restarting pairing; the stream closes on terminal states rather
  than leaking an open DO connection; the browser never polls
  `GET /v1/clients/{id}` during pairing (§11 rules that out).
  **Correction (Phase 1 drift check, 2026-08-18)**: this line previously said
  "the UI state-machine test written at C1.5b is the starting point — this
  task begins from an existing failing test." No such test exists or could
  exist inside Phase 1 (no UI, no `MockAdapter` yet) — see C1.5b's own
  DEVIATION note. **This task writes that test itself, from scratch**; C1.5b's
  actual Phase 1 sufficiency proof was C1.3's contract-local reference-stub
  driver instead, which this task's `MockAdapter`-driven test is a genuinely
  new artifact building on, not continuing.
- **Implementation**: `GET /v1/clients/{id}/pairing/events` served by the client
  DO; QR display; "refreshing QR" on `expired`; verify-code prompt posting to
  `POST /v1/clients/{id}/verify-code`.
- **Cost note**: S0.3 measured the billed duration of holding this response open
  (up to 5 min/attempt disqualifies hibernation, §4.2) — if that measurement was
  material, the stream carries the mitigation S0.3 recommended.
- **Depends on**: T10.1, T5.2, T3.2, C1.5b FINAL.

### T10.3 [BUILD] Client management, risk disclosure, minimal inbox
- **Tests first**: **pairing cannot complete without the §12 risk-2 disclosure
  having been displayed and acknowledged**, and the acknowledgement is persisted
  to C1.1's `user_disclosure_acks` (timestamp + `text_version`) — asserted
  end-to-end, because §12 calls for explicit disclosure, not an internal rate
  limit alone.
- **Implementation**: add/remove/re-pair; a minimal read-only inbox for debugging
  (§11); the disclosure that the bot is bound to the user's real WeChat identity
  and that automated behaviour risks that personal account.
- **Flag**: **OQ6** — if `allowFrom` management is ruled in scope it is a screen
  here; if not, the UI states "owner only" explicitly rather than omitting it.
- **Depends on**: T10.2, T2.4 (the acks table).

### T10.4 [BUILD] Admin UI
- **Tests first**: metadata views function with a token holding only
  `admin:metadata`; reading any message body requires a distinct action, verified
  by asserting the new `audit_log` row afterwards.
- **Implements**: §11, §7.
- **Depends on**: T10.1, T8.2, T7.6.

---

## Phase 11 — Observability and cost control

### T11.1 [BUILD] Per-client health surfacing
- **Tests first**: `GET /v1/clients/{id}` returns the §13 triple; **an admin
  query answers "which clients are stuck, and since when?" in one call**,
  asserted against seeded stuck/healthy clients — served by C1.1's denormalised
  columns, not by fanning out across DOs.
- **Depends on**: T3.2, T4.2, T8.2.

### T11.2 [BUILD] Structured logging + Workers Observability
- **Tests first**: logs are queryable by `client_id`, `platform`, and event type;
  **T2.5's fuzz corpus is re-run against real production-shaped log output** and
  finds zero secrets.
- **Depends on**: T2.5, T5.7.

### T11.3 [BUILD] Alerting
- **Tests first**: synthetic conditions fire each alert — (a) consecutive-failure
  threshold per client, (b) DLQ depth > 0, (c) **DO duration trending toward the
  §4.2 budget** (a cost alert, explicitly required by §13, not just a hard-error
  alert) — each linking a runbook entry.
- **Depends on**: T11.1, T11.2, T6.1.

### T11.4 [OPS] Cost dashboard and validation
- **Deliverable**: measured **billed** GB-s per active client reported weekly
  against S0.3's projection, with the pre-committed decision rule (S0.3's 2x /
  10x / 0.1x branches) triggering a cadence-ladder or architecture revisit
  before onboarding more clients. Completed-alarm duration telemetry is useful
  only as a lower-bound signal: it must be cross-checked against Cloudflare's
  billed-duration source (or interruption-safe per-cycle accounting) for the
  same window, with that comparison recorded in the weekly report, before an
  S0.3 branch can be selected. **Not a `[BUILD]` task** — it is a measurement
  with a decision rule, and v1 mislabelled it; loop-exempt, the written report
  is the review.
- **Implements**: §4.2.
- **Depends on**: T11.3, T3.3.

---

## Phase 12 — Security hardening and launch readiness

All `[OPS]` — drills, reviews, and measurements whose deliverable is a written
result. Loop-exempt per the preamble; each still produces a document that a human
reads before launch.

### T12.1 [OPS] Key rotation drill
- **Deliverable**: rotating the master key re-wraps every client blob to a new
  `key_id` in staging with zero downtime and zero schema change (T2.6's rotation
  test run against staging data), documented as a runbook.
- **Implements**: §10, §12. **Depends on**: T2.6, staging deploy.

### T12.2 [OPS] Threat-model review against §12
- **Deliverable**: a written review tying each §12 claim to a specific passing
  test — API Worker cannot unwrap credentials (T2.1/T2.6), no API surface returns
  credential material (T4.2), audit coverage complete (T7.6), redaction verified
  against real logs (T11.2).
- **Depends on**: T11.2, T7.6.

### T12.3 [OPS] Third-party dependency review
- **Deliverable**: every runtime dependency locked, hashed, and human-reviewed
  per `CLAUDE.md` §7; a lockfile test asserting `openclaw-weixin` is **absent** —
  it is a reference read at a pinned commit, never an installed dependency (§3).
- **Depends on**: T5.7.

### T12.4 [OPS] Load, soak, and failure injection
- **Deliverable**: **25 clients** (half the 50-client fleet §4.2 prices out, so
  the run is meaningful without pre-committing the full budget) polling for 24h
  with no cursor loss, no duplicate deliveries, no unbounded DLQ growth —
  eviction verified via S0.3's incarnation counter, not assumed; injected
  mid-flight eviction, D1 errors, and R2 errors each degrade cleanly with a
  surfaced status.
- **Depends on**: T11.3, T5.7, T6.3.

### T12.5 [OPS] Launch documentation
- **Deliverable**: docs covering the §2 constraints, the §12 risk-2 ban exposure
  and incident process, retention posture (including that archival is deferred),
  and the OQ5 outcome with its implications for service continuity.
- **Depends on**: T12.2, T12.4, T8.3.

---

## Phase 13 — Phase-2 platform readiness (post-v1)

Telegram Bot API first (lowest risk; `roster: true`, `history: true`), then
WhatsApp Cloud API. Each is a new `packages/adapters/*` that must pass T3.1's
conformance suite **unmodified** — the automated audit of whether C1.3 held.
Webhook-driven inbound replaces alarm-driven polling, the first real test of the
§6 boundary. Revisit **OQ-D** here. If the first phase-2 adapter needs interface
changes, that is information about §6, not just about the new adapter.

---

## Phase 14 — Management UX and account lifecycle

This post-launch slice makes the current personal/small-scale UI usable as a
managed gateway without widening the public OAuth API by accident. Private UI
routes are service-binding-only; every one still performs its own session,
ownership/role, and CSRF enforcement in the API Worker. It preserves the
existing one-administrator invariant: new administrators, role changes, and
hard user deletion are deliberately out of scope.

### T14.1 [CONTRACT] Private management model and retention boundary
- **Deliverable:** reviewable private UI DTO/route contract plus append-only
  migrations for user security state, administrative events, and repairable
  provider-revocation work. Amend §7/§10/§11/§12 before code.
- **Must specify:** optional client-label normalization (trim + NFC; 1–128
  Unicode scalar values after normalization or `null`), the `me` viewer
  projection, active-grant representation, safe media response policy, and
  exact local/relative timestamp semantics. “Delete user” is named
  **deactivate**: it retains durable history and the email, denies all access,
  and disconnects platform clients; reactivation requires fresh pairing.
- **Security invariant:** maintain exactly one administrator. Only normal users
  can be created; create/reset passwords are supplied out of band and never
  returned or event-logged. A session version invalidates all browser sessions
  on password/security changes. Disabled users and D1-revoked grants are denied
  on every bearer path before provider cleanup completes.
- **Depends on:** C1.1, C1.2, C1.4, T7.2, T7.3.

### T14.2 [BUILD] Account-security and OAuth-grant revocation core
- **Tests first:** normal-user creation rejects duplicate/malformed credentials;
  reset/deactivate/reactivate preserve the one-admin invariant; session and
  bearer access fail immediately after reset/deactivation; all active grants
  are denied in the D1 mirror; provider-revocation failure leaves a durable,
  retryable repair record without restoring access; administrative events omit
  passwords, tokens, and credentials.
- **Implementation:** session-version enforcement, disabled-user bearer check,
  grant-revocation coordinator, administrative event writer, and narrow private
  user/grant service routes. Provider revocation follows immediate D1 denial;
  a scheduled/retryable reconciler closes any external-provider gap.
- **Depends on:** T14.1.

### T14.3 [BUILD] Private ownership-safe management and media routes
- **Tests first:** `/me` exposes only viewer-safe facts; normal users cannot
  enumerate or mutate other users, grants, or media; every mutation requires
  CSRF; an active grant lists its application, scopes, and enumerated gateway
  clients; revoking one grant never deletes the global OAuth registration; media
  rejects cross-user IDs indistinguishably and has `private, no-store`,
  `nosniff`, safe disposition, and inline-type allowlist coverage.
- **Implementation:** UI/API service-binding routes for viewer identity, user
  administration, connected-MCP-grant listing/revocation, and stored attachment
  streaming. Keep these out of public `/v1` unless a separate contract decision
  later explicitly exposes them.
- **Depends on:** T14.2, T6.1, T7.5.

### T14.4 [BUILD] Connection setup and dashboard navigation
- **Tests first:** a server-derived navigation shell keeps Dashboard/Inbox/
  Connected MCP apps/Account paths reachable, preserves safe login return paths,
  and never treats a query parameter as authorization; admin navigation appears
  only for an admin viewer. Label-first WeChat pairing acknowledges risk before
  creation and forwards the normalized optional label through both private and
  public creation paths. Fixed-clock UI tests cover exact timestamp, relative
  age, and never/unknown poll states.
- **Implementation:** shared navigation, account page, label-first WeChat form,
  and dashboard freshness presentation. Other platform choices remain visible
  only as unavailable future adapters, never selectable connections.
- **Depends on:** T14.1, T14.3, T10.3.

### T14.5 [BUILD] Inbox, connected-MCP-app, and admin management views
- **Tests first:** inbox pages show ordered message timestamp/direction/status,
  render permitted image/media through the private route, use an explicit
  attachment affordance for non-inline media, and preserve pagination; captions
  appear only from the deliberate safe projection. Connected-MCP-app revocation
  and every admin create/reset/deactivate/reactivate action exercise the private
  backend authorization and error states. Existing explicit, audit-logged admin
  content actions remain separate from metadata and user management.
- **Implementation:** user-facing Inbox and Connected MCP apps pages plus the
  Admin user-lifecycle view, all within the existing UI Worker.
- **Depends on:** T14.3, T14.4.

### T14.6 [OPS] Management UX security and release review
- **Deliverable:** a written review reconciling the private-route surface with
  §7/§11/§12, schema and public-doc drift checks, and a staging smoke record for
  create/disable/reactivate, grant revoke, navigation, freshness, and safe media
  display. Confirm the current personal/small-scale WeChat operating boundary is
  unchanged; this slice does not satisfy the separate 25-client or cost gates.
- **Depends on:** T14.2–T14.5, T12.2.

---

## Phase 15 — Responsive Material application shell

This presentation-only follow-on modernizes the existing private UI without
adding a second frontend runtime or changing its service-binding/API authority
boundaries. It does not add a message composer, platform capability, public
route, or client-side authorization decision.

### T15.1 [BUILD] Material-pattern responsive SPA refresh
- **Tests first:** pure navigation tests prove same-origin application routes
  are recognized as client-routable while login/consent/external destinations
  retain full navigation; the existing server-derived Admin-entry rule remains
  unchanged. Presentation tests pin route labels and accessible status metadata
  without coupling to implementation-specific DOM structure.
- **Implementation:** replace document navigation between application sections
  with History API navigation and `popstate` re-rendering; use a local
  Material-inspired component vocabulary (app bar, responsive nav, cards,
  buttons, fields, chips, elevation, focus states, and bounded media) in the
  existing framework-free static assets. Reflow grids, forms, actions, and
  message content for narrow touch screens and desktop widths.
- **Done when:** Dashboard, Inbox, Connected MCP apps, Account, and an
  authorized Admin page transition without a full document load; Back/Forward
  restores the selected app section; the same private endpoint/CSRF behavior
  remains intact; CSS has narrow-screen and desktop layouts; UI/API tests and
  a manual staging viewport smoke pass.
- **Depends on:** T14.6.

### T15.2 [BUILD] MCP consent clarity and owner display names
- **Tests first:** consent tests prove every requested supported scope is
  rendered and selectable, while an empty supported-scope request has a clear
  non-approvable explanation and cannot mint a zero-capability grant. Private
  management-route tests prove an authenticated owner can set, replace, or
  clear only their own optional display name; the reported OAuth client name,
  provider grant, and authorization scope are unchanged. Migration tests cover
  the per-user preference relation.
- **Implementation:** retain OAuth's client-requested scope boundary—never
  infer scopes—but present its empty case explicitly. Add a D1 preference
  relation keyed by `{user_id, oauth_client_id}`, and a CSRF-protected private
  UI bridge for owner display-name updates. Connected MCP apps shows the
  reported name alongside an editable optional owner name; re-consent retains
  the preference for the same OAuth client ID.
- **Done when:** a consent page cannot silently produce an empty-scope grant;
  requested permissions remain visible and individually narrowable; an owner
  can name, rename, and clear only their own MCP-app display name without
  changing the client-reported identity or any grant authorization; migration,
  API/UI, type, and drift checks pass.
- **Depends on:** T15.1, T7.5, T14.3.

### T15.3 [BUILD] Signed-in consent recovery navigation
- **Tests first:** consent-shell tests prove a session-derived application nav
  appears before successful and failed consent content, while unauthenticated
  login/OAuth redirects retain their existing full-navigation behavior.
- **Implementation:** load the existing viewer-safe identity before rendering
  consent content, render the shared signed-in navigation for all consent
  outcomes, and discard a delayed consent response if the user has navigated
  elsewhere in the SPA.
- **Done when:** a signed-in user can leave successful, missing, expired, or
  unavailable consent states for Dashboard, Inbox, Connected MCP apps, and
  Account without changing any authorization decision; UI/API/type/drift
  checks pass.
- **Depends on:** T15.1, T7.5.

### T15.4 [BUILD] MCP OAuth scope discovery
- **Tests first:** MCP discovery tests prove protected-resource metadata and
  the first bearer challenge advertise exactly the scopes required by the
  exposed MCP tool surface, excluding connection-management and admin scopes.
- **Implementation:** derive the MCP resource's discoverable scope set from
  the typed tool contract, expose it as `scopes_supported` in protected-resource
  metadata, and include the same set in the initial `WWW-Authenticate`
  challenge. The API remains the sole OAuth authority and consent still grants
  only explicitly requested scopes.
- **Done when:** a standards-conforming general-purpose MCP client can discover
  and request the visible non-admin tool permissions; no management/admin
  capability is advertised or implicitly granted; MCP, API, type, and drift
  checks pass and the reviewed change is deployed to staging.
- **Depends on:** T9.1, T9.2, T15.2.

### T15.5 [BUILD] Name MCP apps during consent
- **Tests first:** consent API/UI tests prove a user can enter a valid optional
  personal name while approving an OAuth request; it becomes visible on the
  resulting active grant, while denial, an invalid name, and an omitted name
  do not create or alter a preference.
- **Implementation:** add an owner-only existing-name projection to the
  consent request, an optional normalized display-name field to an approved
  decision, and a labelled consent-form input prefilled from that projection.
  Persist the preference only in the successful grant transaction; retain the
  Connected MCP apps editor for later rename or clear actions.
- **Done when:** a new or re-authorized MCP app can be given a private personal
  name at approval without modifying OAuth client metadata, scopes, selected
  gateway clients, or the denial path; API/UI/contract/type/drift checks pass
  and the reviewed change is deployed to staging.
- **Depends on:** T15.2, T15.3.

### T15.6 [BUILD] MCP inbound-attachment download
- **Tests first:** API, policy, and MCP-parity tests prove an explicitly
  granted `messages:read` caller can retrieve a stored inbound attachment's
  exact bytes, MIME type, and byte count through `download_attachment`; a
  missing/other-owner attachment is `404`, an owned client omitted from the
  grant is `403`, and a token without `messages:read` is rejected before the
  handler. The tests also prove the REST stream uses private/no-store,
  nosniff, forced-download headers; no response reveals an R2 key or
  platform-private reference; and a real OAuth read writes exactly one audit
  row before its bytes are returned.
- **Implementation:** add the public, OAuth-protected
  `GET /v1/attachments/{id}` route, scoped to `messages:read`. Resolve its
  attachment row then reuse the existing owner/grant client check; stream the
  R2 object only after that check and write the existing content-access audit
  entry before returning it. Add the thin `download_attachment` MCP wrapper:
  it translates `{id}` to that GET and converts only its successful binary
  response to JSON-safe base64 plus MIME type and byte count. It does not
  inspect a bearer token, authorize access, make signed URLs, or expose R2/
  platform identifiers. The existing 10 MiB attachment bound remains the
  maximum individual MCP result source.
- **Done when:** an MCP client authorized for a selected WeChat client can
  retrieve a received image/file attachment by `attachment_id`, decode its
  bytes faithfully, and cannot retrieve another client's or ungranted media;
  API/MCP/contract/type/drift checks pass, the reviewed change is deployed to
  staging, and a staging MCP client can retrieve one received image.
- **Depends on:** T15.4, T9.2, T14.3.

### T15.7 [BUILD] Active-conversation reply-window polling
- **Tests first:** API/DO integration tests prove a successful message send
  moves its selected connected client from idle to hot immediately and that a
  later successful send renews the bounded lease. A successfully queued inbound
  platform message must renew it too. A replayed idempotency key,
  rejected/failed outbound send, and inbound queue failure must not create or
  renew interest; an interest-registration failure must not turn an already
  accepted inbound or outbound message into an error. Existing scheduler tests continue to
  prove expiry cools through warm to idle.
- **Implementation:** after a fresh successful `sendMessage` result, ask the
  owning ClientSessionDO to register a five-minute transient interest lease.
  In the DO, renew the same lease only after an inbound message has been
  accepted by the inbound queue. Keep the lease entirely inside the existing
  DO scheduler: it wakes a connected idle client now, uses the existing
  ~35-second hot long poll, and overwrites rather than accumulates expiry. Do
  not add a client-controlled cadence endpoint, a new OAuth scope, or a
  permanent always-on setting.
- **Done when:** gateway/MCP sends and accepted user replies no longer wait
  for an idle five-minute alarm; ongoing successful back-and-forth remains hot
  while either side continues interacting, then automatically returns to the
  existing warm/idle cost envelope after activity stops. API/DO/type/drift
  checks pass, the reviewed API change is deployed to staging, and a one-client
  staging reply smoke records the observed latency.
- **Depends on:** T3.3, T4.3, T9.2.

### T15.8 [BUILD] Viewport-bounded application scrolling
- **Tests first:** static UI-shell coverage proves the document viewport is
  non-scrolling and that Inbox exposes a separately labelled, keyboard-focusable
  conversation/message scroll region. Dashboard and connected-MCP lists must
  retain their own bounded list regions rather than extending the application
  shell.
- **Implementation:** make the signed-in SPA shell viewport-bounded, preserving
  the navigation and page heading while an overflowing list scrolls inside its
  own region. Keep mobile support with dynamic viewport units, avoid clipping
  short or empty states, and retain visible keyboard focus treatment. Do not
  change API routes, pagination, or message ordering.
- **Done when:** a long Inbox scrolls only its conversation/message region,
  long dashboard and MCP lists remain bounded within the shell, and ordinary
  short pages remain usable on mobile and desktop. UI tests and the reviewed
  staging smoke pass.
- **Depends on:** T15.1, T15.5.

### T15.9 [BUILD] WeChat inbound mojibake recovery
- **Tests first:** parser tests reproduce a Chinese UTF-8 string received as
  Latin-1 byte characters (including a valid three-byte Han character with no
  C1 byte) and prove it is persisted as the original Unicode text. Ordinary
  Latin text (including Latin Extended), non-byte Unicode, malformed UTF-8
  byte strings, and non-Han recoveries must remain unchanged. The one
  unavoidable exception is a byte-valued Latin-1 lookalike that strictly
  decodes to Han text (for example `ä¸­`): because iLink provides no encoding
  signal, the gateway deliberately prefers the recovered Han value and tests
  that ruling. An affected inbound message must round-trip through the WeChat
  poll/parser, queue, D1, REST, and MCP projection.
- **Implementation:** normalize only the observed iLink text-field failure at
  the WeChat ingress boundary, before the inbound queue and D1 persistence.
  Require a conservative, lossless byte-to-UTF-8 round trip rather than a
  heuristic charset guess. Correct the one confirmed staging record by its
  immutable message ID after the deployment is verified; preserve its message
  identity, ordering, status, and all unrelated rows.
- **Done when:** new affected WeChat inbound messages are stored as readable
  Unicode and are therefore returned correctly through REST, UI, and MCP;
  normal text is never rewritten; tests and independent review pass; the
  reviewed adapter is deployed to staging and the confirmed historic record is
  corrected with a scoped, recorded operation.
- **Depends on:** T5.3, T9.2.

### T15.10 [BUILD] WeChat inbound file descriptor normalization
- **Tests first:** parser and poll-path tests reproduce an inbound `FILE` whose
  CDN media has an AES key and either `full_url` or `encrypt_query_param`, but
  omits outbound-only `encrypt_type`. They prove the attachment reaches the
  decrypt-and-store boundary, persists, and is projected to REST/MCP with its
  attachment ID. Coverage also proves a missing/malformed AES key or empty
  URL/query remains rejected while the cursor advances, and that a supported
  media item following a non-content protocol item is found.
- **Implementation:** model the permissive inbound iLink item shape separately
  from the strict outbound send envelope. Normalize accepted image, voice, file,
  and video descriptors into the canonical internal CDN form before persistence;
  retain the outbound requirement that `encrypt_type: 1` is sent. Do not log CDN
  URLs, AES keys, file names, or message body while diagnosing rejected media.
- **Done when:** a received WeChat PDF that omits outbound-only descriptor fields
  is safely downloaded, decrypted, stored in R2, and visible to an authorized
  MCP client as a downloadable attachment; malformed media remains fail-closed,
  tests and independent review pass, and the reviewed adapter is deployed to
  staging for a live PDF smoke.
- **Depends on:** T15.6, T15.9.

### T15.11 [BUILD] Transcript-free MCP media upload and filenames
- **Tests first:** API, policy, migration, and MCP-parity tests prove a
  `media:write` grant explicitly covering a client can begin exactly one
  short-lived raw upload, while ungranted, expired, consumed, oversized,
  wrong-MIME, and wrong-token requests cannot create an attachment. The raw PUT
  must accept exactly 10 MiB of file bytes and reject one byte more. Tests prove
  its attachment ID can be sent after upload, but its capability cannot read or
  send anything. Filename tests cover explicit names, multipart fallback,
  normalization/rejection of controls and path separators, schema round-trip,
  safe download disposition, and WeChat FILE display-name versus stable CDN-key
  separation. MCP input/output must contain metadata and a temporary upload
  capability only—never file bytes or base64.
- **Implementation:** replace the default MCP base64 uploader with
  `begin_media_upload`, a typed REST proxy over an OAuth-protected session
  creator. Persist only a digest of its random, short-lived one-use upload token
  and metadata. The raw gateway PUT validates the returned bearer capability
  from its `Authorization` header (not the caller's OAuth grant) and declared
  constraints, runs the existing bounded adapter/R2/D1 intake path, and removes
  its session on success. That route bypasses the OAuth provider so the
  bearer-format capability is never mistaken for an OAuth access token. Keep
  the 10 MiB WeChat bound; do not accept a local path or remote URL. Persist
  optional filename separately from opaque R2/CDN identifiers and pass it only
  to WeChat FILE rendering.
- **Correction (2026-09-16):** investigation of the vendored reference client
  after staging returned no `upload_full_url` showed it accepts iLink's
  `upload_param` fallback and derives a 32-hex provider file key. Preserve the
  gateway attachment UUID as the R2/retry identity, derive its dashless 32-hex
  form only for WeChat CDN, and make the CDN base a non-secret per-environment
  variable. Never log the opaque upload parameter or constructed pre-signed URL.
- **Staging evidence (2026-09-16):** the transcript-free capability completed
  a 59-byte raw PUT (`201`) through the authenticated user-level MCP, and a
  same-conversation text control was sent by WeChat. The initial file attempt
  then failed before CDN upload because its recipient-bound `getuploadurl`
  response omitted `upload_full_url`, `ret`, and `errcode`. After adopting the
  vendored client's `upload_param` fallback and compact 32-hex CDN key,
  staging Worker version `536c5fa5-4e40-4d08-a98b-9638151b937a` accepted a
  retry of that uploaded attachment through MCP and recorded it `sent`. Worker
  tail showed a clean MCP request and session alarm path. The staging recipient
  then confirmed that WeChat displayed both the file and its intended filename.
  This resolves the gateway-side pre-sign blocker and completes the named-file
  smoke; the 10 MiB boundary remains covered by the automated raw-upload tests.
  The adapter emits only safe numeric status codes when present; it never logs
  response bodies, opaque upload parameters, constructed upload URLs, or
  credentials.
- **Done when:** a host-local `curl --data-binary @file` can stage a named file
  from a returned MCP upload capability without exposing file bytes to the MCP
  transcript; an authorized send displays the intended WeChat filename; expiry,
  replay, wrong-grant, and malformed-upload paths fail closed; legacy public
  R2-key leakage is removed; tests, independent review, and a reviewed staging
  smoke pass.
- **Depends on:** T15.6, T15.10.
- **Status:** Complete (2026-09-16): a Claude MCP client exposed an
  `Authorization`-header routing regression after the original staging smoke.
  The raw route now bypasses OAuth and consumes only its returned one-use
  capability. Staging Worker version `c15ab0c1-c207-4a42-bbce-0aa553069130`
  accepted a fresh capability with the exact Claude-style
  `Authorization: Bearer <upload_capability>` raw PUT (`201`). Automated
  contract/API tests, independent review, the original named-file smoke, and
  this regression smoke passed.

### T15.12 [BUILD] Outbound rejection diagnostics and owner-visible failure
- **Evidence (2026-09-27):** ten inspected staging outbound-DLQ records for
  recent text/file sends ended with iLink `ret=-2`; the adapter retained only
  that number and discarded the response's `errmsg`. Messages transitioned
  `queued -> failed`, while `clients` remained healthy because its health is
  inbound-poll-only. A repeated pattern after several sends from one inbound
  suggests a provider-side limit/context rule but does **not** establish a
  fixed count, file weight, or exact `ret=-2` meaning. Do not encode an
  unverified quota or automatically replay old content after the next inbound.
- **Tests first:** adapter tests preserve a bounded/redacted `errmsg` in the
  operator diagnostic without leaking token-shaped fields. Queue/DO tests
  prove a terminal failure stores its code and only a safe provider summary
  on the message, keeps DLQ-before-status ordering, and never overwrites a
  successful row. REST/MCP contract and migration tests prove the new nullable
  fields survive migration and are returned only through authorized message
  history. A persistence failure after a platform call must not be mislabeled
  as a platform rejection.
- **Implementation:** add nullable `messages.failure_code` and
  `failure_detail`, carry the queue consumer's final `WireError` into the DO's
  guarded terminal transition, expose those fields through the existing
  owner-scoped Message shape, and document that `queued` is pending rather
  than confirmed delivery. Keep the full redacted provider explanation in
  the operator DLQ; OAuth-visible detail contains only the provider ret and
  a cautious recognized hint, never raw `errmsg`. Future provider throttling
  or wait-for-inbound policy depends on observing that explanation, not on
  inferring an exact rule from this one-client sample.
- **Depends on:** T4.4, T5.4, T9.1.
- **Status:** Local implementation complete (2026-09-27). On 2026-09-29,
  self-review and staging release checks passed (969 tests, typecheck, lint,
  contract drift, Worker dry run). The sole pending staging migration,
  `0014_outbound_delivery_failure.sql`, applied successfully, and API Worker
  version `db70e294-b495-425a-80be-b47117e6ec15` deployed to staging.
  Remote D1 has both new columns and the affected client remained connected
  with zero polling failures after deployment. On 2026-09-30, four new staging
  outbound DLQ records captured `ret=-2; errmsg=prepare failed`; this is the
  provider's wording, not yet a proven quota or context-token rule.
  **Release correction:** the 2026-09-29 API-only deploy added fields to the
  strict MCP message output shape while the deployed MCP Worker still
  advertised the old shape. Claude's MCP client rejected both `send_message`
  and `list_messages` results *after* the API call, masking both accepted and
  failed sends. Staging MCP Worker version
  `b52651f8-316b-4ce9-84c4-2213297a1838` deployed on 2026-09-30; a
  read-only `list_messages` call through the user-level staging MCP returned
  the new nullable fields successfully. Existing MCP clients may need to
  reconnect to refresh a cached tool schema. Independent review remains
  pending; pre-deployment DLQ records cannot recover discarded `errmsg`.

### T15.13 [BUILD] Two-tier WeChat polling with one-minute idle cadence
- **Correction (2026-10-06):** T3.3's three-tier ladder and T15.7's warm/idle
  cooldown describe the previously shipped 35s hot → 60s warm → 5-minute idle
  behavior. The warm tier existed only to soften that large latency jump. With
  idle shortened to 60s, it is behaviorally redundant; the current design is
  35s hot while interest is live, then 60s idle. Historical S0.3/T3.3 results
  are not a cost validation of this new cadence.
- **Tests first:** scheduler boundaries prove expiry goes directly to idle;
  healthy idle clients re-arm at 60s; transient interest and durable webhook
  interest still wake or hold hot; failed polls still back off to the separate
  5-minute ceiling. REST/MCP/UI contract tests accept only `hot` and `idle`.
- **Implementation:** remove the warm tier from the scheduler and public health
  shape, set healthy idle cadence to 60s, retain hot cadence at 35s and the
  five-minute active-interaction lease. Preserve 300s as a distinct failure
  backoff ceiling. Align the OpenAPI-generated type, MCP output schema,
  dashboard mapping, and current design documentation. Do not rewrite old
  measurement records as though the revised cadence was tested then. To avoid
  a transient MCP output-schema mismatch, deploy API before MCP, then UI.
- **Done when:** tests, type checks, and current contract checks pass locally;
  staging measures actual idle inbound latency and Worker duration/cost before
  any production promotion. No WeChat reply-context or send allowance is
  claimed to change.
- **Depends on:** T3.3, T15.7.
- **Status (2026-10-06):** Reviewed implementation is deployed to staging;
  the 971-test suite, type checks, lint, and contract/documentation drift checks
  pass. Live idle-latency and duration/cost measurement, then any production
  promotion decision, remain open. See
  `docs/reviews/2026-10-06-t15-13-14-polling-release-review.md`.

### T15.14 [BUILD] Ten-minute active-interaction polling lease
- **Correction (2026-10-06):** T15.7's five-minute lease and T15.13's retained
  five-minute lease were the previously shipped and locally implemented
  values, respectively. The user requested ten minutes before the revised
  two-tier cadence was deployed. The hot polling interval itself remains 35s;
  only the duration since the last accepted interaction changes.
- **Tests first:** pin the activity lease at 600,000ms. API and DO tests prove
  successful outbound delivery and accepted inbound queueing register or renew
  that lease; rejected/duplicate sends and inbound queue failures still do not
  extend it. The pure scheduler remains hot just before expiry and idle at
  expiry. A DO alarm rechecks interest between bounded hot cycles and does not
  start another cycle after expiry, while allowing an already in-flight cycle
  to finish. An attached webhook remains hot independently of the lease.
- **Implementation:** change the shared activity-TTL constant, used by inline
  sends, delivered retries, and accepted inbound events. Update active design
  documentation and comments. Do not change the separate pairing TTL, health
  persistence interval, presence refresh interval, or failure backoff.
- **Done when:** local tests and type checks pass; staging checks actual
  hot-to-idle timing and Worker duration/cost together with T15.13 before any
  production promotion. Do not claim this renews iLink reply context.
- **Depends on:** T15.7, T15.13.
- **Status (2026-10-06):** Reviewed implementation, including the hot-batch
  expiry regression fix, is deployed to staging. The 971-test suite, type
  checks, lint, and contract/documentation drift checks pass. Staging
  hot-to-idle timing and duration/cost observation, then any production
  promotion decision, remain open. See
  `docs/reviews/2026-10-06-t15-13-14-polling-release-review.md`.

### T15.15 [BUILD] Seven-day rolling MCP OAuth refresh window
- **Correction (2026-10-17):** T7.3 shipped the pinned provider's fixed
  30-day refresh-grant TTL and 90-day dynamic-client-registration TTL. The
  user requested a seven-day rolling refresh deadline instead. The provider
  gained a native idle-TTL option only in 1.x; upgrading it here would also
  change resource/audience matching for existing REST and MCP grants. Backport
  only the idle-TTL behavior to the reviewed 0.10.3 package.
- **Tests first:** real Worker/KV tests assert a new grant's seven-day
  deadline, a valid refresh rotating the token and moving both grant expiry
  and KV expiry seven days forward, and invalid/expired refreshes failing
  without extending the deadline. Preserve the one-hour access-token TTL and
  existing authorization/revocation tests and the separate 90-day dynamic
  client registration lifetime.
- **Implementation:** configure `refreshTokenTTL` and patched
  `refreshTokenIdleTTL` to seven days. Document that existing grants convert
  on their next valid refresh and DCR records still have their independent
  90-day KV TTL. Keep the patch limited to the provider's options and refresh
  path, and apply it only through the reviewed pinned-package patch.
- **Done when:** the approved package patch is applied, tests and type checks
  pass, and an existing-grant fixture refreshes without changing its resource
  audience. Staging and production promotion remain separate release steps.
- **Depends on:** T7.3, T15.4.
- **Status (2026-10-17):** implementation complete and locally verified.
  The user authorized applying the pinned package patch. All 973 tests,
  workspace type checks, generated public-API documentation checks, and an
  API staging deployment dry run pass. Worker/KV fixtures verify repeated
  renewal, invalid/expired rejection, revocation, and migration of an existing
  30-day grant while retaining its resource and permissions. Deployed to the
  staging API Worker on 2026-10-17 as
  `bf8d9b86-0b2c-4269-8bcb-09bf3fdac208`. An isolated live probe refreshed
  under both the old and new versions, proving the deadline switches from
  the existing fixed 30 days to seven days while retaining resource/scope.
  Probe records were removed. Production has not been deployed. See
  `docs/reviews/2026-10-17-t15-15-rolling-oauth-review.md`.

---

### T15.16 [BUILD] Isolate oversized inbound media without blocking polling

- **Incident:** 2026-12-01 staging health showed a connected client with 187
  consecutive failures and `inbound WeChat media exceeds the 10 MiB hard
  limit`; the last successful poll was the previous day.
- **Tests first:** bounded header/body CDN reads and cancellation; typed
  oversize rejection before decrypt/R2; original ID/context retained in a
  visible text placeholder; later text in the same batch delivered; cursor
  commits only after durable incident recording and successful queue handoff;
  transient storage/network/queue failures retain retry semantics; duplicate
  incidents are idempotent; no CDN/AES data enters incident records or logs.
- **Done when:** tests, contracts/type checks and sequential independent review
  converge; append-only migration precedes staging API deployment; persisted
  health demonstrates recovery without re-pairing or manual cursor edits.
- **Depends on:** T5.3, T5.5, T3.3, T3.4. Commit separately from alerting.
- **Status (2026-12-01):** complete. Commit `8b72b6e` was independently
  reviewed to convergence and deployed to staging as
  `e1c65b71-5c16-4389-93e6-36fff7878602` after migration 0015. The real
  oversized-file incident was recorded, later inbound messages resumed,
  and the client's failure streak returned to zero without re-pairing or
  manual cursor edits. See the joint review/evidence record below.

### T15.17 [BUILD] Cloudflare-hosted polling and inbound-rejection alerts

- **Tests first:** repeat-failure email includes safe reason/streak/timestamp;
  stale/never-successful connected clients alert after 15 minutes even with
  zero failures; recent polls, connection grace, disabled owners, and terminal
  states do not; oversized rejection emits a deduplicated 24-hour incident
  alert; independent collection, send retry/claims, recovery and re-alert pass.
- **Done when:** Cloudflare Cron sends to the existing configured recipient;
  safe Workers Logs events and documented runbooks/thresholds exist; local
  synthetic tests and safe staging alert evidence pass. No desktop cron.
- **Depends on:** T15.16, T11.3. Separate commit and review before deployment.
- **Implementation detail:** append a stable `clients.polling_started_at`
  connection anchor; never use health-write timestamps to grant recurring
  grace to a broken poller. Keep the existing Cloudflare five-minute schedule,
  configured sender/recipient, and DLQ-email opt-out unchanged. Enable safe
  Worker observability logs; stale threshold is per-environment configuration.
- **Status (2026-12-01):** complete. Commit `f2786d0` was independently
  reviewed to convergence and deployed to staging as
  `488cbffe-334f-4437-9661-c871cf15294e` after migration 0016. All 1,115
  tests, workspace type checks, static checks, contract drift and unchanged
  coverage thresholds pass. The real Cloudflare Cron accepted an
  `inbound_media_rejected` email at 04:00:31 UTC; both clients had zero
  consecutive failures at 04:00:41 UTC. Stale/failure alert scenarios were
  tested locally without intentionally breaking live clients. Evidence:
  `docs/reviews/2026-12-01-t15-16-17-inbound-recovery-and-alerts.md`.

### T15.18 [BUILD] Persistent streaming media, 50 MiB in both directions

- **Scope:** raise incoming WeChat and outgoing REST/MCP attachment limits
  together, replacing full-file buffers with bounded streaming/private R2.
- **Work:** bounded sequential multipart writer and isolate transfer admission;
  replace pre-router media body materialization with a lazy byte limit;
  stream CDN decryption; stream raw and multipart intake; metadata-only stored
  upload RPC; two-pass R2 hash/encrypt/CDN send; small inline vs large download
  capability response, audited/scoped/expiring/one-use; update REST/MCP schemas,
  UI/server limits, alerts, docs and R2 temporary-object lifecycle safely.
- **Tests first:** exact 50 MiB and one-byte-over boundaries; arbitrary chunk
  splits and backpressure; bounded part sizes/concurrency; atomic multipart
  complete/abort; bad padding, truncation, network/storage errors and cleanup;
  multipart field orders and boundary-like file data; no large RPC/JSON buffer;
  authoritative recipient/digest/retry references; download authorization,
  audit fail-closed, expiry/replay/revocation and client scope; old small-file
  behavior; oversize rejection must not block later messages.
- **Done when:** contracts/type/static/full/coverage checks pass; sequential
  independent review converges; API and MCP stage together after additive
  migration, lifecycle prefix is verified, no pairing/cursor reset occurs,
  and safe storage/transfer smoke evidence is recorded with honest limitations
  about actual WeChat delivery and production peak-memory measurement.
- **Depends on:** T15.11, T15.16, T15.17. No new dependencies or model API fees.
- **Status (2026-12-01):** complete. Implementation `b0918d4` and review fixes
  `18e3e97` converged after two sequential independent rounds. All 1,170 tests,
  types, static/contract checks and unchanged coverage gates passed. Migration
  0017 and safe one-day temporary/incomplete R2 lifecycle rules are applied.
  Matching staging MCP/API releases are deployed; a generated 50 MiB live
  Cloudflare/R2/crypto smoke passed without sending a WeChat message or
  changing pairing/cursors. See
  `docs/reviews/2026-12-01-t15-18-streaming-media.md` for exact versions and
  limits of the evidence (upstream delivery/production peak memory unmeasured).

## 5. Sequencing summary

```
Week 1   S0.1 ▸ outreach starts ─────────── timebox: 10 business days ──────┐
         S0.3 ▸ eviction/cost harness   S0.4 ▸ crypto   S0.5 ▸ oauth fit    │
                        │                      │              │            │
Week 2   S0.6 decisions │                      │              │            │
         ══ PHASE 1 CONTRACTS ══ C1.1 C1.2 C1.3* C1.4 C1.5 C1.5b† C1.6      │
            (hard barrier; *transport annex + †SSE union may be PROVISIONAL,│
             plan §4; C1.3 certified by its own contract-local stub)        │
                        │                                                   │
Week 3-4 Phase 2 ── Phase 3 minus T3.3 (T3.1, T3.2, T3.4) ── Phase 4 slice  │
         ║ Phase 7 (auth) parallel from wk 3 under S0.5 Branch A only       │
         (T3.3 deliberately NOT here — see the G1 branch below)             │
                                                                            │
   ┌─────────────────── G1 DECISION POINT — end of Week 4 ◀─────────────────┘
   │   open ──▶ S0.2 fixture recording (≥5 working days lead) ──▶ T5.1
   │            C1.3 annex + C1.5b go FINAL
   │            T3.3 (alarm/cadence ladder) starts — Week 5
   └── shut ──▶ Telegram-first branch (plan §2 table): discard C1.5b, T3.1's
                pairing machine, T3.3 (never built), Phase 5, T10.2; pull
                Phase 13 forward

Week 5    T3.3 ── S0.2 (fixtures, ≥5 working days)
Week 5-8  Phase 5 (T5.1…T5.8) ── Phase 6         ║ Phase 7 continues
Week 9-10 Phase 8 ── Phase 9 (MCP) ── Phase 10 (UI)
Week 11+  Phase 11 ── Phase 12
```

Phase 5 is baselined at Weeks 5–8 (widened from 5–7 in v2.1): S0.2's ≥5-working-
day lead consumes roughly a third of a three-week window before T5.1 can start,
and Phase 5 carries eight tasks.

Barriers, in order of how expensive they are to violate:
1. **Phase 1 FINAL** before any Phase 2+ implementation — with the two
   PROVISIONAL exceptions and their build-against semantics in plan §4.
2. **G1** before any Phase 5 task, and before S0.2 touches the live service.
3. **S0.2 complete ≥5 working days before T5.1** — no fixtures, no TDD for the
   adapter.
4. **S0.3's harness written and failing** before T3.3's implementation, and
   **T3.3 itself after the G1 decision point** — the least transferable work in
   the plan waits until we know whether it transfers (plan §2).
5. **A `CLAUDE.md` §5 drift check at the end of every phase**, plus the mandatory
   one before G1 opens (§14's accuracy is what Phase 5 rests on) and before any
   staging/prod promotion.

Parallel tracks that do not contend: **auth (Phase 7)** vs **adapter (Phase 5)**
— they meet at T8.1, and only under S0.5 Branch A. **UI (Phase 10)** can start
against `MockAdapter` and C1.2 as soon as **T3.1, T3.2, and T7.1** land — not
"all of Phase 3", since T3.3 is now deferred past G1 and nothing in the UI
depends on it — provided T10.2 waits for C1.5b FINAL.

## What is deliberately deferred

Message search; multi-client fan-out sends; streaming bot replies
(`message_state: GENERATING` is parsed in T5.3 but not surfaced); SILK
transcoding (**OQ-A**); gateway-sent email (**OQ-B**); `allowFrom` management
(**OQ6**); **message retention and archival** — C1.1 records the D1 size
threshold as a comment but no archival job exists, and §6 makes WeChat history
both unbounded and irreplaceable, so this needs a plan before the threshold is
reached (added to this list in v2 so its absence is on record, not discovered);
and every phase-2 platform. Each is listed so its absence is a decision on
record rather than an oversight.
