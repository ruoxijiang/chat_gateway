# 0002 — Platform and product decisions memo (S0.6)

- **Status**: done. Closes Phase 0.
- **Task**: S0.6 (`docs/implementation-plan.md`)
- **Depends on**: S0.3, S0.4, S0.5 (all done, 2026-08-17)
- **Date**: 2026-08-17

## Purpose

S0.6's job per the plan is to consolidate rulings (or explicit,
dated assumptions) for the deferrable open questions OQ2/OQ4/OQ6/OQ-A/OQ-B,
name the environment topology, and record the Workers-static-assets
DEVIATION. It does not re-litigate OQ5 (§`0001-ilink-viability.md`, already
resolved by a separate risk-acceptance ruling) or OQ-C/OQ-D/OQ7 (already
resolved-by-design or filed separately in `docs/implementation-plan.md` §1).

## Rulings

| ID | Ruling | Revisit by |
|---|---|---|
| **OQ2** — human login method | Assume email+password as the reference `SessionProvider` implementation (C1.4), an upstream IdP as a second implementation later. Not chosen because it's the best long-term answer — chosen because §7 already isolates it behind a contract-fixed seam, so getting it "wrong" costs one additional implementation, not a rearchitecture. | Before T7.1 |
| **OQ4** — rate limit ownership | Gateway-owned, conservative, DO-storage-backed counters in the client DO from day one (§10). **T6.3 implementation (2026-08-22): fixed 20 attempted sends/client/minute, with nullable per-client D1 override `send_rate_limit_per_minute`; 429/Retry-After at REST and retry retention for queued work.** Platform-imposed limits are additional, discovered constraints layered on top, not a replacement. | Implemented in T6.3; revisit when platform evidence changes. |
| **OQ6** — expose `allowFrom` management to end users | No — owner-only for phase 1, no API mutates it. C1.1 stores `allow_from` as an N-capable list so this is a UI+endpoint addition later, not a schema migration. | Before T10.3 |
| **OQ-A** — voice: transcode or pass through | Pass raw SILK bytes through as an opaque attachment (`audio/silk`). `silk-wasm` against the 10MB Worker bundle limit is real cost for no phase-1 payoff. | Before T5.5 |
| **OQ-B** — `needs_reauth` notification ownership | Gateway emits the `client.needs_reauth` webhook and surfaces UI status. No gateway-sent email in phase 1 — that's a subscriber's job if they want it. | Before T6.4 |

All five are DEFERRABLE per plan §1 (not launch-blocking), with the
assumption itself designed to be cheap to be wrong about — see plan §1 for
the "why this is safe" reasoning behind each, not repeated here.

## Environments

Three Workers × three environments, matching the architecture in
`docs/design-spec.md` §4:

- `chat-gateway-api` — the API Worker (all business logic, OAuth AS).
- `chat-gateway-mcp` — the MCP Worker (stateless proxy, no business logic).
- `chat-gateway-ui` — static assets + the pairing SSE endpoint (see
  DEVIATION below).

Each × `{dev, staging, prod}`. Managed via Wrangler environments (Workers
does not natively support Pages-style automatic per-branch binding
switching — confirmed against current Cloudflare docs during this task —
so environment selection is explicit Wrangler config, not automatic).

### MCP endpoint Host/Origin policy (T9.1)

`chat-gateway-mcp` rejects every request whose `Host` is not explicitly
allowlisted. `MCP_ALLOWED_HOSTNAMES` is public routing policy, not a
credential: it is committed as a per-environment Wrangler variable containing
that environment's `workers.dev` hostname. If a custom hostname is routed to
this Worker, add its bare hostname (no scheme or path) to the matching
comma-separated variable in `apps/mcp/wrangler.jsonc` before deploying.

The MCP Worker publishes OAuth protected-resource metadata at its own
`/.well-known/oauth-protected-resource` path. Its `resource` is the validated
MCP public origin and its `authorization_servers` value is the matching
environment's public API Worker origin (`OAUTH_AUTHORIZATION_SERVER`). This is
discovery metadata, not authorization: OAuth state, consent, scopes, and token
validation remain API-Worker responsibilities. It lets native clients such as
Codex discover OAuth from the same MCP URL they connect to.

Aside from that public discovery route, the MCP Worker rejects every protocol
request without a bearer credential using HTTP 401 and a `WWW-Authenticate`
challenge pointing at that metadata URL. It does not validate or interpret a
token itself: a present credential is forwarded unchanged to the API Worker,
which remains the sole OAuth and scope-enforcement boundary.

