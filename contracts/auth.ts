/**
 * Chat Gateway — Auth, scope, session, and error contracts (C1.4)
 * Status: DRAFT, pending FINAL review per plan §4 / docs/contracts/README.md.
 * Implements: design-spec.md §7, §12, §2, §6.
 *
 * This file is the seventh entry in Phase 1's contract set and the last one
 * with real dependents before Phase 7 starts (T7.1 `SessionProvider`, T7.3
 * the OAuth AS, T7.4 scope/grant enforcement, T7.5 the consent screen, T7.6
 * audit logging — see each section below for which piece backs which task).
 *
 * Five things this file owns, per implementation-plan.md's C1.4 "Contains"
 * list, and where each one lives:
 *
 *   1. The seven scopes — `Scope` (§1 below). NOT re-declared by hand: it is
 *      a type alias onto C1.2's generated `components["schemas"]["Scope"]`,
 *      the same technique `wire.ts`'s `ApiErrorCode` already uses for
 *      `ErrorCode`. A type alias can't drift from its source by
 *      construction (there is nothing to keep "in sync" — it IS the same
 *      type), which is a stronger guarantee than a structural compile-time
 *      assertion between two independently-declared unions would be.
 *      `ALL_SCOPES` (a literal runtime array, needed because T7.4's matrix
 *      generator and this file's own route table need to *iterate* scopes,
 *      which a type alone can't do) carries its own two-directional
 *      exhaustiveness check so it can't silently drop or invent a member.
 *
 *   2. The token claim/props shape — `GrantProps` (§2 below), typed against
 *      decision 0003's Branch A finding: `cloudflare/workers-oauth-provider`
 *      carries an arbitrary `props: any` independently of its own
 *      `scope: string[]`, and decrypts it onto `ctx.props` on every
 *      protected-route request. `GrantProps.clientIds` is what rides there.
 *
 *   3. `SessionProvider` (§3 below) — the OQ2 seam. Two reference
 *      implementations proving the seam holds with no change to the
 *      interface — `session-provider-stub.ts`, the C1.4 analogue of C1.3's
 *      `reference-pairing-stub.ts` — plus a runtime test driving both
 *      (`auth.session-provider.test.ts`).
 *
 *   4. The error taxonomy (§4 below) — C1.2's `ErrorCode` enum, adopted
 *      **verbatim** (re-exported as `ApiErrorCode`, same pattern as
 *      `wire.ts`). This file does not add, rename, or fork any code; it
 *      adds `ERROR_CODE_OWNERSHIP`, stating which layer raises each one —
 *      that ownership question, not the enum's contents, is what was
 *      actually missing.
 *
 *   5. The audit-log record shape — `AuditLogRow` (§5 below), field-for-
 *      field with `schema.sql`'s `audit_log` table.
 *
 * Plus the deliverable implementation-plan.md's C1.4 "Done when" actually
 * names explicitly: the route→required-scope table (§6 below),
 * `ROUTE_SCOPE_TABLE`, covering all 26 operations (T7.2 added
 * `bootstrapAdmin`/`changePassword`, T15.6 added `downloadAttachment`, and
 * T15.11 adds the authenticated capability creator plus its separately
 * capability-authorized raw-PUT consumer)
 * across C1.2's three
 * registries (auth-registry rows marked `auth: "unauthenticated"` or
 * `auth: "session"`, per C1.2's own security blocks — never invented here).
 * It carries a compile-time exhaustiveness check against C1.2's *generated*
 * `operations` keys (same two-directional technique as `ALL_SCOPES`), which
 * is the mechanical "a C1.2 route added without a scope entry fails" guard
 * T7.4's own "Done when" depends on this table for.
 *
 * OQ2 (design-spec §7.1 / plan §1): DEFERRABLE, ruled — "C1.4 defines a
 * `SessionProvider` interface; ship email+password as the reference
 * implementation, an IdP as a second one." This file does exactly that and
 * answers nothing beyond it; §3 below does not pick a real IdP or commit to
 * one.
 *
 * Hand-offs this file honours (docs/contracts/README.md, "Contracts
 * remaining" section, 2026-08-17):
 *   - C1.2 owns `components.schemas.ErrorCode`; adopted verbatim below.
 *   - C1.5's `WIRE_TO_API_ERROR_CODE` is the authoritative internal→public
 *     error translation; `ERROR_CODE_OWNERSHIP` below extends the same
 *     picture (which *public-facing* layer is responsible for each code)
 *     rather than introducing a second, parallel mapping. Codes C1.5 already
 *     routes through the wire layer (`client_needs_reauth`,
 *     `capability_unsupported`, `no_pairing_in_progress`, and the DO/adapter
 *     faults folded into `internal_error`) are marked as such, sourced from
 *     `WIRE_TO_API_ERROR_CODE`'s own domain, not redecided here. Two more
 *     codes are dual-origin the same way but were missed in an earlier draft
 *     (round-1 C1.4 review, 2026-08-18): `invalid_request` (also reachable
 *     via `WireErrorCode` `client_wrong_state`/`malformed`) and `not_found`
 *     (also via `client_not_found`) — both now disclosed in
 *     `ERROR_CODE_OWNERSHIP`'s own notes, matching `capability_unsupported`'s
 *     existing treatment rather than being the two exceptions to it.
 *   - `clients:manage` is treated as a first-class member of the closed
 *     seven-scope set throughout, per the plan's C1.4 DEVIATION note
 *     (already resolved in C1.2/C1.3's round-1 review, 2026-08-17) — no new
 *     deviation is introduced by this file.
 */

