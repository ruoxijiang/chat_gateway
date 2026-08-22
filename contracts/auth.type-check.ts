/**
 * Chat Gateway — C1.4 type-only structural checks
 *
 * Checked by `tsc --noEmit` only — NOT a vitest test file (same convention
 * as `adapter.type-check.ts` / `openapi.type-check.ts`: the filename
 * deliberately doesn't match `*.test.ts`, and the `@ts-expect-error` blocks
 * below emit real JS statements that would need the erased-away types to
 * exist if vitest ever executed them).
 *
 * Proves, beyond what `auth.ts`'s own inline compile-time assertions already
 * check (`ALL_SCOPES` exhaustiveness, `ROUTE_SCOPE_TABLE` operation
 * coverage):
 *
 *   1. `capability_unsupported` and `conversation_origination_unsupported`
 *      exist under exactly these names in `ApiErrorCode` — C1.4's own
 *      "Contains" list names both explicitly, so a rename in `openapi.yaml`
 *      that C1.4 did not also update must fail here, the same negative-check
 *      pattern `openapi.type-check.ts` already uses for the same two codes.
 *   2. `ERROR_CODE_OWNERSHIP` is total over `ApiErrorCode` by construction
 *      (a `Record<ApiErrorCode, …>` literal — omitting a member is already a
 *      compile error without this file's help; asserted here anyway as a
 *      visible, reviewable pointer to that guarantee, matching
 *      `wire.ts`/`WIRE_TO_API_ERROR_CODE`'s own "total by compilation" note).
 *   3. `GrantProps`/`AuthenticatedGrant` are actually usable the way a T7.4
 *      route handler would use them — reading `props.clientIds` for grant
 *      enforcement and `scopes` for scope enforcement as genuinely separate
 *      checks (decision 0003: independent channels).
 *   4. `ROUTE_SCOPE_TABLE`'s per-row `scopes`/`auth` values line up with the
 *      registry each row claims to belong to — every `"auth"`-registry row
 *      is `unauthenticated` or `session`, never `oauth2`; every
 *      `"streaming"` row includes `session` as at least one accepted mode
 *      (§11's `EventSource` constraint).
 *   5. `AuditLogRow.actor_type` accepts exactly `schema.sql`'s two CHECK
 *      values and nothing else.
 *   6. `SessionProvider`'s two reference implementations
 *      (`session-provider-stub.ts`) both satisfy the same interface with
 *      genuinely different `Credentials` — the compile-time half of OQ2's
 *      "no change outside the module" claim (the runtime half is
 *      `auth.session-provider.test.ts`).
 */

import type {
  ApiErrorCode,
  AuditLogRow,
  AuthenticatedGrant,
  GrantProps,
  RouteScopeEntry,
  Scope,
} from "./auth.js";
import { ERROR_CODE_OWNERSHIP, ROUTE_SCOPE_TABLE } from "./auth.js";
import type { SessionProvider } from "./auth.js";
import {
  EmailPasswordSessionStub,
  OidcSessionStub,
  type EmailPasswordCredentials,
  type OidcCredentials,
} from "./session-provider-stub.js";

// ---------------------------------------------------------------------------
// 1. The two codes C1.4's "Contains" list names explicitly must exist under
//    exactly these names (same two lines openapi.type-check.ts already has,
//    restated here because C1.4 — not C1.2 — is the file whose job this is).
// ---------------------------------------------------------------------------

const capabilityUnsupported: ApiErrorCode = "capability_unsupported";
const cannotOriginate: ApiErrorCode = "conversation_origination_unsupported";
void capabilityUnsupported;
void cannotOriginate;

// ---------------------------------------------------------------------------
// 2. ERROR_CODE_OWNERSHIP is total over ApiErrorCode (visible pointer to the
//    Record<ApiErrorCode, …> guarantee already enforced where it's declared).
// ---------------------------------------------------------------------------

declare const someErrorCode: ApiErrorCode;
const ownership = ERROR_CODE_OWNERSHIP[someErrorCode];
void ownership.layer;
void ownership.note;

// ---------------------------------------------------------------------------
// 3. GrantProps / AuthenticatedGrant are usable as independent checks.
// ---------------------------------------------------------------------------

declare const grant: AuthenticatedGrant;
const clientIds: string[] = grant.props.clientIds;
const grantedScopes: readonly Scope[] = grant.scopes;
// Scope enforcement and grant enforcement read different fields — proving
// neither can be satisfied by accidentally reading the other's data.
const hasMessagesSend: boolean = grantedScopes.includes("messages:send");
const targetClientInGrant = (id: string): boolean => clientIds.includes(id);
void hasMessagesSend;
void targetClientInGrant;