That service-binding request keeps `MCP_RESOURCE_URI` as its URL origin rather
than substituting an internal API hostname. The OAuth provider therefore checks
the token audience against the canonical MCP resource that Codex requested,
while the fixed service binding still routes execution only to the API Worker.

The MCP endpoint is intended for native MCP clients (agents and IDEs), which do
not send an `Origin` header. Keep `MCP_ALLOWED_ORIGIN_HOSTNAMES` unset to reject
all browser-originated requests. `MCP_ALLOWED_ORIGIN_HOSTNAMES` is an inbound
request guard, not browser support: this Worker deliberately emits no CORS
headers and does not handle browser preflight. Before browser-based MCP clients
can be supported, a separately reviewed change must define an exact
origin/method/header policy and prove a real preflight plus authenticated
request. Only then may a per-environment `MCP_ALLOWED_ORIGIN_HOSTNAMES`
variable be set to the approved comma-separated origin hostnames.

The Worker fails closed when the Host allowlist is absent, so a successful
deployment that returns `403 Missing Host header` or `403 Invalid Host` is a
configuration failure, not an endpoint readiness signal. Record the exact
hostnames used in that environment's deployment log; never put them in source
as stand-ins for account-specific Workers URLs.

### Staging deployment — 2026-09-04

`chat-gateway-mcp-staging` was deployed with the public configuration value
`chat-gateway-mcp-staging.gtkrab.workers.dev` and its sole API service binding
pointing at `chat-gateway-api-staging`. An unauthenticated native MCP
`tools/list` request returned HTTP 200 and an otherwise identical request with
an unapproved browser `Origin` returned HTTP 403. No browser-origin policy is
configured.

The OAuth discovery update was deployed to staging as Worker version
`e3ab0f22-ef33-4655-847c-543d4b751892`. Its public protected-resource metadata
returned HTTP 200 with the MCP staging origin as `resource` and the staging API
origin as its only authorization server.

The companion OAuth challenge update was deployed as Worker version
`35b60ed3-a9d5-47ae-997b-64748d219d4d`. An anonymous MCP `tools/list` request
returned HTTP 401 with a `WWW-Authenticate` resource-metadata challenge naming
the staging MCP endpoint.

The audience-preserving service-binding update was deployed as Worker version
`a43152a0-30b3-46cb-bfa1-40873d36df1e`. After native Codex OAuth login, a
read-only MCP `list_clients` call succeeded and returned the owner's one
connected staging WeChat client. No message or client state was changed.

### Staging OAuth/MCP end-to-end validation — 2026-09-04

A temporary public OAuth client completed an authorization-code + S256 PKCE
flow through the staging UI. The owner approved only `clients:read` for one
explicitly selected client. Its short-lived access token completed an MCP
`list_clients` call with HTTP 200 and no MCP error, returning only that
approved client. The token and PKCE material were discarded after the check.
The owner must revoke the temporary grant from **Connected MCP apps** in the
staging UI; dynamic client registration itself is retained as application
metadata.

## DEVIATION (adopted): UI as Workers static assets, not Pages

**Adopted, with explicit user sign-off** (not just an agent recommendation
taken unilaterally — this was discussed and confirmed before being written
here). Full technical reasoning and the wrangler config shape are in
`docs/design-spec.md` §4's correction block; not repeated in full here.
Summary: Cloudflare's current guidance favors Workers static assets over
Pages Functions (broader feature set, notably Durable Objects and
observability), and §11's pairing flow needs a live SSE endpoint, which is
a natural fit for a Worker `fetch` handler colocated with the static
assets rather than a second product. `docs/design-spec.md` §4/§7/§11 have
been amended accordingly (every "Pages" reference replaced with
`chat-gateway-ui` Worker + static assets), per `CLAUDE.md` §4's discipline
that this doc change lands before/with the code, not after.

## Done-when check

Every OQ row referenced by this memo (OQ2, OQ4, OQ6, OQ-A, OQ-B) has a
status other than "unknown" in `docs/implementation-plan.md` §1 — confirmed.
OQ5, OQ-C, OQ-D, OQ7 are out of this memo's scope (resolved/tracked
elsewhere, see Purpose above). Phase 0 is complete as of this memo:
S0.1 (ruling filed), S0.2 (done), S0.3 (done), S0.4 (done), S0.5 (done),
S0.6 (this memo).

## Cross-references

- `docs/implementation-plan.md` §1 (OQ register), S0.6 task entry.
- `docs/design-spec.md` §4 (DEVIATION correction), §7, §11.
- `docs/decisions/0001-ilink-viability.md` (OQ5 — separate ruling, not
  covered here).