import type { components as OpenApiComponents, operations } from "./openapi-types.js";

// ============================================================================
// 1. Scopes — a type alias onto C1.2, plus an iterable, exhaustively-checked
//    runtime array (design-spec §7).
// ============================================================================

/**
 * The seven scopes, closed set (design-spec §7 / plan's C1.4 DEVIATION
 * note). This is a type *alias*, not a redeclared enum — see file header
 * §1. Deliberately no combined read+send scope, per §7: "a token that can
 * read history can't necessarily also send as that user."
 */
export type Scope = OpenApiComponents["schemas"]["Scope"];

/**
 * Runtime-iterable form of `Scope`, needed because T7.4's matrix generator
 * (scope × endpoint × in-grant/out-of-grant client) and `ROUTE_SCOPE_TABLE`
 * below both need to enumerate scopes, which a type alone cannot do.
 *
 * The two-directional check right below is what keeps this array from
 * drifting off `Scope` in either direction (missing a member, or inventing
 * one C1.2 doesn't have) — the same technique `openapi.type-check.ts` uses
 * to pin C1.5b's `PairingEvent` union against its own generated wire type.
 */
export const ALL_SCOPES = [
  "clients:read",
  "clients:manage",
  "messages:read",
  "messages:send",
  "media:write",
  "admin:metadata",
  "admin:content",
] as const satisfies readonly Scope[];

// Direction 1: every literal in ALL_SCOPES must be a valid Scope. Already
// enforced by the `satisfies readonly Scope[]` clause above (a typo there is
// a compile error), restated here as a named type so both directions are
// visible next to each other rather than one being "just the array type".
type _ScopeArrayMembersAreValid = (typeof ALL_SCOPES)[number] extends Scope
  ? true
  : never;
const _scopeArrayMembersAreValid: _ScopeArrayMembersAreValid = true;
void _scopeArrayMembersAreValid;

// Direction 2: every Scope must appear in ALL_SCOPES. If C1.2's Scope enum
// gains an eighth member and this array is not updated, this line stops
// compiling — the actual drift guard (direction 1 alone would allow
// ALL_SCOPES to be short).
type _ScopeArrayIsExhaustive = Scope extends (typeof ALL_SCOPES)[number]
  ? true
  : never;
const _scopeArrayIsExhaustive: _ScopeArrayIsExhaustive = true;
void _scopeArrayIsExhaustive;

// ============================================================================
// 2. Token claim/props shape (decision 0003, Branch A).
// ============================================================================

/**
 * The `props` value chat-gateway's `/authorize` handler passes to
 * `workers-oauth-provider`'s `completeAuthorization({ ..., props })`
 * (decision 0003, evidence item 1: "`props: any` is a first-class,
 * independent channel from `scope`"). The library encrypts it, stores it on
 * the grant, and — on every subsequent request to a protected route —
 * decrypts it and assigns it to `ctx.props` before invoking the app's
 * handler (0003 evidence item 2, `src/oauth-provider.ts:3929-3936`). It
 * also survives a `refresh_token` exchange unchanged (0003 evidence item 2,
 * "Refresh").
 *
 * Deliberately independent of `GrantScopes` below (0003: "the four §7 scope
 * strings can stay as literal scope strings, unrelated to how client-ID
 * enumeration is carried") — a route handler reads `ctx.props.clientIds`
 * for enumerated-grant enforcement (T7.4's `client_not_in_grant`) and the
 * library's own scope list separately for `insufficient_scope`. Neither
 * check can substitute for the other.
 *
 * `clientIds` is mirrored into a chat-gateway-owned D1 `oauth_grant_clients`
 * row at the same `/authorize`-handler call site (0003's "minor adaptation",
 * `schema.sql`'s `oauth_grant_clients` table) — `props` is the token-time
 * source of truth an API-Worker request reads with no DB round trip;
 * `oauth_grant_clients` is the admin-queryable/individually-revocable one
 * T7.5's consent screen and any future admin revoke UI read instead. This
 * type does not attempt to represent that D1 relation — see `Grant` in
 * `openapi.yaml` for the wire shape of the joined view.
 */
