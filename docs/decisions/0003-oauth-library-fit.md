# 0003 — OAuth server library fit (`cloudflare/workers-oauth-provider`)

- **Task**: S0.5, `docs/implementation-plan.md`.
- **Produces**: the branch choice that fixes T7.3's shape and Phase 7's schedule.
- **Implements**: design-spec.md §7 (scope model + per-`Client`-ID enumeration).
- **Status**: decided.

## Question

design-spec.md §7 requires OAuth grants to carry **an explicit, enumerated set
of `Client` IDs the grant covers**, not a blanket "all of this user's clients"
scope, and requires re-consent when a user adds a new client. Plan v2 flags
this as the requirement most likely not to fit a library built around MCP's
simpler default (flat) scope-string model.

S0.5 asks: can `cloudflare/workers-oauth-provider` carry an arbitrary
enumerated client-ID array through the full authorize → token → API-side
introspection flow, reliably, without invasive modification?

## What was examined

- Full source read of `cloudflare/workers-oauth-provider` at commit
  `d83b2e79e2b351beddea8b0d97f48d6e22744a4e` (`package.json` version `0.10.3`,
  cloned 2026-08-17 to a scratch dir, **not** installed into this project —
  per `CLAUDE.md` §7 that step requires separate user approval). **That
  approval was received and the exact reviewed release was installed as
  `@cloudflare/workers-oauth-provider@0.10.3` on 2026-08-22 (T7.3).**
  `src/oauth-provider.ts` (5,967 lines — the entire AS + resource-server
  implementation), `README.md`, and the shipped `conformance/` test suite
  (authorization-server, protected-resource, token-lifecycle,
  client-registration — real HTTP tests against a Miniflare-backed worker via
  `wrangler`'s `createTestHarness`).
- Ran the library's own conformance suite unmodified: `token-lifecycle.test.ts`
  — **28/28 passed**.
- Wrote and ran a throwaway spike test exercising the exact §7 scenario against
  the real (Miniflare) harness — see `spikes/s0.5-oauth-fit/clientids-roundtrip.test.ts`
  for the file and reproduction steps. **8/8 passed** (2 assertions × the 4 MCP
  auth spec revisions the conformance suite parametrizes over).

## Evidence

1. **`props: any` is a first-class, independent channel from `scope`.**
   `CompleteAuthorizationOptions` (src/oauth-provider.ts:905) takes `scope:
   string[]` and `props: any` as separate top-level fields — nothing ties the
   shape of `props` to the scope-string model. `props` is arbitrary
   JSON-serializable application data, encrypted (AES-GCM, key wrapped by the
   issued token) and stored with the grant (`Grant.encryptedProps`,
   src/oauth-provider.ts:952-981).

2. **It survives the full lifecycle end to end, verified by execution, not
   just reading:**
   - *Authorize*: `completeAuthorization({ ..., props: { clientIds: [...] } })`
     stores it.
   - *Token exchange*: the access-token issuance path re-encrypts/derives from
     the same grant props (src/oauth-provider.ts:2534-2610).
   - *API-side introspection*: on every request to a protected route, the
     library decrypts `tokenData.grant.encryptedProps` and does
     `(ctx as MutableExecutionContext).props = decryptedProps`
     (src/oauth-provider.ts:3929-3936) before invoking the app's `apiHandler`
     — this is in-process KV lookup + decrypt, not a network introspection
     call, which matches this repo's topology (the API Worker is both AS and
     resource server; the MCP Worker just forwards the bearer token unchanged,
     per §7).
   - *Refresh*: the `tokenExchangeCallback` path explicitly defaults to
     carrying forward "the original props for both grant and token" across
     refresh (src/oauth-provider.ts:2787-2813), and the spike test confirms
     `clientIds` survives a `refresh_token` exchange unchanged.
   - The spike's worker fixture (`conformance/worker/index.ts`, patched
     locally to add `clientIds: ['client-abc','client-def','client-xyz']` to
     `props`) echoes `ctx.props` verbatim from its `apiHandler`; the round-trip
     test asserted the array came back byte-for-byte equal after both a fresh
     token and a refreshed one.

3. **README confirms this is the documented, intended usage**, not an
   incidental side effect: "the handler does not need to parse or validate the
   token, but it must still enforce application permissions such as scope,
   ownership, and tenancy" (README.md:151) — i.e. the library's contract is
   "carry your props reliably," and *membership/enforcement logic is
   explicitly the app's job*, which is exactly where T7.4 (scope +
   enumerated-grant enforcement) already lives in the plan.

