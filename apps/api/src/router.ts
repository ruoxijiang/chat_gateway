// T4.1 — routing and DO addressing (design-spec §4, §8; implementation-plan.md
// Phase 4). Two deliverables:
//
//   1. A typed router over C1.2's full route registry (public + auth +
//      streaming, 26 operations as of T15.6) — matched against `contracts/auth.ts`'s
//      `ROUTE_SCOPE_TABLE`, never a second hand-copied route list, so this
//      file cannot drift from C1.2 the way v1's router-drift guard could
//      (implementation-plan.md's own retrospective on why C1.2 got a
//      three-part registry in the first place). Every route in the table
//      always matches (`router.test.ts`'s drift test); a matched-but-not-yet-
//      implemented operation returns a plain 501, same placeholder shape
//      T2.1's original blanket handler used, just now scoped per operation
//      instead of every path. Real handlers land with T4.2/T4.3/T4.4/T7.x/T10.x
//      via `registerHandler()`.
//   2. `clientSessionStub()` — the one place apps/api turns a `clients.id`
//      into a Durable Object address (`idFromName`, per this task's own
//      "Implementation" line) — so "the API Worker always routes through the
//      owning client's DO by ID" (§4) has exactly one call site to audit.
//
// Request-body validation (also part of this task's "Implementation" line)
// lives in request-validation.ts; this file wires it in before dispatch.
import { buildApiError } from "@chat-gateway/core/errors";
import { getClient } from "@chat-gateway/core";
import { authorizeOperation, grantIncludesClient, KvSessionProvider } from "@chat-gateway/core/auth";
import { ROUTE_SCOPE_TABLE, type GrantProps, type OperationId, type RouteScopeEntry } from "@chat-gateway/contracts/auth";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { clearRequestGrant, getRequestGrant, isGrantProps, scopesFromToken, setRequestGrant, type RequestGrant } from "./request-auth.js";
import { REQUEST_SCHEMAS, validateRequestBody } from "./request-validation.js";

// ============================================================================
// Route table — compiled once from ROUTE_SCOPE_TABLE, not re-declared.
// ============================================================================

interface CompiledRoute {
  entry: RouteScopeEntry;
  paramNames: readonly string[];
  pattern: RegExp;
}

function compileRoute(entry: RouteScopeEntry): CompiledRoute {
  const paramNames: string[] = [];
  const patternSource = entry.path
    .split("/")
    .map((segment) => {
      const param = /^\{([^}]+)\}$/.exec(segment);
      if (!param) return segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      paramNames.push(param[1]!);
      return "([^/]+)";
    })
    .join("/");
  return { entry, paramNames, pattern: new RegExp(`^${patternSource}$`) };
}

const ROUTES: readonly CompiledRoute[] = ROUTE_SCOPE_TABLE.map(compileRoute);

export interface RouteMatch {
  operationId: OperationId;
  registry: RouteScopeEntry["registry"];
  auth: RouteScopeEntry["auth"];
  params: Readonly<Record<string, string>>;
}

/** Exported for router.test.ts's drift/non-drift checks — production code
 * should go through `handleRequest()` below, not call this directly. */
export function matchRoute(method: string, pathname: string): RouteMatch | undefined {
  for (const route of ROUTES) {
    if (route.entry.method !== method) continue;
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    const params: Record<string, string> = {};
    // T4.1 round-1 review: `URL` does not reject malformed percent-encoding
    // (a lone trailing `%` passes through into `.pathname` verbatim), so
    // `decodeURIComponent` can throw `URIError` here — confirmed
    // reproducible against a real request (`GET /v1/clients/%`); left
    // uncaught it would blow past every C1.2 error envelope as an
    // unhandled exception. A route whose path param can't be decoded is
    // treated the same as a route that doesn't match at all — falls
    // through to `handleRequest`'s 404, not a 500.
    try {
      route.paramNames.forEach((name, i) => {
        params[name] = decodeURIComponent(match[i + 1]!);
      });
    } catch {
      continue;
    }
    return { operationId: route.entry.operationId, registry: route.entry.registry, auth: route.entry.auth, params };
  }
  return undefined;
}

// ============================================================================
// Handler dispatch — empty until T4.2/T4.3/T4.4/T7.x/T10.x register into it.
// ============================================================================

export type RouteHandler = (
  request: Request,
  env: Env,
  params: Readonly<Record<string, string>>,
  body: unknown,
) => Promise<Response>;

const HANDLERS: Partial<Record<OperationId, RouteHandler>> = {};

