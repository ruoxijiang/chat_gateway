// T7.3 — the OAuth 2.1 authorization-server boundary. The provider owns the
// protocol-sensitive state machine (PKCE, one-time codes, refresh tokens, and
// KV-backed revocation); application code owns human login/consent and the
// typed GrantProps carried in encrypted token props.
import {
  AuthorizationError,
  OAuthProvider,
  getOAuthApi,
  type OAuthHelpers,
  type OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { ALL_SCOPES } from "@chat-gateway/contracts/auth";
import { buildApiError } from "@chat-gateway/core";
import { createPendingConsent } from "./consent-store.js";
import { resolveTestToken } from "./request-auth.js";
import { handleProviderApiRequest, handleRequest } from "./router.js";

/**
 * T7.5 replaces this hand-off with a session-aware consent flow. It is
 * deliberately a redirect, never automatic approval: the authorization
 * server is not an identity provider and no third-party client receives a
 * code until a human session has explicitly chosen the covered gateway
 * clients.
 */
async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  try {
    // Parse before redirecting to login so malformed/unsafe redirect URIs are
    // rejected locally rather than becoming an open redirect through the UI.
    const auth = await oauthApi(env).parseAuthRequest(request);
    // Keep the authorization request server-side: the UI receives only an
    // opaque consent id, never a redirect URI or PKCE challenge it could
    // accidentally alter while rendering the consent form.
    const consentId = await createPendingConsent(env.OAUTH_KV, request, auth);
    const consent = new URL("/consent", env.UI_ORIGIN);
    consent.searchParams.set("consent_id", consentId);
    return Response.redirect(consent.toString(), 302);
  } catch (error) {
    if (!(error instanceof AuthorizationError)) throw error;
    if (!error.redirectUri) {
      return Response.json({ error: error.code, error_description: error.description }, { status: 400 });
    }
    const redirect = new URL(error.redirectUri);
    redirect.searchParams.set("error", error.code);
    redirect.searchParams.set("error_description", error.description);
    if (error.state) redirect.searchParams.set("state", error.state);
    if (error.issuer) redirect.searchParams.set("iss", error.issuer);
    return Response.redirect(redirect.toString(), 302);
  }

}

async function defaultHandler(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  if (new URL(request.url).pathname === "/authorize") {
    return handleAuthorize(request, env);
  }
  return handleRequest(request, env);
}

async function protectedApiHandler(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  return handleProviderApiRequest(request, env, ctx, oauthApi(env));
}

/** Provider configuration is exported so the consent UI (T7.5) and T8.1's
 * resource-server adapter both use exactly the same KV/token protocol. */
export const OAUTH_PROVIDER_OPTIONS: OAuthProviderOptions<Env> = {
  apiRoute: "/v1",
  apiHandler: { fetch: protectedApiHandler },
  defaultHandler: { fetch: defaultHandler },
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  // The pinned provider receives its upstream-style idle-TTL option through
  // the reviewed package patch. Every valid refresh re-arms this seven-day
  // deadline; access tokens retain the library's one-hour default.
  refreshTokenTTL: 7 * 24 * 60 * 60,
  refreshTokenIdleTTL: 7 * 24 * 60 * 60,
  // OAuth 2.1 authorization-code flow with S256 PKCE only. No implicit or
  // password grant is advertised or accepted by the provider.
  allowPlainPKCE: false,
  scopesSupported: [...ALL_SCOPES],
  // The test callback needs both an explicit test binding and a secret that
  // is never configured for a deployment. It rejects arbitrary base64
  // principals even if a mode flag were accidentally present.
  resolveExternalToken: async ({ token, env }) => resolveTestToken(token, env),
  // Provider validation happens before the API handler. Preserve the public
  // C1.2 error envelope while retaining its RFC 6750 challenge headers.
  onError: (error) => {
    if (error.status !== 401) return;
    const api = buildApiError("unauthenticated", {});
    return Response.json(api.body, { status: api.status, headers: error.headers });
  },
};

export const oauthProvider = new OAuthProvider<Env>(OAUTH_PROVIDER_OPTIONS);

// `OAuthProvider.fetch` is an in-isolate framework dispatcher, not the
// Worker-global network primitive. Bind it once so the API's architecture
// guard can keep rejecting every direct network-fetch invocation in application code.
export const dispatchOAuthProtocolRequest = oauthProvider.fetch.bind(oauthProvider);

/** API-Worker-local token introspection seam. `GrantProps` remains encrypted
 * at rest in OAUTH_KV and is decrypted only by the provider for this helper
 * or an eventual protected request. */
export function oauthApi(env: Env): OAuthHelpers {
  return getOAuthApi<Env>(OAUTH_PROVIDER_OPTIONS, env);
}

/** The OAuth library serves endpoint and discovery responses itself; every
 * other request remains in the existing router until T8.1 enables its `/v1`
 * resource-server handler. */
export function isOAuthProtocolRequest(request: Request): boolean {
  const path = new URL(request.url).pathname;
  return path === "/authorize" || path === "/token" || path === "/register" ||
    path === "/.well-known/oauth-authorization-server" ||
    path === "/.well-known/oauth-protected-resource" ||
    path.startsWith("/.well-known/oauth-protected-resource/");
}