4. **Unencrypted `metadata: any` is also available on the `Grant` /
   `GrantSummary` record** (src/oauth-provider.ts:973-976, 1286-1289) and is
   returned by `listUserGrants()` without needing to decrypt anything. This is
   useful for C1.1's `oauth_grant_clients` requirement ("the §7 enumerated set
   as a relation, queryable and revocable per client"): the library has no
   concept of "clients" or a relational store, so chat-gateway's own
   authorize-handler code (already planned, T7.5's consent screen calls it)
   should mirror the same `clientIds` array into a chat-gateway-owned D1
   `oauth_grant_clients` row at the same time it calls `completeAuthorization`.
   This is bookkeeping the app was always going to need for an admin-facing
   "which clients does this grant cover, revoke one" UI; it is not a gap in
   the library, and it does not touch the library's internals.

5. **PKCE, exact redirect-URI matching, one-time codes, and revocation are
   already implemented and covered by the shipped conformance suite** —
   S256-only PKCE by default (`allowPlainPKCE` opt-in, defaults `false`,
   src/oauth-provider.ts:433-437), redirect URI stored and checked exactly per
   grant (src/oauth-provider.ts:1048, 1302), `revokeGrant`/`listUserGrants` on
   `OAuthHelpers` (src/oauth-provider.ts:660-668). These are exactly the items
   T7.3's "Tests first" line calls out (PKCE required, no implicit grant, exact
   redirect-URI matching, one-time codes, revocation effective within the KV
   cache TTL, tokens introspectable by the API Worker) — the library already
   passes its own tests for all of them; chat-gateway does not need to
   reimplement or fork any of this.

## Ruling: **Branch A — adopt**

`cloudflare/workers-oauth-provider` carries an arbitrary, enumerated
client-ID array through the full authorize → token → API-side introspection
flow cleanly, with no fork or invasive modification required. `props: any` is
exactly the structured-claim channel §7 needs, it is independent of the flat
`scope: string[]` model (so the four §7 scope strings can stay as literal
scope strings, unrelated to how client-ID enumeration is carried), and both
the mechanism and the full PKCE/redirect/one-time-code/revocation conformance
surface T7.3 needs are already implemented and tested upstream.

**Correction (2026-10-17, T15.15):** This ruling held for the original
enumerated-grant fit. The pinned 0.10.3 release has only a fixed refresh-grant
TTL. The requested seven-day rolling idle window is available upstream in
1.x, but that major release also requires a single canonical resource and
would change audience matching for this gateway's existing REST/MCP grants.
T15.15 therefore carries a narrowly reviewed patch to the existing pinned
provider's refresh-expiry path rather than a broad authorization-server
migration. The patch does not change scope, grant props, PKCE, or revocation.

### Minor adaptation needed (not a fork, application-level only)

- Put the enumerated `clientIds` array in `props` (encrypted, used by the API
  handler at request time for T7.4's enforcement) **and** mirror it into
  chat-gateway's own `oauth_grant_clients` D1 relation at the same call site
  (needed for the admin-facing per-client revoke/query UI in C1.1 — the
  library's `metadata` field or a dedicated D1 write both work; a D1 write
  matches C1.1's "queryable and revocable per client" requirement more
  directly than a KV-only field).
- Re-consent-on-new-client (§7) is app logic in the `/authorize` handler:
  before calling `completeAuthorization`, diff the requested client-ID set
  against the grant's existing `clientIds` (fetched via `listUserGrants`) and
  force a fresh consent screen (T7.5) when the set would grow. The library
  does not know about "clients" as a concept and was never going to do this
  part for us — this was always T7.4/T7.5 work, not part of the S0.5 question.
- No fork, no vendoring, no patch to the library's own source is required.

## Schedule consequence (per plan §S0.5 / Phase 7 header)

Branch A is chosen: **Phase 7 stays as sized** in the current plan and
**remains safely parallel with Phases 5–6 from Week 3**, per the plan's
existing Phase 7 header text. T7.3 does **not** split into T7.3a/T7.3b — no
dedicated AS-core hand-roll is needed. No dates in plan §5 need to move.

(For completeness — not needed here, since Branch A was chosen — a hand-rolled
core under Branch B would have needed: `/authorize` + `/token` + `/register` +
`/revoke` endpoints; PKCE S256 verification; one-time authorization-code
storage with TTL; refresh-token rotation with reuse detection; exact
redirect-URI matching; and a grant store keyed for per-client-ID enumeration
and revocation — i.e. most of what `workers-oauth-provider` already ships and
conformance-tests.)

## Artifacts

- `spikes/s0.5-oauth-fit/clientids-roundtrip.test.ts` — throwaway spike proving
  the round-trip (source + reproduction steps in the file header; not wired
  into this repo's build/test since the library is not yet an installed
  dependency).