/** Downstream tasks call this once, at module load, to wire a real handler
 * in for an operation this router already knows how to route to. Throws on
 * a duplicate registration — a silent overwrite would hide a real bug (two
 * modules both claiming the same operationId) far more cheaply than this
 * check does. */
export function registerHandler(operationId: OperationId, handler: RouteHandler): void {
  if (HANDLERS[operationId]) {
    throw new Error(`registerHandler: ${operationId} is already registered`);
  }
  HANDLERS[operationId] = handler;
}

// Test-only: router.test.ts needs to reset registrations between cases
// without every other suite file's module-load-time registerHandler() calls
// piling up across the shared module instance vitest reuses within a file.
export function clearHandlersForTesting(): void {
  for (const key of Object.keys(HANDLERS)) delete HANDLERS[key as OperationId];
}

/** Exported so route handlers (T4.2+) can render a `buildApiError()` result
 * without re-implementing the same two-line `Response` wrapper. */
export function jsonError(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const match = matchRoute(request.method, url.pathname);
  if (!match) {
    const err = buildApiError("not_found", { message: "No such route." });
    return jsonError(err.status, err.body);
  }

  let body: unknown = undefined;
  const schema = REQUEST_SCHEMAS[match.operationId];
  if (schema) {
    try {
      body = await request.clone().json();
    } catch {
      const err = buildApiError("invalid_request", { message: "Request body is not valid JSON." });
      return jsonError(err.status, err.body);
    }
    const errors = validateRequestBody(schema, body);
    if (errors.length > 0) {
      const err = buildApiError("invalid_request", { details: { errors } });
      return jsonError(err.status, err.body);
    }
  }

  const handler = HANDLERS[match.operationId];
  if (!handler) {
    return new Response(`${match.operationId} not yet implemented`, { status: 501 });
  }
  return handler(request, env, match.params, body);
}

/** Production HTTP boundary for the public C1.2 registry.  Keep this separate
 * from `handleRequest`: the latter is deliberately the pure match/validate/
 * dispatch seam exercised by router unit tests, while every request entering
 * the Worker must pass this authentication and scope gate before a handler can
 * run. OAuthProvider establishes the request grant before this function runs;
 * the route-table policy and this ordering remain deliberately unchanged. */
export async function handleAuthorizedRequest(request: Request, env: Env): Promise<Response> {
  const match = matchRoute(request.method, new URL(request.url).pathname);
  if (match?.auth === "oauth2" || match?.auth === "oauth2-or-session") {
    const grant = getRequestGrant(request);
    if (grant) {
      const authorization = authorizeOperation(grant, match.operationId);
      if (!authorization.ok) {
        const err = buildApiError(authorization.code, { details: { missing_scopes: authorization.missing } });
        return jsonError(err.status, err.body);
      }
      if (match.operationId === "streamPairingEvents" && !grantIncludesClient(grant, match.params.id!)) {
        const err = buildApiError("client_not_in_grant", {});
        return jsonError(err.status, err.body);
      }
    } else if (match.auth === "oauth2") {
      const err = buildApiError("unauthenticated", {});
      return jsonError(err.status, err.body);
    } else {
      const session = await resolveSessionOwner(request, env);
      if (session instanceof Response) return session;
      if (!session) {
        const err = buildApiError("unauthenticated", {});
        return jsonError(err.status, err.body);
      }
      const client = await getClient(env.DB, match.params.id!);
      if (!client || client.user_id !== session.userId) {
        const err = buildApiError("not_found", {});
        return jsonError(err.status, err.body);
      }
    }
  }
  return handleRequest(request, env);
}

/** The OAuthProvider calls this only after validating the opaque bearer
 * credential. Re-unwrap the token to obtain its scopes and immutable token
 * summary, then cross-check every audit-relevant identity against encrypted
 * props and the queryable D1 grant mirror before application handlers run. */