export interface GrantProps {
  /** design-spec §7's enumerated `Client` ID set this grant covers. A grant
   *  does NOT implicitly extend to clients added after issuance — re-consent
   *  (T7.5) is the only way this array grows. This is the field decision
   *  0003 actually verified by execution (its spike test injects `clientIds`
   *  and confirms it survives both a fresh token and a refresh exchange). */
  clientIds: string[];
  /** `users.id` whose clients these are. `ctx.props` is the only place a
   *  protected API-Worker route learns "which gateway user" for a given
   *  request — `workers-oauth-provider`'s resource-server model has no
   *  separate "current user" concept beyond the grant itself. Round-1 C1.4
   *  review (2026-08-18): unlike `clientIds` above, 0003's spike never
   *  specifically exercised carrying a second field alongside `clientIds` —
   *  it establishes `props` as "arbitrary JSON-serializable application
   *  data" generally, which this field is a reasonable, uncontested
   *  extension of, not a separately-verified claim. */
  userId: string;
  /** User security epoch captured at consent and verified against D1 on every
   * bearer request, closing reset/consent interleavings. */
  /** Optional only for provider grants minted before migration 0010. The
   * resource boundary treats a missing value as epoch 1 and accepts it only
   * while both the D1 grant and user remain at epoch 1; every new grant has
   * this field and any security action increments the user epoch. */
  sessionVersion?: number;
  /** The registered OAuth client that received this grant. The provider's
   * token summary also carries this value, but retaining it in encrypted
   * props lets the protected-route boundary cross-check the two independent
   * records before an audit row names the third-party actor (T7.6/T8.1). */
  oauthClientId: string;
  /** `oauth_grants.id` — the specific grant instance, distinct from the
   *  OAuth client (`oauth_clients.id`, carried separately by the library's
   *  own token machinery). T7.6's audit rows need this (schema.sql
   *  `audit_log.grant_id`, "the forensic question after a suspected leak is
   *  'which token', not just 'which app'"). Same caveat as `userId` above:
   *  an extension of 0003's general `props` finding, not independently
   *  spike-verified. */
  grantId: string;
}

/**
 * What actually rides in `workers-oauth-provider`'s own `scope: string[]`
 * field — independent of `GrantProps`, per the file-header note above.
 * A route handler's scope check (`insufficient_scope`) reads this; its
 * enumerated-grant check (`client_not_in_grant`) reads `GrantProps.clientIds`
 * instead. Both are required and neither implies the other.
 */
export type GrantScopes = readonly Scope[];

/**
 * The full shape a protected API-Worker route handler has available once
 * `workers-oauth-provider` has authenticated the request: `ctx.props`
 * (`GrantProps`) plus the token's own scope list (`GrantScopes`). This is
 * the type T7.4's enforcement layer is built against — not a real
 * `ExecutionContext` type (this package has no dependency on
 * `@cloudflare/workers-types`, matching every other Phase 1 contract file),
 * just the two pieces of authenticated-request state that matter here.
 */
export interface AuthenticatedGrant {
  props: GrantProps;
  scopes: GrantScopes;
}

// ============================================================================
// 3. SessionProvider — the OQ2 seam (design-spec §7.1, T7.1).
// ============================================================================

/**
 * A live human session (design-spec §7 auth layer 1 — "Users and the admin
 * log in to the `chat-gateway-ui` Worker to manage their own clients").
 * Deliberately platform-agnostic: nothing here is email/password- or
 * OIDC-specific, so both `SessionProvider` implementations in
 * `session-provider-stub.ts` return the same shape.
 */
export interface Session {
  /** `users.id`. */
  userId: string;
  /** Opaque session identifier — what the `cg_session` cookie
   *  (`openapi.yaml`'s `sessionCookie` security scheme) actually carries.
   *  Never a JWT/self-describing token: sessions live in KV (T7.1's
   *  "Implementation" line) and are looked up, not decoded, so `logout`
   *  (§7's "invalidates the session server-side") and `rotate` below are
   *  real server-side operations, not just cookie replacement. */
  sessionId: string;
  createdAt: number; // epoch ms
  expiresAt: number; // epoch ms
}

/**
 * The OQ2 seam. T7.1's own "Tests first" line requires this interface to be
 * provable by writing *two* implementations — email+password (the real,
 * shipped one) and an OIDC stub — "with no change outside the module".
 * `session-provider-stub.ts` is that proof; `auth.session-provider.test.ts`
 * drives both through the same test body.
 *
 * `Credentials` is a type parameter, not a fixed shape, precisely because
 * the two implementations disagree about what they accept (email+password
 * vs. an authorization code / id_token) — forcing a single concrete
 * `Credentials` type here would make the interface itself
 * implementation-specific, defeating the point of the seam. Everything
 * *downstream* of `authenticate()` (the `Session` it returns, and every
 * other method) is identical across implementations, which is the actual
 * claim OQ2's ruling depends on: swapping email+password for an IdP later
 * is a `SessionProvider<X>` implementation swap, not a call-site change
 * anywhere else in the system.
 */
