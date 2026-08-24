// T8.1 — authenticated request state. OAuthProvider validates the bearer
// credential before this Worker reaches a handler; this module turns the
// provider's decrypted grant properties into the narrow application grant
// used by routing and resource ownership checks.
import { ALL_SCOPES, type GrantProps, type Scope } from "@chat-gateway/contracts/auth";
import type { AuthorizationGrant } from "@chat-gateway/core/auth";

export interface RequestGrant extends AuthorizationGrant {
  /** Present for a genuine OAuth token, and mandatory before content reads
   * may be returned because audit rows need the third-party actor/grant. */
  auditIdentity?: { oauthClientId: string; grantId: string; tokenId: string };
  /** Present only in test credentials authenticated by the isolated test
   * binding. Production opaque-token requests never carry this flag. */
  testOnly?: true;
}

const REQUEST_GRANTS = new WeakMap<Request, RequestGrant>();

export function setRequestGrant(request: Request, grant: RequestGrant): void {
  REQUEST_GRANTS.set(request, grant);
}

export function clearRequestGrant(request: Request): void {
  REQUEST_GRANTS.delete(request);
}

export function getRequestGrant(request: Request): RequestGrant | null {
  return REQUEST_GRANTS.get(request) ?? null;
}

export function isGrantProps(value: unknown): value is GrantProps {
  if (!value || typeof value !== "object") return false;
  const props = value as Partial<GrantProps>;
  return typeof props.userId === "string" && props.userId.length > 0 &&
    typeof props.grantId === "string" && props.grantId.length > 0 &&
    typeof props.oauthClientId === "string" && props.oauthClientId.length > 0 &&
    (props.sessionVersion === undefined || (typeof props.sessionVersion === "number" && Number.isSafeInteger(props.sessionVersion) && props.sessionVersion > 0)) &&
    Array.isArray(props.clientIds) && props.clientIds.every((id) => typeof id === "string" && id.length > 0);
}

export function scopesFromToken(value: readonly string[]): Scope[] | null {
  const valid = new Set<string>(ALL_SCOPES);
  if (!value.every((scope) => valid.has(scope))) return null;
  return [...value] as Scope[];
}

interface TestTokenPayload {
  userId: string;
  clientIds: string[];
  scopes: Scope[];
}

/** Test-only provider callback for the existing REST fixture suite. It needs
 * both an explicit test mode and an unguessable test secret; a mode flag on
 * its own must never authorize an attacker-selected principal. */
export function resolveTestToken(
  token: string,
  env: Env,
): { props: RequestGrant } | null {
  const testEnv = env as Env & { TEST_AUTH_MODE?: string; TEST_AUTH_SECRET?: string };
  if (testEnv.TEST_AUTH_MODE !== "1" || typeof testEnv.TEST_AUTH_SECRET !== "string" ||
    !token.startsWith(`test.${testEnv.TEST_AUTH_SECRET}.`)) return null;
  try {
    const encoded = token.slice(`test.${testEnv.TEST_AUTH_SECRET}.`.length);
    const json = new TextDecoder().decode(Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)));
    const payload = JSON.parse(json) as Partial<TestTokenPayload>;
    if (typeof payload.userId !== "string" || !Array.isArray(payload.clientIds) || !Array.isArray(payload.scopes) ||
      !payload.clientIds.every((id) => typeof id === "string" && id.length > 0)) return null;
    const scopes = scopesFromToken(payload.scopes);
    if (!scopes) return null;
    return { props: { userId: payload.userId, clientIds: payload.clientIds, scopes, testOnly: true } };
  } catch {
    return null;
  }
}
