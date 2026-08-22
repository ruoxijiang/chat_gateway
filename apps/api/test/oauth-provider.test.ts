import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it } from "vitest";
import { oauthApi } from "../src/oauth-provider.js";
import { getPendingConsent } from "../src/consent-store.js";

// T7.3 — this is deliberately a real workerd/KV test rather than a mock of
// workers-oauth-provider. The provider owns code storage, PKCE verification,
// token wrapping, and revocation; the API Worker owns the configured endpoints
// and the app-specific encrypted props that T7.4 will enforce.

const ORIGIN = "https://example.com";
const REDIRECT_URI = "https://consumer.example/callback";
const USER_ID = "oauth-test-user";

async function s256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function createPublicClient() {
  return oauthApi(env).createClient({
    redirectUris: [REDIRECT_URI],
    clientName: "T7.3 conformance client",
    tokenEndpointAuthMethod: "none",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
  });
}

function authorizeRequest(clientId: string, verifier: string, overrides: Record<string, string | undefined> = {}): Request {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "clients:read messages:read",
    state: "anti-csrf-state",
    code_challenge_method: "S256",
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) as Record<string, string>,
  });
  return new Request(`${ORIGIN}/authorize?${query}`);
}

async function issueAuthorizationCode(clientId: string, verifier = "correct-horse-battery-staple") {
  const request = authorizeRequest(clientId, verifier, { code_challenge: await s256(verifier) });
  const parsed = await oauthApi(env).parseAuthRequest(request);
  const grantId = crypto.randomUUID();
  const { redirectTo } = await oauthApi(env).completeAuthorization({
    request: parsed,
    userId: USER_ID,
    metadata: { clientName: "T7.3 conformance client" },
    scope: parsed.scope,
    props: { clientIds: ["client-one", "client-two"], userId: USER_ID, grantId },
  });
  const code = new URL(redirectTo).searchParams.get("code");
  expect(code).toBeTruthy();
  return { code: code!, verifier, grantId };
}

async function exchangeCode(clientId: string, code: string, verifier: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    }),
  });
}

describe("T7.3 OAuth 2.1 authorization server", () => {
  it("serves dynamic registration and requires S256 PKCE authorization-code flow", async () => {
    const registration = await SELF.fetch(`${ORIGIN}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://registered.example/callback"],
        client_name: "Registered conformance client",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
    });
    expect(registration.status).toBe(201);

    const client = await createPublicClient();
    const consentRedirect = await SELF.fetch(authorizeRequest(client.clientId, "unused", { code_challenge: await s256("unused") }), {
      redirect: "manual",
    });
    expect(consentRedirect.status).toBe(302);
    const consentUrl = new URL(consentRedirect.headers.get("location")!);
    expect(consentUrl.origin).toBe("https://chat-gateway-ui.example.test");
    expect(consentUrl.pathname).toBe("/consent");
    const consentId = consentUrl.searchParams.get("consent_id");
    expect(consentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(consentUrl.search).not.toContain("code_challenge");
    expect(await getPendingConsent(env.OAUTH_KV, consentId!)).toMatchObject({ clientId: client.clientId, requestedScopes: ["clients:read", "messages:read"] });
    await expect(oauthApi(env).parseAuthRequest(authorizeRequest(client.clientId, "unused", { code_challenge_method: undefined }))).rejects.toBeInstanceOf(AuthorizationError);
    await expect(oauthApi(env).parseAuthRequest(authorizeRequest(client.clientId, "unused", { response_type: "token", code_challenge: await s256("unused") }))).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("requires an exact registered redirect URI", async () => {
    const client = await createPublicClient();
    await expect(
      oauthApi(env).parseAuthRequest(
        authorizeRequest(client.clientId, "unused", {
          redirect_uri: `${REDIRECT_URI}/not-registered`,
          code_challenge: await s256("unused"),
        }),
      ),
    ).rejects.toBeInstanceOf(AuthorizationError);
  });

  it("exchanges a code once, exposes its encrypted props to API-side introspection, and revokes it", async () => {
    const client = await createPublicClient();
    const { code, verifier } = await issueAuthorizationCode(client.clientId);

    const exchanges = await Promise.all([
      exchangeCode(client.clientId, code, verifier),
      exchangeCode(client.clientId, code, verifier),
    ]);
    expect(exchanges.filter((response) => response.status === 200)).toHaveLength(1);
    const firstExchange = exchanges.find((response) => response.status === 200)!;
    const concurrentResult = exchanges.find((response) => response.status !== 200)!;
    const token = (await firstExchange.json()) as { access_token: string; refresh_token?: string };
    expect(token.refresh_token).toBeTruthy();
    expect(token.access_token).toBeTruthy();
    expect((await env.OAUTH_KV.list({ prefix: "token:" })).keys).toHaveLength(1);

    const introspected = await oauthApi(env).unwrapToken<{ clientIds: string[]; userId: string; grantId: string }>(token.access_token);
    expect(introspected).toMatchObject({
      userId: USER_ID,
      grant: { props: { clientIds: ["client-one", "client-two"], userId: USER_ID } },
    });
    expect(introspected?.grantId).toBeTruthy();

    expect([400, 503]).toContain(concurrentResult.status);
    await expect(concurrentResult.json()).resolves.toMatchObject({
      error: concurrentResult.status === 503 ? "temporarily_unavailable" : "invalid_grant",
    });

    const replay = await exchangeCode(client.clientId, code, verifier);
    expect(replay.status).toBe(400);
    await expect(replay.json()).resolves.toMatchObject({ error: "invalid_grant" });

    const revocation = await SELF.fetch(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.clientId, token: token.access_token }),
    });
    expect(revocation.status).toBe(200);
    await expect(oauthApi(env).unwrapToken(token.access_token)).resolves.toBeNull();
  });
});