export interface SessionProvider<Credentials = unknown> {
  /**
   * Verify credentials and mint a new session, or reject. Rejects (never
   * throws synchronously) for both "wrong credentials" and "provider
   * unreachable" — the `/login` route (`openapi.yaml`) translates any
   * rejection uniformly to `401 unauthenticated`; distinguishing "wrong
   * password" from "IdP down" is not information the API surface exposes
   * (§12: error messages are safe to surface to an end user, and
   * "credential enumeration" is exactly the class of leak a distinguishing
   * message would create).
   */
  authenticate(credentials: Credentials): Promise<Session>;

  /**
   * Look up a session by its opaque id. Returns `null` for missing/expired
   * — this is a read with a normal empty result, not an error path (an
   * expired cookie arriving on a request is the ordinary case, not
   * exceptional).
   */
  validate(sessionId: string): Promise<Session | null>;

  /**
   * Issue a fresh session id for the same user and invalidate the old one
   * (T7.1's "rotation" — e.g. after a credential change, or on a periodic
   * schedule). Rejects if `sessionId` does not currently resolve to a live
   * session (rotating a session that does not exist is a caller error, not
   * a no-op — unlike `invalidate` below).
   */
  rotate(sessionId: string): Promise<Session>;

  /**
   * Invalidate a session (`/logout`). Idempotent — invalidating an
   * already-invalid or unknown session id is NOT an error, mirroring
   * `openapi.yaml`'s `logout` operation verbatim: "Idempotent: logging out
   * without a session is still `204`, so a stale tab cannot get stuck."
   */
  invalidate(sessionId: string): Promise<void>;
}

// ============================================================================
// 4. Error taxonomy — C1.2's ErrorCode, adopted verbatim (design-spec §2/§6).
// ============================================================================

/**
 * C1.2's machine-readable error taxonomy, adopted **verbatim** — a type
 * alias, same technique as `Scope` above and as `wire.ts`'s `ApiErrorCode`
 * (in fact this is the same underlying type; re-exported under this name
 * here so C1.4's own module is self-contained and a reader doesn't have to
 * cross into `wire.ts` to find the taxonomy C1.4's "Contains" line names).
 * `capability_unsupported` and `conversation_origination_unsupported` exist
 * under exactly these names — `auth.type-check.ts` asserts both, the same
 * negative-check pattern `openapi.type-check.ts` already uses.
 */
export type ApiErrorCode = OpenApiComponents["schemas"]["ErrorCode"];

/**
 * Which layer is responsible for raising each `ApiErrorCode` member, and
 * why. This is the actual gap C1.4 was asked to close for the error
 * taxonomy (implementation-plan.md: "the machine-readable error taxonomy…"
 * under C1.4's Contains list) — the *codes* already existed in C1.2 because
 * its routes couldn't be described without them; what was missing was who
 * raises which one, so two independently-written route handlers don't
 * invent two different codes for the same failure.
 *
 * `layer` values:
 *   - `"router"` — request-shape validation before any handler runs
 *     (T4.1's router, or T8.4's edge protections for the two edge-level
 *     codes).
 *   - `"auth"` — token/session verification itself (T8.1, T7.1).
 *   - `"scope-enforcement"` / `"grant-enforcement"` — T7.4, reading
 *     `AuthenticatedGrant.scopes` / `.props.clientIds` respectively (kept as
 *     two layer values, not one, because §7 is explicit that a token's
 *     scope and its enumerated client set are independent checks — see
 *     `GrantProps`'s doc comment above).
 *   - `"route-handler"` — business logic specific to one route (§2's
 *     origination check, idempotency-key presence, cursor validation,
 *     content-type checks, capability gating against
 *     `PlatformAdapter.capabilities`, §6).
 *   - `"wire"` — arrives already-mapped from `WireErrorCode` via
 *     `wire.ts`'s `WIRE_TO_API_ERROR_CODE` (DO/adapter/queue faults);
 *     C1.4 does not re-decide this half, it only records that the mapping
 *     is where these particular codes originate.
 *   - `"rate-limiter"` — T6.3 (per-client) / T8.4 (per-token/per-IP).
 */
export interface ErrorCodeOwnership {
  layer:
    | "router"
    | "auth"
    | "scope-enforcement"
    | "grant-enforcement"
    | "route-handler"
    | "wire"
    | "rate-limiter";
  note: string;
}