export async function handleProviderApiRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  oauth: OAuthHelpers,
): Promise<Response> {
  const props = (ctx as ExecutionContext & { props?: unknown }).props;
  let grant: RequestGrant | null = null;

  // Test credentials use the provider's external-token callback and are
  // intentionally distinguishable from every production grant.
  if (props && typeof props === "object" && (props as { testOnly?: unknown }).testOnly === true) {
    const testGrant = props as RequestGrant;
    if (typeof testGrant.userId === "string" && Array.isArray(testGrant.clientIds) && Array.isArray(testGrant.scopes)) {
      grant = testGrant;
    }
  } else if (isGrantProps(props)) {
    const token = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const summary = token ? await oauth.unwrapToken<GrantProps>(token) : null;
    const scopes = summary ? scopesFromToken(summary.scope) : null;
    if (summary && scopes &&
      summary.userId === props.userId && summary.grant.clientId === props.oauthClientId &&
      isGrantProps(summary.grant.props) && summary.grant.props.grantId === props.grantId &&
      summary.grant.props.oauthClientId === props.oauthClientId && summary.grant.props.userId === props.userId &&
      (summary.grant.props.sessionVersion ?? 1) === (props.sessionVersion ?? 1)) {
      // This D1 check is the immediate fail-closed boundary for account
      // security actions. Provider-KV cleanup is deliberately asynchronous;
      // a disabled owner or a revoked mirror must never keep a bearer token
      // live while that external reconciliation is retrying.
      const mirrored = await env.DB.prepare(
        `SELECT oauth_grants.oauth_client_id, oauth_grants.user_id,
                oauth_grants.session_version, oauth_grants.revoked_at,
                users.disabled, users.session_version AS user_session_version
           FROM oauth_grants
           JOIN users ON users.id = oauth_grants.user_id
          WHERE oauth_grants.id = ?`,
      ).bind(props.grantId).first<{ oauth_client_id: string; user_id: string; session_version: number; revoked_at: number | null; disabled: 0 | 1; user_session_version: number }>();
      const sessionVersion = props.sessionVersion ?? 1;
      if (mirrored && mirrored.disabled === 0 && mirrored.revoked_at === null && mirrored.session_version === sessionVersion && mirrored.user_session_version === sessionVersion && mirrored.oauth_client_id === props.oauthClientId && mirrored.user_id === props.userId) {
        grant = {
          userId: props.userId,
          clientIds: props.clientIds,
          scopes,
          auditIdentity: { oauthClientId: props.oauthClientId, grantId: props.grantId, tokenId: summary.id },
        };
      }
    }
  }

  if (!grant) {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }
  setRequestGrant(request, grant);
  try {
    return await handleAuthorizedRequest(request, env);
  } finally {
    clearRequestGrant(request);
  }
}

/** Parses just the opaque UI-session cookie, with the same malformed-percent
 * defense as the UI Worker. The session alternative is valid only for the
 * one C1.2 `oauth2-or-session` route; all ordinary public routes still need
 * a scoped bearer grant. */
export async function resolveSessionOwner(request: Request, env: Env): Promise<{ userId: string; sessionVersion: number } | null | Response> {
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) return null;
  let sessionId: string | undefined;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1 || part.slice(0, separator).trim() !== "cg_session") continue;
    try {
      sessionId = decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
    break;
  }
  if (!sessionId) return null;
  try {
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).validate(sessionId);
    if (!session) return null;
    const user = await env.DB.prepare("SELECT disabled, session_version FROM users WHERE id = ?").bind(session.userId)
      .first<{ disabled: 0 | 1; session_version: number }>();
    return user && user.disabled === 0 ? { userId: session.userId, sessionVersion: user.session_version } : null;
  } catch {
    // Backend unavailability must fail closed without claiming an otherwise
    // valid credential was bad. It also must not reach an SSE handler.
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }
}

// ============================================================================
// DO addressing (§4: "the API Worker never talks to a platform directly; it
// always routes through the owning client's DO by ID").
// ============================================================================

/** `clients.id` (a stable UUID, C1.1) is the Durable Object name — the same
 * clientId every RPC call already carries (C1.5's `ConnectArgs`/`SendArgs`/…
 * all key off it), so re-addressing the same client always resolves to the
 * same object regardless of which route or Worker instance is handling the
 * request. */
// `Pick<Env, "CLIENT_SESSION">`, not the full `Env`: T4.4's outbound-queue-
// consumer.ts calls this too, from a narrower duck-typed env (mirroring
// inbound-queue-consumer.ts's own `InboundQueueConsumerEnv` — a test can
// hand it a fake without needing every other real binding). Any real `Env`
// still satisfies this trivially, so every existing call site is unaffected.
export function clientSessionId(env: Pick<Env, "CLIENT_SESSION">, clientId: string): DurableObjectId {
  return env.CLIENT_SESSION.idFromName(clientId);
}

export function clientSessionStub(env: Pick<Env, "CLIENT_SESSION">, clientId: string) {
  return env.CLIENT_SESSION.get(clientSessionId(env, clientId));
}
