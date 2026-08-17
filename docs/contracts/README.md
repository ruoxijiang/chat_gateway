# Phase 1 contract status

Tracks FINAL/PROVISIONAL status per `docs/implementation-plan.md` §4 (the
Phase 1 barrier). No implementation task may start until every contract it
names is FINAL — with exactly two documented exceptions, both currently
proposed for early promotion (see below), governed by plan §4's semantic
rule, not an enumerated task list.

| Contract | File(s) | Status | Verified | Reviewer |
|---|---|---|---|---|
| C1.1 — D1 schema | `contracts/schema.sql` | **Proposed FINAL** | Applies cleanly to an empty SQLite DB (`sqlite3 < schema.sql`, 2026-08-17); mechanical cross-read against every Phase 1–13 task's Tests-first section performed by hand, caught and fixed one real gap (`audit_log` missing `grant_id`/`conversation_id`/`message_count`, needed by T7.6) | *pending sign-off* |
| C1.2 — OpenAPI route registry | `contracts/openapi.yaml`, `openapi.type-check.ts`, `openapi-types.ts` (generated) | **Proposed FINAL** (three separated registries — public API, auth surfaces, streaming surfaces — each operation tagged and carrying `x-registry` so T4.1's "no route outside C1.2" guard can partition mechanically rather than by path prefix) | `npx redocly lint openapi.yaml` valid as OpenAPI 3.1, 0 errors / 0 warnings (one scoped, documented exception in `contracts/.redocly.lint-ignore.yaml`: `operation-2xx-response` on `GET /authorize`, which has no success *response* — success is RFC 6749's 302); generated typed client compiles (`openapi-typescript` → `openapi-types.ts`, consumed by `openapi.type-check.ts` under `tsc --noEmit`, which also pins the SSE payload type to C1.5b's `PairingEvent` union in *both* directions and asserts credential columns have no wire representation); the §2 non-goal review ran as a parse of all 23 operations, not by eye — no `POST /v1/conversations`, no `DELETE /v1/messages/*`, no write verb on any `/contacts` path (the sole `DELETE` is `/v1/clients/{id}`, disconnecting a gateway client, which §2 does not cover). Two negative tests confirm the checks bite (relaxing the required `Idempotency-Key`, and renaming an SSE payload field, each turn the typecheck red) — 2026-08-17 | *pending sign-off* |
| C1.3 — `PlatformAdapter` | `contracts/adapter.ts`, `adapter-wechat-transport.ts`, `adapter.type-check.ts`, `reference-pairing-stub.ts` | **Proposed FINAL** (network-seam annex included — its PROVISIONAL condition, S0.2 landing real traffic, is already satisfied) | `npm run typecheck` clean; `npm test` — 4/4 pass, including the structural non-goal enforcement check and the pairing-expressibility driver test (a real blocking-wait + mid-flight-redirect proof, not just a compile check) — 2026-08-17 | *pending sign-off* |
| C1.4 — Auth/scope/session/error contracts | `contracts/auth.ts` (planned) | Not started | — | — |
| C1.5 — RPC/queue/webhook wire contracts | `contracts/wire.ts`, `wire.queue-sufficiency.test.ts`, `wire.rpc-forwarding.test.ts`, `wire.webhook-signature.test.ts` | **Proposed FINAL** | `npm run typecheck` clean; `npm test` — 24/24 pass (Node v24.14.1) — 2026-08-17. Specifically: (i) **T3.4's persistence test written against the envelopes before either side exists** — 1,000 synthetic inbound envelopes across 20 conversations plus 60 deliberate redeliveries and 2 poison shapes, applied to a real in-memory SQLite loaded from `contracts/schema.sql`, asserting exactly 1000 distinct rows land, both poison shapes reach the DLQ without blocking, and every conversation's `context_token` ends on its newest inbound message **under shuffled delivery**; (ii) three mutation checks run to prove those assertions are load-bearing — dropping the recency guard, switching to batch-level DLQ, and swapping constraint-dedup for a pre-`SELECT` each fail the suite (the third initially passed, which is why a structural "no standalone SELECT against `messages`" assertion was added); (iii) the pairing RPC→adapter hop driven end-to-end against C1.3's reference `PairingSession`, including the real blocking verify-code wait; (iv) HMAC scheme exercised through an independently-written reference verifier (tamper, replay-outside-tolerance, and re-serialised-body cases); (v) the internal→API error mapping (`WIRE_TO_API_ERROR_CODE`) is a `Record` over C1.2's *generated* `ErrorCode` type, so it is total and valid by compilation — negative-checked both ways (a bogus code and a missing key each turn `tsc` red). No C1.1 schema change was needed. Pairing stream framing is stated to be byte-identical to what C1.2's SSE route emits. | *pending sign-off* |
| C1.5b — Pairing SSE event union | `contracts/pairing-events.ts` | **Proposed FINAL** (both PROVISIONAL conditions — G1 open, S0.2 confirming observed states — are satisfied; see per-event provenance notes in the file for which states were live-observed vs. transcribed) | Consumed and exercised by C1.3's conformance tests, above | *pending sign-off* |
| C1.6 — MCP tool schemas | `contracts/mcp-tools.ts` (planned) | Not started | — | — |

## What "proposed FINAL" means here

These contracts are code-complete, self-consistent, and pass every
automated check available at this stage (DDL application, typecheck, a real
runtime conformance test, OpenAPI lint, and typed-client codegen). They are
not yet marked plain **FINAL**
because `CLAUDE.md` requires a human reviewer for that status, and no human
review pass has happened yet — distinct from the automated verification
above, which only proves internal consistency, not that the contract is
the *right* design. Update this table (and drop "proposed") once that
review happens.

## Contracts remaining

C1.4 and C1.6 have not started. Build order per
`docs/implementation-plan.md` §1's dependency graph: C1.2 and C1.5 are done
(above), which unblocks C1.4 — whose route→scope table must now cover all 23
operations in C1.2's three registries, with the auth registry's rows marked
"unauthenticated by design"; C1.6 is last, needing C1.2+C1.4.

One C1.5 hand-off for C1.4, in the same spirit as the C1.2 ones below: C1.5
already pins every internal RPC/queue error onto C1.2's `ErrorCode` enum in
`WIRE_TO_API_ERROR_CODE` (compile-enforced). C1.4 should treat that map as
the authoritative internal→public translation and extend it rather than
introduce a second, parallel mapping — and note that C1.5 deliberately
routes all platform-side faults to `internal_error`, so if C1.4 decides the
public taxonomy needs a platform-fault member, that is an `openapi.yaml`
amendment plus a one-line change here, not a silent divergence.

Two C1.2 hand-offs worth naming explicitly, so they are not rediscovered
later: C1.2 defines the machine-readable error-code enum
(`components.schemas.ErrorCode`) that C1.4 is supposed to own, because
C1.4's routes could not be described without one — C1.4 must adopt that
enum verbatim or amend `openapi.yaml` in the same change; and C1.6's
"every tool maps 1:1 to a C1.2 public-registry endpoint" check should read
the `x-registry: public` operations, not guess from path prefixes.