export const ERROR_CODE_OWNERSHIP: Readonly<Record<ApiErrorCode, ErrorCodeOwnership>> = {
  invalid_request: {
    layer: "router",
    note: "Request body/query fails schema validation before any handler runs — also reachable via WIRE_TO_API_ERROR_CODE's WireErrorCode 'client_wrong_state' (a call made while the client is in a state where it's not meaningful, e.g. send during pairing) and 'malformed' (envelope/args failed validation DO-side) when the DO rejects a call the router's own schema check couldn't have caught.",
  },
  invalid_cursor: {
    layer: "route-handler",
    note: "A list route's cursor param does not decode to a value that route issued (§8 pagination).",
  },
  unauthenticated: {
    layer: "auth",
    note: "No/invalid bearer token on an oauth2 route, or no/invalid cg_session cookie on a sessionCookie route (T8.1, T7.1).",
  },
  insufficient_scope: {
    layer: "scope-enforcement",
    note: "Token's GrantScopes does not include the route's required Scope (ROUTE_SCOPE_TABLE below; T7.4).",
  },
  client_not_in_grant: {
    layer: "grant-enforcement",
    note: "The path's {id}/{cid} Client id is not in AuthenticatedGrant.props.clientIds — including a client added after the grant was issued (§7's no-implicit-extension rule; T7.4). Does not apply to the four admin*-scoped routes (ROUTE_SCOPE_TABLE): admin:metadata/admin:content operate 'across users' (§7), addressing a {user id}/{client id} pair outside any single grant's own enumerated client set by design, not a gap in this check (flagged, Phase 1 drift check, 2026-08-18 — left to T7.4's implementation, not resolved here beyond this note).",
  },
  not_found: {
    layer: "route-handler",
    note: "Resource lookup miss (unknown client/conversation/user id, or — deliberately — an unobserved-but-syntactically-valid conversation per §2/§8) — also reachable via WIRE_TO_API_ERROR_CODE's WireErrorCode 'client_not_found' when the DO itself has no rehydratable state for the id, rather than the route-handler's own D1 lookup missing.",
  },
  no_pairing_in_progress: {
    layer: "wire",
    note: "Mapped from WireErrorCode 'pairing_session_not_found' / 'pairing_not_awaiting_verify_code' by WIRE_TO_API_ERROR_CODE (wire.ts).",
  },
  idempotency_key_required: {
    layer: "route-handler",
    note: "sendMessage without an Idempotency-Key header (required per §5/§6/§10 — openapi.type-check.ts pins this header non-optional).",
  },
  idempotency_key_conflict: {
    layer: "route-handler",
    note: "A retried Idempotency-Key arrived with a different body than the first attempt for that key.",
  },
  conversation_origination_unsupported: {
    layer: "route-handler",
    note: "Correction (T4.3, 2026-08-19): this note and `not_found`'s below previously both claimed the same trigger — 'sendMessage/setTyping addressed a syntactically-valid but never-inbound-observed conversation' — one contract, two codes, no way for an implementer to pick. Resolved by construction, not by fiat: `ConversationId`'s own openapi.yaml description says the path segment is always `conversations.id` (an internal UUID), never a platform external_id, and `conversations` rows are only ever created by `upsertConversationOnObservation` (inbound-only, T3.4) — there is no code path by which a client-supplied `{id}` could name an unobserved *identity* at all, only an unknown *row*. `404 not_found` is what a route-handler lookup miss on that id actually produces (T4.3's `lookupAuthorizedConversation`); this code is therefore unreachable from sendMessage/setTyping's `{id}` path as currently specified. Left declared in openapi.yaml's `sendMessage` responses (not removed) for a future surface that *does* address an external identity directly (§9's MCP tools take conversation ids too today, so even there it does not currently apply) — but nothing in this contract wires it yet, and pretending otherwise here was actively misleading.",
  },
  client_needs_reauth: {
    layer: "wire",
    note: "Mapped from WireErrorCode 'client_needs_reauth' by WIRE_TO_API_ERROR_CODE — §11's one-hour reauth cooldown fails fast rather than silently holding.",
  },
  payload_too_large: {
    layer: "router",
    note: "T8.4 edge protection — oversized request body rejected before reaching uploadMedia's handler.",
  },
  unsupported_media_type: {
    layer: "route-handler",
    note: "uploadMedia's Content-Type is not one the platform adapter (or the gateway generally) accepts.",
  },
  rate_limited: {
    layer: "rate-limiter",
    note: "T6.3's per-client DO-storage ceiling, or T8.4's per-token/per-IP edge limit — both surface this same code; Error.details carries retry_after_ms.",
  },
  capability_unsupported: {
    layer: "route-handler",
    note: "PlatformAdapter.capabilities (§6) is false for what the route needs (e.g. setTyping against a typing:false adapter) — also reachable via WIRE_TO_API_ERROR_CODE's identically-named WireErrorCode when the capability check happens DO-side instead of at the route.",
  },
  internal_error: {
    layer: "wire",
    note: "Catch-all: WIRE_TO_API_ERROR_CODE maps 'platform_rejected' / 'platform_unreachable' / 'unsupported_version' / 'persistence_failed' here — C1.5 deliberately routes all platform-side faults through this one code (docs/contracts/README.md's C1.4 hand-off note); a future platform-fault taxonomy member is an openapi.yaml amendment, not a silent divergence.",
  },
};

