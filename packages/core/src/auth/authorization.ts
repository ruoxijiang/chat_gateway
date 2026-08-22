// T7.4 — C1.4's route table is the sole scope-policy input. Keeping this
// pure (no Worker/D1 dependency) lets every REST handler and the later MCP
// proxy apply identical scope and explicit-client-grant semantics.
import {
  ROUTE_SCOPE_TABLE,
  type OperationId,
  type Scope,
} from "@chat-gateway/contracts/auth";

export interface AuthorizationGrant {
  userId: string;
  clientIds: readonly string[];
  scopes: readonly Scope[];
}

export type RouteAuthorization =
  | { ok: true }
  | { ok: false; code: "insufficient_scope"; missing: readonly Scope[] };

const ROUTE_SCOPES = new Map<OperationId, readonly Scope[]>(
  ROUTE_SCOPE_TABLE.map((entry) => [entry.operationId, entry.scopes]),
);

/** A grant needs every scope declared for the operation. Auth-registry and
 * session-only entries carry no scopes and deliberately pass this pure check;
 * their authentication mechanism is chosen by the caller, not invented here. */
export function authorizeOperation(grant: Pick<AuthorizationGrant, "scopes">, operationId: OperationId): RouteAuthorization {
  const required = ROUTE_SCOPES.get(operationId);
  if (!required) throw new Error(`C1.4 route table has no entry for ${operationId}`);
  const missing = required.filter((scope) => !grant.scopes.includes(scope));
  return missing.length === 0 ? { ok: true } : { ok: false, code: "insufficient_scope", missing };
}

/** §7's explicit enumeration is independent of scopes: a token with every
 * scope still cannot reach a client it was not granted, including one created
 * after token issuance. */
export function grantIncludesClient(grant: Pick<AuthorizationGrant, "clientIds">, clientId: string): boolean {
  return grant.clientIds.includes(clientId);
}