declare const props: GrantProps;
const auditActorOAuthClientId: string = props.oauthClientId;
void auditActorOAuthClientId;
// @ts-expect-error — GrantProps has no `scopes` field; scope is carried by
// the library's own `scope: string[]`, independent of props (decision 0003).
void props.scopes;

// ---------------------------------------------------------------------------
// 4. ROUTE_SCOPE_TABLE rows agree with their own declared registry.
// ---------------------------------------------------------------------------

// `Extract` only narrows over a genuine union. `RouteScopeEntry` (the
// general interface) is a single object type with a union-typed `registry`
// field, NOT itself a union — so `Extract<RouteScopeEntry, {registry:...}>`
// would silently resolve to `never` and make the checks below vacuously
// true regardless of ROUTE_SCOPE_TABLE's actual content (round-1 C1.4
// review, 2026-08-18 — caught by mutation-testing an auth-registry row to
// "oauth2" and finding `tsc` stayed clean). `(typeof ROUTE_SCOPE_TABLE)[number]`
// is the genuine 23-member union of the `as const satisfies` literal rows,
// which `Extract` distributes over correctly.
type TableRow = (typeof ROUTE_SCOPE_TABLE)[number];

type AuthRegistryRow = Extract<TableRow, { registry: "auth" }>;
type AuthRegistryAuthMode = AuthRegistryRow["auth"];
// If a future edit accidentally gates an auth-registry row with "oauth2",
// this assignment stops compiling — auth routes are unauthenticated or
// session-cookie gated by design (openapi.yaml's own security: [] / :
// sessionCookie blocks), never bearer-token gated. Mutation-verified: editing
// ROUTE_SCOPE_TABLE's `authorize` row to `auth: "oauth2"` turns this red.
type _AuthRegistryNeverOAuth2 = AuthRegistryAuthMode extends "unauthenticated" | "session"
  ? true
  : never;
const _authRegistryNeverOAuth2: _AuthRegistryNeverOAuth2 = true;
void _authRegistryNeverOAuth2;

type StreamingRegistryRow = Extract<TableRow, { registry: "streaming" }>;
type _StreamingAcceptsSession = StreamingRegistryRow["auth"] extends "oauth2-or-session"
  ? true
  : never;
const _streamingAcceptsSession: _StreamingAcceptsSession = true;
void _streamingAcceptsSession;

// Every ROUTE_SCOPE_TABLE row referencing a scope must reference a real one
// — enforced structurally by RouteScopeEntry.scopes: readonly Scope[], spot
// checked here for a route whose gate changed hands mid-Phase-1
// (createClient: clients:read -> clients:manage, C1.2 round-1 review).
const createClientEntry = ROUTE_SCOPE_TABLE.find(
  (e) => e.operationId === "createClient",
);
const createClientScope: Scope | undefined = createClientEntry?.scopes[0];
const _createClientGatedByManage: "clients:manage" | undefined = createClientScope;
void _createClientGatedByManage;

// ---------------------------------------------------------------------------
// 5. AuditLogRow.actor_type accepts exactly schema.sql's two CHECK values.
// ---------------------------------------------------------------------------

declare const row: AuditLogRow;
const actorType: "admin" | "oauth_client" = row.actor_type;
void actorType;
// @ts-expect-error — schema.sql's CHECK on audit_log.actor_type has no
// third value; a typo'd/invented actor type must not type-check.
const badRow: AuditLogRow = { ...row, actor_type: "system" };
void badRow;

// ---------------------------------------------------------------------------
// 6. SessionProvider: two implementations, genuinely different Credentials,
//    same interface, no change to auth.ts required (OQ2's compile-time
//    half — the runtime half lives in auth.session-provider.test.ts).
// ---------------------------------------------------------------------------

const emailPassword: SessionProvider<EmailPasswordCredentials> =
  new EmailPasswordSessionStub();
const oidc: SessionProvider<OidcCredentials> = new OidcSessionStub();
void emailPassword;
void oidc;

// The two Credentials shapes are NOT assignable to each other — proving
// SessionProvider's generic parameter is doing real work, not defaulting to
// `unknown` and silently accepting anything from either implementation.
declare const emailCreds: EmailPasswordCredentials;
// @ts-expect-error — an OIDC authorizationCode is not an email+password pair.
const _wrongCreds: OidcCredentials = emailCreds;
void _wrongCreds;