// ============================================================================
// 5. Audit-log record shape — field-for-field with schema.sql's audit_log
//    table (design-spec §12, T7.6).
// ============================================================================

/**
 * Field-for-field with `schema.sql`'s `audit_log` table, excluding `id`
 * (`INTEGER PRIMARY KEY AUTOINCREMENT` — never caller-supplied). Deliberately
 * **snake_case**, unlike `adapter.ts`'s camelCase internal convention —
 * this shape is written directly as a D1 row by the audit-write call site
 * (T7.6), never translated across a wire boundary the way adapter values
 * are, so there is no camelCase↔snake_case seam here worth introducing.
 *
 * `auth.type-check.ts` spot-checks this against `openapi-types.ts`'s
 * generated column types is not possible here — `audit_log` has no
 * corresponding `components.schemas` entry (§12: audit rows are never
 * returned through the API in any form) — so the check that actually
 * matters is the runtime one in `auth.audit-log.test.ts`: constructing a
 * row of this shape and inserting it into a real `schema.sql`-backed
 * `node:sqlite` database (the same technique `wire.queue-sufficiency.test.ts`
 * uses), proving every `CHECK`/`NOT NULL`/foreign-key constraint is
 * actually satisfiable by this type, not just structurally plausible.
 */
export interface AuditLogRow {
  /** `audit_log.actor_type CHECK (actor_type IN ('admin', 'oauth_client'))`.
   *  §12: covers BOTH admin admin:content access and third-party OAuth-client
   *  reads — "a compromised third-party client silently reading one user's
   *  full history is the more probable real incident," not admin activity
   *  alone. */
  actor_type: "admin" | "oauth_client";
  /** `users.id` (admin) or `oauth_clients.id` (oauth_client). */
  actor_id: string;
  /** `oauth_grants.id` — nullable because the admin bootstrap path (§7) has
   *  no grant row to reference. Populate from `AuthenticatedGrant.props.grantId`
   *  whenever the actor is an oauth_client. */
  grant_id: string | null;
  /** e.g. `'admin:content.read'`, `'messages:read.content'` — see
   *  `AuditLogAction` / `CONTENT_ROUTES_REQUIRING_AUDIT` below for the
   *  values the currently-known content routes actually use; the column
   *  itself is free text (schema.sql has no CHECK on `action`), so this
   *  field's type is intentionally wider (`string`) than `AuditLogAction`
   *  to avoid this contract silently rejecting a future route's own action
   *  string. */
  action: string;
  target_user_id: string;
  target_client_id: string | null;
  conversation_id: string | null;
  /** Number of messages returned by this access, when the route returns a
   *  *message* list (T7.6). `null` whenever it doesn't — not just for
   *  non-content actions, but also for an audited `admin:content` action
   *  that returns something other than messages (e.g.
   *  `adminListUserConversations`, in `CONTENT_ROUTES_REQUIRING_AUDIT`
   *  below, always writes `message_count: null`; Phase 1 drift check,
   *  2026-08-18: corrected from "null for non-content actions," which
   *  stopped being accurate once that route was added). `AuditLogRow`
   *  intentionally allows constructing a row with `message_count: null` for
   *  actions outside `CONTENT_ROUTES_REQUIRING_AUDIT` too, since a future
   *  non-content audited action is plausible and should not require a type
   *  change here. */
  message_count: number | null;
  occurred_at: number; // epoch ms
}

/**
 * The `action` values T7.6's audit-write generator input must cover.
 *
 * **Round-1 fix (Phase 1 drift check, 2026-08-18)**: this was originally two
 * values, scoped to routes "returning message bodies" — excluding
 * `adminListUserConversations` on the reasoning that it returns conversation
 * metadata, not message content. That directly contradicted
 * `contracts/openapi.yaml`'s own operation description for that route
 * ("conversation `display_name`/participants are already private material,
 * so this sits on the content side of §7's split... Writes an `audit_log`
 * row"), and design-spec §12's broader rule ("`audit_log`... covers both
 * admin `admin:content` access and third-party OAuth clients reading message
 * content" — every `admin:content` access, not only message-body reads).
 * `openapi.yaml`'s route description is the more deliberate, already-shipped
 * commitment (it argues the *why*, not just states the fact), so this file's
 * narrower reading was the one that needed to change, not the other two
 * sources. Four routes now require an audit write: the two that return
 * message bodies (`listMessages`, `adminListUserMessages`), the binary
 * message-attachment read (`downloadAttachment`), plus
 * `adminListUserConversations` (admin:content access to conversation
 * metadata, `message_count: null` per `AuditLogRow.message_count`'s own doc
 * comment anticipating exactly this case).
 *
 * Not a closed union on the `AuditLogRow.action` column itself (see that
 * field's doc comment) — this is the enumerated *requirement* T7.6 must
 * satisfy today, not a ceiling on what the column can ever hold.
 */
