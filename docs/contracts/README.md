# Phase 1 contract status

Tracks FINAL/PROVISIONAL status per `docs/implementation-plan.md` §4 (the
Phase 1 barrier). No implementation task may start until every contract it
names is FINAL — with exactly two documented exceptions, both currently
proposed for early promotion (see below), governed by plan §4's semantic
rule, not an enumerated task list.

| Contract | File(s) | Status | Verified | Reviewer |
|---|---|---|---|---|
| C1.1 — D1 schema | `contracts/schema.sql` | **Proposed FINAL** | Applies cleanly to an empty SQLite DB (`sqlite3 < schema.sql`, 2026-08-17); mechanical cross-read against every Phase 1–13 task's Tests-first section performed by hand, caught and fixed one real gap (`audit_log` missing `grant_id`/`conversation_id`/`message_count`, needed by T7.6). Round-1 review (2026-08-17) caught a redundant unique index on `messages` (an inline table-level `UNIQUE(client_id, idempotency_key)` duplicating the named partial index `idx_messages_client_idempotency` that `wire.ts`'s `DEDUP_CONSTRAINTS` already references) — removed the inline form, kept the named index, matching how inbound dedup (`idx_messages_client_external`) was already declared. Also flagged: `webhook_subscriptions.secret` is plaintext, unlike `clients.credential_blob`'s encrypted `key_id` scheme — not a spec contradiction (§12 doesn't cover it), but an inconsistent posture worth an explicit decision before T2.6/T6.1; noted in-schema, not yet resolved. | *pending sign-off* |
| C1.2 — OpenAPI route registry | `contracts/openapi.yaml`, `openapi.type-check.ts`, `openapi-types.ts` (generated) | **Proposed FINAL** (three separated registries — public API, auth surfaces, streaming surfaces — each operation tagged and carrying `x-registry` so T4.1's "no route outside C1.2" guard can partition mechanically rather than by path prefix) | `npx redocly lint openapi.yaml` valid as OpenAPI 3.1, 0 errors / 0 warnings (one scoped, documented exception in `contracts/.redocly.lint-ignore.yaml`: `operation-2xx-response` on `GET /authorize`, which has no success *response* — success is RFC 6749's 302); generated typed client compiles (`openapi-typescript` → `openapi-types.ts`, consumed by `openapi.type-check.ts` under `tsc --noEmit`, which also pins the SSE payload type to C1.5b's `PairingEvent` union in *both* directions and asserts credential columns have no wire representation); the §2 non-goal review ran as a parse of all 23 operations, not by eye — no `POST /v1/conversations`, no `DELETE /v1/messages/*`, no write verb on any `/contacts` path (the sole `DELETE` is `/v1/clients/{id}`, disconnecting a gateway client, which §2 does not cover). Two negative tests confirm the checks bite (relaxing the required `Idempotency-Key`, and renaming an SSE payload field, each turn the typecheck red) — 2026-08-17. **Round-1 review fix (2026-08-17):** three routes (`createClient`, `deleteClient`, `submitVerifyCode`) were gated by `clients:read`, which design-spec §7 defines as read-only ("list/status only") — a silent scope-widening bug. Added a seventh scope, `clients:manage`, amended into design-spec.md §5/§7 in the same change (CLAUDE.md §4), and re-gated the three mutating routes. Also fixed a self-contradiction: `messages:read`'s scope description claimed to cover "message content and contacts" but `listContacts` was (correctly) gated by `clients:read`, not `messages:read` — the description was wrong, not the enforcement; contacts is client-scoped roster data, not message content, so `clients:read`'s description was extended to say so instead. | *pending sign-off* |
| C1.3 — `PlatformAdapter` | `contracts/adapter.ts`, `adapter-wechat-transport.ts`, `adapter.type-check.ts`, `reference-pairing-stub.ts` | **Proposed FINAL** (network-seam annex included — its PROVISIONAL condition, S0.2 landing real traffic, is already satisfied) | `npm run typecheck` clean; `npm test` — 5/5 pass, including the structural non-goal enforcement check and the pairing-expressibility driver test (a real blocking-wait + mid-flight-redirect proof, not just a compile check) — 2026-08-17. **Round-1 review fix:** the "drives every C1.5b event" claim was false — `PairingEventFailed` was never exercised (`confirmed`/`failed` are mutually exclusive terminal events, so the original single scripted sequence structurally couldn't reach both). Added a second scripted session, `beginReferencePairingFailure()`, driving `qr_issued → waiting → verify_code_required → [blocking wait] → failed(verify_code_blocked)`; between the two sessions all eight C1.5b events are now driven. Also fixed `design-spec.md` §6, which C1.3's own file header flagged as a pending DEVIATION amendment that had never actually landed — §6's interface sketch (`connect()` as the pairing entry point, no `setTyping`) was stale against this contract; replaced with a pointer to `contracts/adapter.ts` plus a correction note. `getBotQrcode`'s `botType` parameter narrowed from `string` to the literal `3` (design-spec §14's only documented value). | *pending sign-off* |
| C1.4 — Auth/scope/session/error contracts | `contracts/auth.ts`, `session-provider-stub.ts`, `auth.type-check.ts`, `auth.session-provider.test.ts`, `auth.route-table.test.ts`, `auth.audit-log.test.ts` | **Proposed FINAL** | `npm run typecheck` clean; `npm test` — 53/53 pass across all seven `contracts/` test files (up from 25/25 pre-C1.4: `auth.session-provider.test.ts` 15, `auth.audit-log.test.ts` 4, `auth.route-table.test.ts` 9, Node v24.14.1) — 2026-08-18. Specifically: (i) `Scope` is a type *alias* onto C1.2's generated `components["schemas"]["Scope"]` (same technique as `wire.ts`'s `ApiErrorCode`), with `ALL_SCOPES` carrying its own two-directional compile-time exhaustiveness check (a member added to or dropped from `ALL_SCOPES` without a matching `Scope` change turns `tsc` red) — not to be confused with item (vi) below's separate `ROUTE_SCOPE_TABLE` exhaustiveness guard, which is the one actually mutation-verified by dropping a table row; (ii) `GrantProps`/`GrantScopes` type decision 0003's Branch A finding concretely — `clientIds`+`userId`+`grantId` ride independently of the library's own `scope: string[]`; (iii) `SessionProvider` (the OQ2 seam) is proven implementable twice with no interface change via `session-provider-stub.ts`'s `EmailPasswordSessionStub`/`OidcSessionStub`, driven through one shared runtime test body (`auth.session-provider.test.ts`) plus a compile-time cross-assignability negative check (`auth.type-check.ts`); (iv) C1.2's `ErrorCode` is adopted verbatim as `ApiErrorCode` (not redeclared), with `ERROR_CODE_OWNERSHIP` stating which layer raises each of the 16 codes and explicitly deferring to `wire.ts`'s `WIRE_TO_API_ERROR_CODE` for the codes C1.5 already routes; (v) `AuditLogRow` is field-for-field with `schema.sql`'s `audit_log` table (snake_case, unlike `adapter.ts`'s camelCase — written directly as a D1 row, never translated across a wire boundary), proven insertable against a real `schema.sql`-backed `node:sqlite` database including a CHECK-constraint-rejection test, same technique `wire.queue-sufficiency.test.ts` uses; (vi) `ROUTE_SCOPE_TABLE` covers all 23 C1.2 operations (15 public + 7 auth + 1 streaming), with a compile-time exhaustiveness guard against the *generated* `operations` type (mutation-verified) plus a runtime test that independently re-derives registry/method/path/scope from `openapi.yaml`'s own source text — not from `auth.ts`'s own claims about itself — and cross-checks the two (mutation-verified: changing `createClient`'s scope in the table makes this test fail). No C1.2/C1.5/C1.1 file was modified. **Round-1 review fix (2026-08-18):** two `Extract<RouteScopeEntry, {registry:...}>`-based compile-time guards in `auth.type-check.ts` (`_AuthRegistryNeverOAuth2`, `_StreamingAcceptsSession`) were vacuous — `RouteScopeEntry` is a single interface, not a union, so `Extract` over it resolves to `never` and the guards were trivially true regardless of table content (caught by mutation-testing an auth-registry row to `oauth2`: `tsc` stayed clean while `auth.route-table.test.ts`'s independent runtime check correctly failed). Fixed by deriving from `(typeof ROUTE_SCOPE_TABLE)[number]` — a genuine union — instead; re-mutation-tested, now correctly turns `tsc` red. Also fixed: `ERROR_CODE_OWNERSHIP` mis-attributed `invalid_request`/`not_found` as single-layer when `wire.ts`'s `WIRE_TO_API_ERROR_CODE` proves both dual-origin (`client_wrong_state`/`malformed` → `invalid_request`, `client_not_found` → `not_found`) — both notes now disclose the wire-side path, matching `capability_unsupported`'s existing treatment; `GrantProps.userId`/`.grantId`'s doc comments no longer overstate decision 0003's evidentiary reach (0003's spike verified `clientIds` specifically, not these two, which are a reasonable but unverified extension of the same `props` channel). **Round-2 review (2026-08-18) converged — no new blocking findings.** Independently re-verified round 1's fixes rather than trusting the report: re-ran the `_AuthRegistryNeverOAuth2` mutation test itself (confirmed `tsc` now fails on the same mutation), exhaustively cross-checked all 11 `WIRE_TO_API_ERROR_CODE` entries against `ERROR_CODE_OWNERSHIP` (no further dual-origin codes beyond the two already fixed), searched all of `contracts/` for other `Extract<InterfaceType,...>` landmines (none found — `wire.ts`/`openapi.type-check.ts`'s existing uses are over genuine unions), and spot-checked `ROUTE_SCOPE_TABLE`'s full 23 rows against `openapi.yaml` by hand. **Reopened (2026-08-18), one round, via a directed cross-file search during C1.6's round-2 review**: item (i) above's claim that `ALL_SCOPES` carries a working two-directional exhaustiveness check was false — a *different* bug class than the `Extract` one already fixed: `ALL_SCOPES: readonly Scope[] = [...] as const` used an explicit type annotation, which wins over the literal type the trailing `as const` would otherwise preserve, widening `(typeof ALL_SCOPES)[number]` to plain `Scope` and making Direction 2's guard (`Scope extends Scope`) trivially true. Mutation-verified (twice, independently): removing `"admin:content"` left `tsc` clean; the omission was only incidentally caught by `auth.route-table.test.ts`'s cross-check against `ROUTE_SCOPE_TABLE`, which would not catch a scope unused by any real route. This is the exact same defect shape as C1.6's `MCP_SURFACE_EXCLUSIONS` bug (see that row) — found by searching for the pattern there after fixing it once. Fixed by dropping the annotation for `as const satisfies readonly Scope[]`, matching `ROUTE_SCOPE_TABLE`'s already-correct pattern; re-mutation-tested, now correctly turns `tsc` red. No further instances found in `auth.ts`/`wire.ts` (their other `as const`-annotated exports are `Record<Union, T>`-shaped, which TypeScript enforces exhaustively by structural typing regardless of the annotation — not vulnerable to this bug class). Loop closes again, one round after the earlier "converged" status — that status was contingent on a bug class not yet known to exist at the time. | *pending sign-off* |
| C1.5 — RPC/queue/webhook wire contracts | `contracts/wire.ts`, `wire.queue-sufficiency.test.ts`, `wire.rpc-forwarding.test.ts`, `wire.webhook-signature.test.ts` | **Proposed FINAL** | `npm run typecheck` clean; `npm test` — 20/20 pass across its three files (`wire.queue-sufficiency.test.ts` 9, `wire.rpc-forwarding.test.ts` 4, `wire.webhook-signature.test.ts` 7 — corrected 2026-08-17 round-2 review; originally misreported as 24/24, which double-counted) (Node v24.14.1) — 2026-08-17. Specifically: (i) **T3.4's persistence test written against the envelopes before either side exists** — 1,000 synthetic inbound envelopes across 20 conversations plus 60 deliberate redeliveries and 2 poison shapes, applied to a real in-memory SQLite loaded from `contracts/schema.sql`, asserting exactly 1000 distinct rows land, both poison shapes reach the DLQ without blocking, and every conversation's `context_token` ends on its newest inbound message **under shuffled delivery**; (ii) three mutation checks run to prove those assertions are load-bearing — dropping the recency guard, switching to batch-level DLQ, and swapping constraint-dedup for a pre-`SELECT` each fail the suite (the third initially passed, which is why a structural "no standalone SELECT against `messages`" assertion was added); (iii) the pairing RPC→adapter hop driven end-to-end against C1.3's reference `PairingSession`, including the real blocking verify-code wait; (iv) HMAC scheme exercised through an independently-written reference verifier (tamper, replay-outside-tolerance, and re-serialised-body cases); (v) the internal→API error mapping (`WIRE_TO_API_ERROR_CODE`) is a `Record` over C1.2's *generated* `ErrorCode` type, so it is total and valid by compilation — negative-checked both ways (a bogus code and a missing key each turn `tsc` red). No C1.1 schema change was needed. Pairing stream framing is stated to be byte-identical to what C1.2's SSE route emits. | *pending sign-off* |
| C1.5b — Pairing SSE event union | `contracts/pairing-events.ts` | **Proposed FINAL** (both PROVISIONAL conditions — G1 open, S0.2 confirming observed states — are satisfied; see per-event provenance notes in the file for which states were live-observed vs. transcribed) | Consumed and exercised by C1.3's conformance tests, above | *pending sign-off* |
| C1.6 — MCP tool schemas | `contracts/mcp-tools.ts`, `mcp-tools.type-check.ts`, `mcp-tools.test.ts` | **Proposed FINAL** | `npm run typecheck` clean; `npm test` — 91/91 pass across all eight `contracts/` test files (up from 53/53 pre-C1.6: `mcp-tools.test.ts` adds 38) — 2026-08-18. All six tools (`list_clients`, `list_conversations`, `list_messages`, `send_message`, `upload_media`, `list_contacts`) are plain JSON Schema object literals (`as const satisfies JsonSchemaObject`, a minimal local structural type — no `@types/json-schema`/`ajv` dependency added, per `CLAUDE.md` §7's install-review policy), each carrying its C1.2 `operationId` and a `scope` read from `auth.ts`'s `routeScopeEntry()` (never hand-copied). Two independent proof layers: (i) **compile-time** (`mcp-tools.type-check.ts`) — every output schema's `properties` keys and `required` set are pinned, both directions, against the *generated* `openapi-types.ts` component types (`Client`/`Conversation`/`Message`/`Contact`/`Attachment` and their `*Page` wrappers), plus per-field pinning of input schemas against the generated path/query/header/body types (a blanket flattened diff isn't possible — REST params are spread across four transport locations an MCP call flattens into one JSON object); `McpToolOperationId` is a closed six-member literal union, so a tool referencing `setTyping`/`createClient`/`getClient`/`deleteClient`/`submitVerifyCode`/any `admin*` op is a `tsc` error, not a review-time catch. (ii) **runtime** (`mcp-tools.test.ts`) — post-`JSON.stringify` well-formedness (required ⊆ properties, `additionalProperties:false` on every object schema), `endpoint`/`scope` cross-checked against `auth.ts`'s `ROUTE_SCOPE_TABLE`, and `TOOLS ∪ MCP_SURFACE_EXCLUSIONS` proven to cover every `x-registry: public` operation with no gaps/no overlap by independently re-parsing `openapi.yaml`'s source text (same technique `auth.route-table.test.ts` already uses, for the same reason: `x-registry` has no compile-time representation). **Self-caught defect (2026-08-18, found by this task's own mutation testing before any external review):** the first version of the compile-time `KeysEqual<A, B>` helper used naked generic type parameters (`A extends B ? (B extends A ? true : never) : never`), which triggers TypeScript's distributive-conditional-type behaviour — each union member is checked independently and a mismatching member's `never` result silently vanishes from the union (`T | never` collapses to `T`) as long as at least one other member still matches. Concretely: renaming `CLIENT_SCHEMA`'s `user_id` to `userId` did **not** turn `tsc` red with the naked form. Fixed by wrapping both operands in a one-tuple (`[A] extends [B] ? [B] extends [A] ? true : never : never`), the standard technique to suppress distribution; re-mutation-tested afterward and the same rename now correctly fails two checks. A further mutation (type-cheating `ATTACHMENT_SCHEMA`'s `additionalProperties` to a runtime `undefined` typed as `false`) passes `tsc` but correctly fails the post-serialisation well-formedness test. Exclusions from the six-tool set (the four `/v1/admin/*` operations, the three `clients:manage` writes, `setTyping`) are grounded in §9's own "minus the admin/management ones" wording, documented in the file header; `getClient`'s omission is flagged explicitly as a judgment call for reviewer sanity-check, since neither design-spec §9 nor implementation-plan.md's C1.6 "Contains" list explains it (both simply enumerate six tools that don't include it) — this file's own reasoning ("redundant with a paginated `list_clients` read") is inference, not a stated ruling; round-1 review formed an independent judgment and agreed it's consistent with C1.6's "Done when" (which is about tools-that-exist mapping 1:1, not endpoint coverage), while suggesting it eventually become an explicit doc note rather than staying silent-by-omission. **Round-1 review fix (2026-08-18):** removing `getClient` from `MCP_SURFACE_EXCLUSIONS` was found to *not* fail `tsc` — this was originally shipped as if it were expected, structural behavior ("the compile-time exclusion list is a hardcoded literal union, not derived from the array"), but that account was itself wrong: the compile-time check's whole design intent, per its own doc comment, is to cross-reference against the array, and it was supposed to catch exactly this. The real cause was a type-annotation-widening bug — `MCP_SURFACE_EXCLUSIONS: readonly McpSurfaceExclusion[] = [...] as const` has the explicit annotation win over the literal type the trailing `as const` would otherwise preserve (`operationId` widened to plain `string`), the only export in the file using this pattern instead of `as const satisfies X` like `TOOLS` and everything else. Fixed by dropping the annotation in favor of `as const satisfies readonly McpSurfaceExclusion[]`; re-mutation-tested, now correctly turns `tsc` red. (One knock-on fix: `mcp-tools.test.ts`'s coverage test built `Set`s from `TOOLS`/`MCP_SURFACE_EXCLUSIONS` without an explicit type argument, so the now-correctly-narrowed literal types broke `.has()` calls against runtime-parsed plain strings — both `Set`s now explicitly widened to `Set<string>`, replacing a pre-existing `as never` type-cheat on one of them with a proper fix.) Also fixed: the file header overstated `upload_media.content_type` as "pinned to the generated parameter type" — only `idempotency_key` actually is; `openapi-typescript` emits no generated type for multipart `encoding.file.contentType` at all, so `content_type`'s default is a human-verified match against the YAML text, not a compile-time-enforced one. No C1.2/C1.4/C1.1/C1.5 file was modified. **Round-2 review (2026-08-18) converged — no new blocking findings within this file.** Independently re-ran the `MCP_SURFACE_EXCLUSIONS` mutation test, confirmed both non-blocking corrections are factually accurate against `openapi-types.ts`/`openapi.yaml` directly, verified the `Set<string>` knock-on fix is a genuine runtime check not a type-satisfying no-op, and spot-checked several tool schemas against `openapi.yaml` by hand. A directed search for the same "explicit annotation defeats `as const`" bug class elsewhere in `contracts/` found one live instance outside this file — see C1.4's row above, reopened and fixed the same day. | *pending sign-off* |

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

None — C1.6 (above) was the last one. All six Phase 1 contracts
(C1.1–C1.6) are now **Proposed FINAL**. Build order per
`docs/implementation-plan.md` §1's dependency graph: C1.2 and C1.5 were done
first, which unblocked C1.4 — its `ROUTE_SCOPE_TABLE` covers all 23
operations in C1.2's three registries, with the auth registry's rows marked
`auth: "unauthenticated"` / `auth: "session"` rather than gated by any scope
— which in turn unblocked C1.6, needing both C1.2 and C1.4.

## Phase 1 drift check (2026-08-18)

Per `CLAUDE.md` §5, run once all six contracts landed: re-read every spec
section/plan task Phase 1 claimed to implement against what was actually
built, and checked cross-contract consistency now that the full set exists
together — a different failure mode than the per-commit reviews above,
which each checked one contract in isolation. Result: **did not pass
cleanly on first pass** — three doc-must-change items, all now resolved:

1. **`design-spec.md` §11/§14 said `binded_redirect` maps to "confirmed"
   (success)** — C1.5b's actual `PairingEvent` union folds it into
   `failed{reason: "already_bound"}` instead. Implementation-revealed, never
   fed back per `CLAUDE.md` §4. Fixed.
2. **`implementation-plan.md`'s C1.5b "Done when" and T10.2 both named "the
   UI's state-machine test written at C1.5b"** as an existing artifact —
   it never existed and couldn't (no UI/`MockAdapter` inside Phase 1), the
   same cyclical-dependency defect class C1.3's own v2→v2.1 correction
   already fixed once, not propagated to C1.5b's wording. Fixed: C1.5b's
   actual sufficiency proof (C1.3's reference-stub driver) is now what
   "Done when" names; T10.2 now says it writes that test itself.
3. **Three sources disagreed on `adminListUserConversations`'s audit-log
   requirement** — `openapi.yaml`'s own route description said it writes
   an audit row (deliberately, with reasoning), design-spec §12's rule is
   broader than "message bodies," but `auth.ts`'s
   `CONTENT_ROUTES_REQUIRING_AUDIT` excluded it anyway. Fixed by widening
   `CONTENT_ROUTES_REQUIRING_AUDIT` to match the two more deliberate,
   already-shipped sources, with a new runtime insertability test.

Two non-blocking notes, addressed lightly rather than left silent: `getClient`'s
MCP-tool exclusion remains inference-only (already self-flagged, low
priority for an explicit spec ruling); `client_not_in_grant`'s
`ERROR_CODE_OWNERSHIP` entry now notes it doesn't apply to the four
admin-scoped routes, left to T7.4 to implement. One already-tracked item
(`webhook_subscriptions.secret` plaintext) reconfirmed still open, no new
action.

All automated checks (typecheck, 92/92 tests, `redocly lint`, schema
apply, fence parity on both docs) reproduced clean before and after these
fixes. The `auth.ts` code change (item 3) reopened C1.4 a second time.
**Confirmed (2026-08-18)**: independent review verified the decision itself
(cross-checked design-spec §7/§8/§12 and `openapi.yaml` directly — the
widening is correct and, after it, `CONTENT_ROUTES_REQUIRING_AUDIT` exactly
equals every `admin:content` + the one `messages:read` route in
`ROUTE_SCOPE_TABLE`, not just the one route the drift check named), the new
test's non-redundancy, and that no other consumer needed updating. One
non-blocking stale-comment finding (schema.sql/`AuditLogRow.message_count`
still said "NULL for non-content actions," no longer accurate once an
audited-but-non-message-returning route existed) fixed in a follow-up
commit. **Phase 1 drift check closed — all items resolved.**

Per `CLAUDE.md` §5, Phase 1 as a whole is now eligible for the project's
phase-end drift check (re-reading `design-spec.md`/`implementation-plan.md`
against what these six files actually built, before Phase 2 begins) — that
check, and promoting every row above from "Proposed FINAL" to plain
**FINAL** via human sign-off, are separate, later steps, not performed by
this change.

**C1.4 hand-offs C1.6 honoured**, recorded here for the drift check /
reviewer to verify against the actual file rather than trust prose: C1.4's
`Scope` type (`contracts/auth.ts`) is a type alias onto C1.2's own
`components["schemas"]["Scope"]`; `contracts/mcp-tools.ts` imports `Scope`
from `auth.ts` rather than re-deriving it a third time from
`openapi-types.ts` directly. C1.4's `ROUTE_SCOPE_TABLE`/`routeScopeEntry()`
already knew which scope each `x-registry: public` operation requires —
exactly the annotation C1.6's "Contains" list asked for ("each [tool]
annotated with… the C1.4 scope it requires") — and `mcp-tools.ts` reads that
table via `routeScopeEntry()` rather than re-stating the scope-per-endpoint
mapping by hand a third time; `mcp-tools.test.ts` additionally
cross-checks the resulting values against a second, independently
hardcoded expectation (not read back from the same table) so a mistake in
`ROUTE_SCOPE_TABLE` itself would not be invisible to this contract's own
test suite.

**Round-2 review (2026-08-17)** confirmed round 1's fixes were mechanically
correct but caught two defects the fix itself introduced/missed: an orphaned
Markdown code fence in `design-spec.md` §6-7 (deleting the old `PlatformAdapter`
sketch left a stray closing fence + duplicate paragraph, corrupting rendering
of ~500 lines through EOF under strict CommonMark) and a stale "six §7 scopes"
line in `openapi.yaml`'s `/authorize` route description that survived the
`clients:manage` addition. Both fixed; `implementation-plan.md`'s C1.4 entry
(also stale at six scopes) and this table's C1.5 test count (misreported as
24/24, actually 20/20) were fixed in the same pass. Fence parity mechanically
re-verified (`awk` walk over every ` ``` ` line, 2 pairs, both closed).

C1.4 note: the scope enum is now seven values, not six —
`clients:manage` was added in round-1 review (design-spec.md §7) to gate
`createClient`/`deleteClient`/`submitVerifyCode`, which had been
incorrectly gated by the read-only `clients:read`. C1.4's scope
documentation/enforcement should treat `clients:manage` as a first-class
scope alongside the original six, not a special case.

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