export type AuditLogAction =
  | "messages:read.list_messages"
  | "messages:read.download_attachment"
  | "admin:content.list_user_messages"
  | "admin:content.list_user_conversations";

/**
 * Generator input for T7.6, in the same spirit as `ROUTE_SCOPE_TABLE` is for
 * T7.4: the operations that MUST write exactly one `AuditLogRow` per call,
 * and which `AuditLogAction` string that write uses. T7.6's test drives this
 * table rather than re-deriving "which routes require an audit write" from
 * `openapi.yaml` by eye a second time.
 */
export const CONTENT_ROUTES_REQUIRING_AUDIT: Readonly<
  Record<"listMessages" | "downloadAttachment" | "consumeAttachmentDownload" | "adminListUserMessages" | "adminListUserConversations", AuditLogAction>
> = {
  listMessages: "messages:read.list_messages",
  downloadAttachment: "messages:read.download_attachment",
  consumeAttachmentDownload: "messages:read.download_attachment",
  adminListUserMessages: "admin:content.list_user_messages",
  adminListUserConversations: "admin:content.list_user_conversations",
};

// ============================================================================
// 6. Route → required-scope table (design-spec §7; T7.4's matrix generator
//    input, per C1.4's own "Done when").
// ============================================================================

/** Every `operationId` C1.2 declares, across all three registries — sourced
 *  from `openapi-types.ts`'s *generated* `operations` type, never
 *  hand-copied, so a route rename in `openapi.yaml` breaks this file at the
 *  type level rather than silently going stale. */
export type OperationId = keyof operations;

/**
 * How a route is authenticated/authorized, and with what. `scopes` carries
 * AND semantics (every listed scope is required) — no current C1.2 route
 * needs more than one, but the shape supports it without a breaking change.
 * Empty for every `"unauthenticated"` / `"session"`-only row. For the one
 * `"oauth2-or-session"` row (`streamPairingEvents`), `scopes` applies only
 * to the oauth2 leg — a request authenticated via the session-cookie leg
 * instead is not scope-checked at all, matching `openapi.yaml`'s own
 * `sessionCookie: []` alternative (no scopes attached to that security
 * requirement).
 */
export interface RouteScopeEntry {
  operationId: OperationId;
  registry: "public" | "auth" | "streaming";
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  scopes: readonly Scope[];
  auth: "oauth2" | "session" | "oauth2-or-session" | "unauthenticated";
}

/**
 * The full route→required-scope table — data, not prose, exactly as C1.4's
 * "Done when" requires: "a route→required-scope table covers every C1.2
 * route in all three registries (auth routes marked 'unauthenticated by
 * design')… that table is the generator input for T7.4's matrix."
 *
 * Every row's `scopes`/`auth` value is taken directly from `openapi.yaml`'s
 * own `security:` block for that operation (`securitySchemes.oauth2` /
 * `.sessionCookie` / `security: []`) — this table does not invent gating
 * decisions, it makes C1.2's existing ones queryable and iterable by a test
 * generator. `streamPairingEvents` is the one row with `"oauth2-or-session"`
 * (`openapi.yaml`: "accepts either an OAuth token or the UI session cookie…
 * `EventSource` cannot set an `Authorization` header").
 */
export const ROUTE_SCOPE_TABLE = [
  // ---- registry: public (design-spec §8, 15 operations) -------------------
  { operationId: "listClients", registry: "public", method: "GET", path: "/v1/clients", scopes: ["clients:read"], auth: "oauth2" },
  { operationId: "createClient", registry: "public", method: "POST", path: "/v1/clients", scopes: ["clients:manage"], auth: "oauth2" },
  { operationId: "getClient", registry: "public", method: "GET", path: "/v1/clients/{id}", scopes: ["clients:read"], auth: "oauth2" },
  { operationId: "deleteClient", registry: "public", method: "DELETE", path: "/v1/clients/{id}", scopes: ["clients:manage"], auth: "oauth2" },
  { operationId: "submitVerifyCode", registry: "public", method: "POST", path: "/v1/clients/{id}/verify-code", scopes: ["clients:manage"], auth: "oauth2" },
  { operationId: "listConversations", registry: "public", method: "GET", path: "/v1/clients/{id}/conversations", scopes: ["clients:read"], auth: "oauth2" },
  { operationId: "listMessages", registry: "public", method: "GET", path: "/v1/conversations/{id}/messages", scopes: ["messages:read"], auth: "oauth2" },
  { operationId: "sendMessage", registry: "public", method: "POST", path: "/v1/conversations/{id}/messages", scopes: ["messages:send"], auth: "oauth2" },
  { operationId: "setTyping", registry: "public", method: "POST", path: "/v1/conversations/{id}/typing", scopes: ["messages:send"], auth: "oauth2" },
  { operationId: "listContacts", registry: "public", method: "GET", path: "/v1/conversations/{id}/contacts", scopes: ["clients:read"], auth: "oauth2" },
  { operationId: "uploadMedia", registry: "public", method: "POST", path: "/v1/media", scopes: ["media:write"], auth: "oauth2" },
  { operationId: "beginMediaUpload", registry: "public", method: "POST", path: "/v1/media/uploads", scopes: ["media:write"], auth: "oauth2" },
  // The single-use bearer capability in Authorization is validated by this
  // route's handler, not OAuth. It deliberately has no reusable bearer grant.
  { operationId: "putMediaUpload", registry: "public", method: "PUT", path: "/v1/media/uploads/{id}", scopes: [], auth: "unauthenticated" },
  { operationId: "downloadAttachment", registry: "public", method: "GET", path: "/v1/attachments/{id}", scopes: ["messages:read"], auth: "oauth2" },
  { operationId: "consumeAttachmentDownload", registry: "public", method: "GET", path: "/v1/attachments/{id}/downloads/{downloadId}", scopes: [], auth: "unauthenticated" },
  { operationId: "adminListUsers", registry: "public", method: "GET", path: "/v1/admin/users", scopes: ["admin:metadata"], auth: "oauth2" },
  { operationId: "adminListUserClients", registry: "public", method: "GET", path: "/v1/admin/users/{id}/clients", scopes: ["admin:metadata"], auth: "oauth2" },
  { operationId: "adminListUserConversations", registry: "public", method: "GET", path: "/v1/admin/users/{id}/clients/{cid}/conversations", scopes: ["admin:content"], auth: "oauth2" },
  { operationId: "adminListUserMessages", registry: "public", method: "GET", path: "/v1/admin/users/{id}/clients/{cid}/conversations/{cvid}/messages", scopes: ["admin:content"], auth: "oauth2" },

  // ---- registry: auth (Phase 7; unauthenticated/session by design, 9 ops) -
  { operationId: "authorize", registry: "auth", method: "GET", path: "/authorize", scopes: [], auth: "unauthenticated" },
  { operationId: "token", registry: "auth", method: "POST", path: "/token", scopes: [], auth: "unauthenticated" },
  { operationId: "registerOAuthClient", registry: "auth", method: "POST", path: "/register", scopes: [], auth: "unauthenticated" },
  { operationId: "bootstrapAdmin", registry: "auth", method: "POST", path: "/admin/bootstrap", scopes: [], auth: "unauthenticated" },
  { operationId: "changePassword", registry: "auth", method: "POST", path: "/account/password", scopes: [], auth: "session" },
  { operationId: "login", registry: "auth", method: "POST", path: "/login", scopes: [], auth: "unauthenticated" },
  { operationId: "logout", registry: "auth", method: "POST", path: "/logout", scopes: [], auth: "session" },
  { operationId: "getConsentRequest", registry: "auth", method: "GET", path: "/consent", scopes: [], auth: "session" },
  { operationId: "decideConsent", registry: "auth", method: "POST", path: "/consent", scopes: [], auth: "session" },

  // ---- registry: streaming (Phase 10, 1 operation) -------------------------
  { operationId: "streamPairingEvents", registry: "streaming", method: "GET", path: "/v1/clients/{id}/pairing/events", scopes: ["clients:read"], auth: "oauth2-or-session" },
] as const satisfies readonly RouteScopeEntry[];

/** All 23 `operationId`s the table actually carries — literal-typed via
 *  `as const satisfies`, used by the exhaustiveness check below. */
type TableOperationIds = (typeof ROUTE_SCOPE_TABLE)[number]["operationId"];

// The drift guard C1.4's "Done when" requires: if openapi.yaml gains an
// operation and this table is not updated to match, OperationId (sourced
// from the *generated* openapi-types.ts) grows a member ROUTE_SCOPE_TABLE
// doesn't have, and this stops compiling. This is the exact mechanism T7.4's
// "Done when" describes as "A C1.2 route added without a scope entry fails
// the generator" — T7.4's generator can rely on this file already failing
// tsc before its own test suite even runs.
type _RouteTableCoversAllOperations = OperationId extends TableOperationIds
  ? true
  : never;
const _routeTableCoversAllOperations: _RouteTableCoversAllOperations = true;
void _routeTableCoversAllOperations;

/** Look up a route's entry by operationId — the shape T7.4's per-request
 *  enforcement and its own test generator both actually want, rather than
 *  re-scanning the array at every call site. */
export function routeScopeEntry(operationId: OperationId): RouteScopeEntry {
  const entry = ROUTE_SCOPE_TABLE.find((e) => e.operationId === operationId);
  if (!entry) {
    // Unreachable given _routeTableCoversAllOperations above, for any
    // operationId that is actually a member of the OperationId union — this
    // only fires if a caller bypasses the type system (e.g. `as OperationId`
    // on a stale string).
    throw new Error(`No ROUTE_SCOPE_TABLE entry for operationId ${operationId}`);
  }
  return entry;
}
