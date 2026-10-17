import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it } from "vitest";
import { oauthApi } from "../src/oauth-provider.js";
import { getPendingConsent } from "../src/consent-store.js";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { insertAttachment, insertClient, insertConversation, insertMessage, insertOAuthClient, insertOAuthGrant, insertUser } from "@chat-gateway/core";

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

async function issueAuthorizationCode(clientId: string, verifier = "correct-horse-battery-staple", resource?: string) {
  const request = authorizeRequest(clientId, verifier, { code_challenge: await s256(verifier), ...(resource ? { resource } : {}) });
  const parsed = await oauthApi(env).parseAuthRequest(request);
  const grantId = crypto.randomUUID();
  const { redirectTo } = await oauthApi(env).completeAuthorization({
    request: parsed,
    userId: USER_ID,
    metadata: { clientName: "T7.3 conformance client" },
    scope: parsed.scope,
    props: { clientIds: ["client-one", "client-two"], userId: USER_ID, sessionVersion: 1, grantId, oauthClientId: clientId },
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

async function refreshToken(clientId: string, refreshTokenValue: string, resource?: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshTokenValue,
      ...(resource ? { resource } : {}),
    }),
  });
}

describe("T7.3 OAuth 2.1 authorization server", () => {
  it("gives new grants seven days and renews that window only on a valid refresh", async () => {
    const client = await createPublicClient();
    const { code, verifier } = await issueAuthorizationCode(client.clientId);
    const exchanged = await exchangeCode(client.clientId, code, verifier);
    expect(exchanged.status).toBe(200);
    const first = await exchanged.json() as { access_token: string; refresh_token: string; expires_in: number };
    expect(first.expires_in).toBe(3_600);
    const [userId, grantId] = first.refresh_token.split(":");
    const grantKey = `grant:${userId}:${grantId}`;
    const sevenDays = 7 * 24 * 60 * 60;
    const initial = await env.OAUTH_KV.get<{ expiresAt: number }>(grantKey, "json");
    expect(initial?.expiresAt).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1_000) + sevenDays - 2);
    expect(initial?.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1_000) + sevenDays);

    // Simulate a grant nearing its idle deadline without waiting a week. The
    // next successful refresh must replace both the stored deadline and KV TTL.
    const nearExpiry = Math.floor(Date.now() / 1_000) + 300;
    await env.OAUTH_KV.put(grantKey, JSON.stringify({ ...initial, expiresAt: nearExpiry }), { expiration: nearExpiry });
    const renewed = await refreshToken(client.clientId, first.refresh_token);
    expect(renewed.status).toBe(200);
    const second = await renewed.json() as { access_token: string; refresh_token: string; expires_in: number };
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(second.expires_in).toBe(3_600);
    const renewedGrant = await env.OAUTH_KV.get<{ expiresAt: number }>(grantKey, "json");
    expect(renewedGrant?.expiresAt).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1_000) + sevenDays - 2);
    expect(renewedGrant?.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1_000) + sevenDays);
    const listed = await env.OAUTH_KV.list({ prefix: grantKey });
    expect(listed.keys.find((key) => key.name === grantKey)?.expiration).toBe(renewedGrant?.expiresAt);

    await env.OAUTH_KV.put(grantKey, JSON.stringify({ ...renewedGrant, expiresAt: nearExpiry }), { expiration: nearExpiry });
    const renewedAgain = await refreshToken(client.clientId, second.refresh_token);
    expect(renewedAgain.status).toBe(200);
    const third = await renewedAgain.json() as { refresh_token: string };
    expect(third.refresh_token).not.toBe(second.refresh_token);
    const latestGrant = await env.OAUTH_KV.get<{ expiresAt: number }>(grantKey, "json");
    expect(latestGrant?.expiresAt).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1_000) + sevenDays - 2);
    expect(latestGrant?.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1_000) + sevenDays);

    const rejected = await refreshToken(client.clientId, `${userId}:${grantId}:invalid-secret`);
    expect(rejected.status).toBe(400);
    await expect(rejected.json()).resolves.toMatchObject({ error: "invalid_grant" });
    expect((await env.OAUTH_KV.get<{ expiresAt: number }>(grantKey, "json"))?.expiresAt).toBe(latestGrant?.expiresAt);

    const expiredAt = Math.floor(Date.now() / 1_000) - 120;
    await env.OAUTH_KV.put(grantKey, JSON.stringify({ ...latestGrant, expiresAt: expiredAt }), {
      // Keep the test record present so the provider, not KV eviction, must
      // reject the expired grant and leave its deadline unchanged.
      expiration: Math.floor(Date.now() / 1_000) + 24 * 60 * 60,
    });
    const expired = await refreshToken(client.clientId, third.refresh_token);
    expect(expired.status).toBe(400);
    await expect(expired.json()).resolves.toMatchObject({ error: "invalid_grant" });
    expect((await env.OAUTH_KV.get<{ expiresAt: number }>(grantKey, "json"))?.expiresAt).toBe(expiredAt);
    await oauthApi(env).revokeGrant(grantId!, userId!);
    await expect(oauthApi(env).unwrapToken(second.access_token)).resolves.toBeNull();
  });

  it("moves an existing 30-day grant to seven days while retaining its resource and permissions", async () => {
    const client = await createPublicClient();
    const resource = "https://mcp.example.test";
    const { code, verifier } = await issueAuthorizationCode(client.clientId, "legacy-resource-verifier", resource);
    const exchanged = await exchangeCode(client.clientId, code, verifier);
    expect(exchanged.status).toBe(200);
    const first = await exchanged.json() as { refresh_token: string };
    const [userId, grantId] = first.refresh_token.split(":");
    const grantKey = `grant:${userId}:${grantId}`;
    const grant = await env.OAUTH_KV.get<Record<string, unknown>>(grantKey, "json");
    const legacyExpiry = Math.floor(Date.now() / 1_000) + 30 * 24 * 60 * 60;
    await env.OAUTH_KV.put(grantKey, JSON.stringify({ ...grant, expiresAt: legacyExpiry }), { expiration: legacyExpiry });

    const wrongResource = await refreshToken(client.clientId, first.refresh_token, "https://other.example.test");
    expect(wrongResource.status).toBe(400);
    await expect(wrongResource.json()).resolves.toMatchObject({ error: "invalid_target" });
    expect((await env.OAUTH_KV.get<{ expiresAt: number }>(grantKey, "json"))?.expiresAt).toBe(legacyExpiry);

    const renewed = await refreshToken(client.clientId, first.refresh_token, resource);
    expect(renewed.status).toBe(200);
    const token = await renewed.json() as { access_token: string; resource: string; scope: string };
    expect(token.resource).toBe(resource);
    expect(token.scope).toBe("clients:read messages:read");
    const updated = await env.OAUTH_KV.get<{ expiresAt: number; resource: string }>(grantKey, "json");
    expect(updated?.resource).toEqual(grant?.resource);
    expect(updated?.expiresAt).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1_000) + 7 * 24 * 60 * 60 - 2);
    expect(updated?.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1_000) + 7 * 24 * 60 * 60);
    expect(await oauthApi(env).unwrapToken(token.access_token)).toMatchObject({
      userId: USER_ID,
      grant: { props: { userId: USER_ID, clientIds: ["client-one", "client-two"], oauthClientId: client.clientId } },
    });
    await oauthApi(env).revokeGrant(grantId!, userId!);
  });

  it("T7.5 grants exactly the user-selected client, never a later unselected client", async () => {
    const userId = crypto.randomUUID();
    const now = Date.now();
    const password = "consent test password";
    await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
      .bind(userId, `${userId}@example.test`, await hashPassword(password), now, now).run();
    const selectedId = crypto.randomUUID();
    const laterId = crypto.randomUUID();
    for (const id of [selectedId, laterId]) await insertClient(env.DB, { id, user_id: userId, platform: "wechat", status: "pairing", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email: `${userId}@example.test`, password });
    const client = await createPublicClient();
    const redirect = await SELF.fetch(authorizeRequest(client.clientId, "consent-verifier", { code_challenge: await s256("consent-verifier") }), { redirect: "manual" });
    const consentId = new URL(redirect.headers.get("location")!).searchParams.get("consent_id")!;
    const headers = { cookie: `cg_session=${session.sessionId}`, "content-type": "application/json" };
    const preview = await SELF.fetch(`${ORIGIN}/_internal/consent?consent_id=${consentId}`, { headers });
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as {
      consent_id: string;
      oauth_client: { id: string; name: string; redirect_uris: string[]; created_at: number };
      selectable_clients: Array<Record<string, unknown> & { id: string }>;
      preselected_client_ids: string[];
    };
    expect(previewBody.consent_id).toBe(consentId);
    expect(previewBody.selectable_clients.map((entry) => entry.id)).toEqual(expect.arrayContaining([selectedId, laterId]));
    expect(previewBody.preselected_client_ids).toEqual([]);
    expect(previewBody.oauth_client).toEqual(expect.objectContaining({
      id: client.clientId,
      name: "T7.3 conformance client",
      redirect_uris: [REDIRECT_URI],
      created_at: expect.any(Number),
    }));
    const selectable = previewBody.selectable_clients.find((entry) => entry.id === selectedId)!;
    expect(selectable).toEqual(expect.objectContaining({
      id: selectedId,
      platform: "wechat",
      status: "pairing",
    }));
    expect(selectable).not.toHaveProperty("credential_blob");
    expect(selectable).not.toHaveProperty("key_id");
    const decision = await SELF.fetch(`${ORIGIN}/_internal/consent`, { method: "POST", headers, body: JSON.stringify({ consent_id: consentId, approved: true, client_ids: [selectedId], display_name: "  My Claude WeChat helper  " }) });
    expect(decision.status).toBe(200);
    const result = await decision.json() as {
      redirect_to: string;
      grant: { id: string; oauth_client_id: string; user_id: string; scopes: string[]; client_ids: string[]; created_at: number; revoked_at: null };
    };
    expect(new URL(result.redirect_to).searchParams.get("code")).toBeTruthy();
    expect(result.grant).toEqual(expect.objectContaining({
      oauth_client_id: client.clientId,
      user_id: userId,
      scopes: ["clients:read", "messages:read"],
      client_ids: [selectedId],
      created_at: expect.any(Number),
      revoked_at: null,
    }));
    const rows = await env.DB.prepare("SELECT client_id FROM oauth_grant_clients WHERE grant_id = ? ORDER BY client_id").bind(result.grant.id).all<{ client_id: string }>();
    expect(rows.results).toEqual([{ client_id: selectedId }]);
    const preference = await env.DB.prepare("SELECT display_name FROM oauth_client_user_preferences WHERE user_id = ? AND oauth_client_id = ?")
      .bind(userId, client.clientId).first<{ display_name: string }>();
    expect(preference).toEqual({ display_name: "My Claude WeChat helper" });
  });

  it("T7.5 rejects an administrator-only scope approved by a normal user", async () => {
    const userId = crypto.randomUUID();
    const now = Date.now();
    const password = "normal consent password";
    const email = `${userId}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
      .bind(userId, email, await hashPassword(password), now, now).run();
    const selectedId = crypto.randomUUID();
    await insertClient(env.DB, { id: selectedId, user_id: userId, platform: "wechat", status: "pairing", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
    const client = await createPublicClient();
    const redirect = await SELF.fetch(authorizeRequest(client.clientId, "admin-scope-verifier", {
      scope: "admin:metadata",
      code_challenge: await s256("admin-scope-verifier"),
    }), { redirect: "manual" });
    const consentId = new URL(redirect.headers.get("location")!).searchParams.get("consent_id")!;
    const rejected = await SELF.fetch(`${ORIGIN}/_internal/consent`, {
      method: "POST",
      headers: { cookie: `cg_session=${session.sessionId}`, "content-type": "application/json" },
      body: JSON.stringify({ consent_id: consentId, approved: true, client_ids: [selectedId] }),
    });
    expect(rejected.status).toBe(403);
    await expect(rejected.json()).resolves.toMatchObject({ error: { code: "insufficient_scope" } });
    const grants = await env.DB.prepare("SELECT id FROM oauth_grants WHERE oauth_client_id = ? AND user_id = ?").bind(client.clientId, userId).all();
    expect(grants.results).toEqual([]);
  });

  it("T15.5 never saves a personal name on denial or invalid approval", async () => {
    const userId = crypto.randomUUID(), now = Date.now(), password = "consent-name validation password", email = `${userId}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
      .bind(userId, email, await hashPassword(password), now, now).run();
    const selectedId = crypto.randomUUID();
    await insertClient(env.DB, { id: selectedId, user_id: userId, platform: "wechat", status: "pairing", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
    const client = await createPublicClient();
    const headers = { cookie: `cg_session=${session.sessionId}`, "content-type": "application/json" };
    const createConsent = async (verifier: string) => {
      const redirect = await SELF.fetch(authorizeRequest(client.clientId, verifier, { code_challenge: await s256(verifier) }), { redirect: "manual" });
      return new URL(redirect.headers.get("location")!).searchParams.get("consent_id")!;
    };
    const denied = await SELF.fetch(`${ORIGIN}/_internal/consent`, {
      method: "POST", headers, body: JSON.stringify({ consent_id: await createConsent("denied-name-verifier"), approved: false, display_name: "Do not save" }),
    });
    expect(denied.status).toBe(200);
    const invalidConsentId = await createConsent("invalid-name-verifier");
    const invalid = await SELF.fetch(`${ORIGIN}/_internal/consent`, {
      method: "POST", headers, body: JSON.stringify({ consent_id: invalidConsentId, approved: true, client_ids: [selectedId], display_name: "x".repeat(129) }),
    });
    expect(invalid.status).toBe(400);
    const beforeCorrection = await env.DB.prepare("SELECT display_name FROM oauth_client_user_preferences WHERE user_id = ? AND oauth_client_id = ?")
      .bind(userId, client.clientId).first<{ display_name: string }>();
    expect(beforeCorrection).toBeNull();
    const corrected = await SELF.fetch(`${ORIGIN}/_internal/consent`, {
      method: "POST", headers, body: JSON.stringify({ consent_id: invalidConsentId, approved: true, client_ids: [selectedId], display_name: "Saved after correction" }),
    });
    expect(corrected.status).toBe(200);
    const deniedAfterSave = await SELF.fetch(`${ORIGIN}/_internal/consent`, {
      method: "POST", headers, body: JSON.stringify({ consent_id: await createConsent("denied-after-save-verifier"), approved: false, display_name: "Do not overwrite" }),
    });
    expect(deniedAfterSave.status).toBe(200);
    const preference = await env.DB.prepare("SELECT display_name FROM oauth_client_user_preferences WHERE user_id = ? AND oauth_client_id = ?")
      .bind(userId, client.clientId).first<{ display_name: string }>();
    expect(preference).toEqual({ display_name: "Saved after correction" });
  });

  it("T15.2 never mints a zero-capability grant when the consent request has no gateway scopes", async () => {
    const userId = crypto.randomUUID(), now = Date.now(), password = "empty scope password", email = `${userId}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
      .bind(userId, email, await hashPassword(password), now, now).run();
    const selectedId = crypto.randomUUID();
    await insertClient(env.DB, { id: selectedId, user_id: userId, platform: "wechat", status: "pairing", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
    const client = await createPublicClient();
    const redirect = await SELF.fetch(authorizeRequest(client.clientId, "empty-scope-verifier", { scope: "", code_challenge: await s256("empty-scope-verifier") }), { redirect: "manual" });
    expect(redirect.status).toBe(302);
    const consentId = new URL(redirect.headers.get("location")!).searchParams.get("consent_id")!;
    const preview = await SELF.fetch(`${ORIGIN}/_internal/consent?consent_id=${consentId}`, { headers: { cookie: `cg_session=${session.sessionId}` } });
    await expect(preview.json()).resolves.toMatchObject({ requested_scopes: [] });
    const rejected = await SELF.fetch(`${ORIGIN}/_internal/consent`, {
      method: "POST", headers: { cookie: `cg_session=${session.sessionId}`, "content-type": "application/json" },
      body: JSON.stringify({ consent_id: consentId, approved: true, client_ids: [selectedId], scopes: [] }),
    });
    expect(rejected.status).toBe(400);
    await expect(rejected.json()).resolves.toMatchObject({ error: { code: "invalid_request" } });
    expect((await env.DB.prepare("SELECT id FROM oauth_grants WHERE oauth_client_id = ? AND user_id = ?").bind(client.clientId, userId).all()).results).toEqual([]);
  });

  it("T7.5 consumes one consent decision exactly once under concurrent approval", async () => {
    const userId = crypto.randomUUID();
    const now = Date.now();
    const password = "concurrent consent password";
    const email = `${userId}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
      .bind(userId, email, await hashPassword(password), now, now).run();
    const selectedId = crypto.randomUUID();
    await insertClient(env.DB, { id: selectedId, user_id: userId, platform: "wechat", status: "pairing", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
    const client = await createPublicClient();
    const redirect = await SELF.fetch(authorizeRequest(client.clientId, "concurrent-consent-verifier", { code_challenge: await s256("concurrent-consent-verifier") }), { redirect: "manual" });
    const consentId = new URL(redirect.headers.get("location")!).searchParams.get("consent_id")!;
    const makeDecision = () => SELF.fetch(`${ORIGIN}/_internal/consent`, {
      method: "POST",
      headers: { cookie: `cg_session=${session.sessionId}`, "content-type": "application/json" },
      body: JSON.stringify({ consent_id: consentId, approved: true, client_ids: [selectedId] }),
    });
    const decisions = await Promise.all([makeDecision(), makeDecision()]);
    expect(decisions.filter((response) => response.status === 200)).toHaveLength(1);
    // The second click may lose either after the per-consent terminal claim
    // (404) or before it, to the user/client replacement coordinator (429).
    // Both outcomes mint exactly one grant for this one opaque consent id.
    expect(decisions.filter((response) => [404, 429].includes(response.status))).toHaveLength(1);
    const grants = await env.DB.prepare("SELECT id FROM oauth_grants WHERE oauth_client_id = ? AND user_id = ?").bind(client.clientId, userId).all();
    expect(grants.results).toHaveLength(1);
  });

  it("T7.5's consent claim remains terminal rather than expiring like a token-exchange lease", async () => {
    const stub = env.OAUTH_CODE_EXCHANGE.get(env.OAUTH_CODE_EXCHANGE.idFromName(`pending-consent-test:${crypto.randomUUID()}`));
    expect(await stub.claimConsent()).toBe(true);
    expect(await stub.claimConsent()).toBe(false);
  });

  it("T7.5 serializes concurrent distinct consents so their selections cannot widen a grant", async () => {
    const userId = crypto.randomUUID();
    const now = Date.now();
    const password = "cross-tab consent password";
    const email = `${userId}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
      .bind(userId, email, await hashPassword(password), now, now).run();
    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();
    for (const id of [firstId, secondId]) {
      await insertClient(env.DB, { id, user_id: userId, platform: "wechat", status: "pairing", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    }
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
    const client = await createPublicClient();
    const headers = { cookie: `cg_session=${session.sessionId}`, "content-type": "application/json" };
    const createConsent = async (verifier: string) => {
      const redirect = await SELF.fetch(authorizeRequest(client.clientId, verifier, { code_challenge: await s256(verifier) }), { redirect: "manual" });
      return new URL(redirect.headers.get("location")!).searchParams.get("consent_id")!;
    };
    const [firstConsentId, secondConsentId] = await Promise.all([
      createConsent("cross-tab-first-verifier"),
      createConsent("cross-tab-second-verifier"),
    ]);
    const decide = (consentId: string, clientIds: string[]) => SELF.fetch(`${ORIGIN}/_internal/consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ consent_id: consentId, approved: true, client_ids: clientIds }),
    });
    const initial = await Promise.all([
      decide(firstConsentId, [firstId]),
      decide(secondConsentId, [secondId]),
    ]);
    expect(initial.filter((response) => response.status === 200)).toHaveLength(1);
    expect(initial.filter((response) => response.status === 429)).toHaveLength(1);
    const retryIndex = initial.findIndex((response) => response.status === 429);
    const retry = await decide(
      retryIndex === 0 ? firstConsentId : secondConsentId,
      retryIndex === 0 ? [firstId] : [secondId],
    );
    expect(retry.status).toBe(200);
    const finalDecision = await retry.json() as { grant: { id: string } };

    const activeGrants = await env.DB.prepare(
      "SELECT id FROM oauth_grants WHERE oauth_client_id = ? AND user_id = ? AND revoked_at IS NULL",
    ).bind(client.clientId, userId).all<{ id: string }>();
    expect(activeGrants.results).toEqual([{ id: finalDecision.grant.id }]);
    const activeClientIds = await env.DB.prepare(
      "SELECT client_id FROM oauth_grant_clients WHERE grant_id = ? ORDER BY client_id",
    ).bind(finalDecision.grant.id).all<{ client_id: string }>();
    const finalSelection = retryIndex === 0 ? firstId : secondId;
    expect(activeClientIds.results).toEqual([{ client_id: finalSelection }]);
    const providerGrants = await oauthApi(env).listUserGrants(userId, { limit: 100 });
    expect(providerGrants.items.filter((grant) => grant.clientId === client.clientId)).toHaveLength(1);
  });

  it("T7.5 re-consent replaces rather than widens a client-granular grant", async () => {
    const userId = crypto.randomUUID();
    const now = Date.now();
    const password = "reconsent password";
    const email = `${userId}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
      .bind(userId, email, await hashPassword(password), now, now).run();
    const firstId = crypto.randomUUID();
    const addedId = crypto.randomUUID();
    const untouchedId = crypto.randomUUID();
    for (const id of [firstId, addedId, untouchedId]) await insertClient(env.DB, { id, user_id: userId, platform: "wechat", status: "pairing", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
    const client = await createPublicClient();
    const headers = { cookie: `cg_session=${session.sessionId}`, "content-type": "application/json" };
    const approve = async (verifier: string, clientIds: string[], displayName?: string) => {
      const redirect = await SELF.fetch(authorizeRequest(client.clientId, verifier, { code_challenge: await s256(verifier) }), { redirect: "manual" });
      const consentId = new URL(redirect.headers.get("location")!).searchParams.get("consent_id")!;
      const decision = await SELF.fetch(`${ORIGIN}/_internal/consent`, {
        method: "POST", headers, body: JSON.stringify({ consent_id: consentId, approved: true, client_ids: clientIds, ...(displayName === undefined ? {} : { display_name: displayName }) }),
      });
      expect(decision.status).toBe(200);
      return (await decision.json()) as { grant: { id: string } };
    };
    const first = await approve("first-grant-verifier", [firstId], "Existing personal name");
    const previewRedirect = await SELF.fetch(authorizeRequest(client.clientId, "preview-replacement-verifier", { code_challenge: await s256("preview-replacement-verifier") }), { redirect: "manual" });
    const previewConsentId = new URL(previewRedirect.headers.get("location")!).searchParams.get("consent_id")!;
    const preview = await SELF.fetch(`${ORIGIN}/_internal/consent?consent_id=${previewConsentId}`, { headers });
    expect(preview.status).toBe(200);
    const previewBody = await preview.json() as { preselected_client_ids: string[]; owner_display_name: string | null };
    expect(previewBody.preselected_client_ids).toEqual([firstId]);
    expect(previewBody.owner_display_name).toBe("Existing personal name");
    // The second request is a preview only. Its opaque id is never approved;
    // create the actual replacement below so the terminal-id rule is also
    // exercised on a fresh request.
    const replacement = await approve("replacement-grant-verifier", [addedId]);
    const rows = await env.DB.prepare("SELECT id, revoked_at FROM oauth_grants WHERE oauth_client_id = ? AND user_id = ? ORDER BY created_at, id")
      .bind(client.clientId, userId).all<{ id: string; revoked_at: number | null }>();
    expect(rows.results).toEqual(expect.arrayContaining([
      { id: first.grant.id, revoked_at: expect.any(Number) },
      { id: replacement.grant.id, revoked_at: null },
    ]));
    const selected = await env.DB.prepare("SELECT client_id FROM oauth_grant_clients WHERE grant_id = ?").bind(replacement.grant.id).all<{ client_id: string }>();
    expect(selected.results).toEqual([{ client_id: addedId }]);
    const preference = await env.DB.prepare("SELECT display_name FROM oauth_client_user_preferences WHERE user_id = ? AND oauth_client_id = ?")
      .bind(userId, client.clientId).first<{ display_name: string }>();
    expect(preference).toEqual({ display_name: "Existing personal name" });
  });

  it("T7.5 renders every owned client rather than silently dropping the 101st", async () => {
    const userId = crypto.randomUUID();
    const now = Date.now();
    const password = "many-client consent password";
    const email = `${userId}@example.test`;
    await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
      .bind(userId, email, await hashPassword(password), now, now).run();
    const clientIds = Array.from({ length: 101 }, () => crypto.randomUUID());
    for (const id of clientIds) await insertClient(env.DB, { id, user_id: userId, platform: "wechat", status: "pairing", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
    const client = await createPublicClient();
    const redirect = await SELF.fetch(authorizeRequest(client.clientId, "many-clients-verifier", { code_challenge: await s256("many-clients-verifier") }), { redirect: "manual" });
    const consentId = new URL(redirect.headers.get("location")!).searchParams.get("consent_id")!;
    const preview = await SELF.fetch(`${ORIGIN}/_internal/consent?consent_id=${consentId}`, { headers: { cookie: `cg_session=${session.sessionId}` } });
    expect(preview.status).toBe(200);
    const body = await preview.json() as { selectable_clients: Array<{ id: string }> };
    expect(body.selectable_clients).toHaveLength(101);
    expect(body.selectable_clients.map((entry) => entry.id)).toEqual(expect.arrayContaining(clientIds));
  });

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
    const registered = await registration.json() as { client_id: string };
    const clientRecord = (await env.OAUTH_KV.list({ prefix: `client:${registered.client_id}` }))
      .keys.find((key) => key.name === `client:${registered.client_id}`);
    expect(clientRecord).toBeDefined();
    expect(clientRecord!.expiration).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1_000) + 90 * 24 * 60 * 60 - 2);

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
    const [, providerGrantId] = token.access_token.split(":");
    expect((await env.OAUTH_KV.list({ prefix: `token:${USER_ID}:${providerGrantId}:` })).keys).toHaveLength(1);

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

  it("uses a real opaque token to audit a content read before returning its page", async () => {
    const client = await createPublicClient();
    const { code, verifier, grantId } = await issueAuthorizationCode(client.clientId);
    const tokenResponse = await exchangeCode(client.clientId, code, verifier);
    expect(tokenResponse.status).toBe(200);
    const { access_token } = await tokenResponse.json() as { access_token: string };
    const now = Date.now();
    const conversationId = crypto.randomUUID();

    await insertUser(env.DB, { id: USER_ID, email: `${USER_ID}@example.test`, is_admin: 0, created_at: now, updated_at: now });
    await insertClient(env.DB, {
      id: "client-one", user_id: USER_ID, platform: "wechat", status: "connected", label: null,
      credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null,
      get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0,
      last_error_code: null, health_updated_at: null, created_at: now, updated_at: now,
    });
    await insertConversation(env.DB, {
      id: conversationId, client_id: "client-one", type: "direct", external_id: `oauth-${conversationId}`,
      reply_to_user_id: null, context_token: null, display_name: null, participants: "[]", created_at: now, updated_at: now,
    });
    await insertMessage(env.DB, {
      id: crypto.randomUUID(), conversation_id: conversationId, client_id: "client-one", direction: "inbound",
      content_type: "text", body: "audited", attachment_id: null, caption: null, external_id: "oauth-message",
      idempotency_key: null, sent_at: now, status: "delivered", created_at: now,
    });
    await insertMessage(env.DB, {
      id: crypto.randomUUID(), conversation_id: conversationId, client_id: "client-one", direction: "inbound",
      content_type: "text", body: "older", attachment_id: null, caption: null, external_id: "oauth-message-older",
      idempotency_key: null, sent_at: now - 1, status: "delivered", created_at: now,
    });
    const attachmentId = crypto.randomUUID();
    const attachmentBytes = new Uint8Array([1, 2, 3, 4]);
    const r2Key = `client-one/${attachmentId}`;
    await env.MEDIA.put(r2Key, attachmentBytes, { httpMetadata: { contentType: "image/png" } });
    await insertAttachment(env.DB, {
      id: attachmentId, client_id: "client-one", r2_key: r2Key, content_type: "image/png", size_bytes: attachmentBytes.byteLength,
      platform_ref_blob: new Uint8Array([5]).buffer, key_id: "v1", created_at: now,
    });
    await insertOAuthClient(env.DB, { id: client.clientId, name: "T7.6 reader", redirect_uris: JSON.stringify([REDIRECT_URI]), created_at: now });
    await insertOAuthGrant(env.DB, {
      id: grantId, oauth_client_id: client.clientId, user_id: USER_ID, session_version: 1, scopes: JSON.stringify(["clients:read", "messages:read"]), created_at: now, revoked_at: null,
    });

    expect(await oauthApi(env).unwrapToken(access_token)).toMatchObject({
      userId: USER_ID,
      grant: { clientId: client.clientId, props: { oauthClientId: client.clientId, userId: USER_ID, grantId } },
    });

    const response = await SELF.fetch(`${ORIGIN}/v1/conversations/${conversationId}/messages?limit=1`, {
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(response.status).toBe(200);
    const page = await response.json() as { data: unknown[]; has_more: boolean; next_cursor: string | null };
    expect(page.data).toHaveLength(1);
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).not.toBeNull();
    const attachmentResponse = await SELF.fetch(`${ORIGIN}/v1/attachments/${attachmentId}`, {
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(attachmentResponse.status).toBe(200);
    expect(new Uint8Array(await attachmentResponse.arrayBuffer())).toEqual(attachmentBytes);
    const rows = await env.DB.prepare(
      "SELECT actor_type, actor_id, grant_id, action, target_user_id, target_client_id, conversation_id, message_count FROM audit_log WHERE grant_id = ? ORDER BY action",
    ).bind(grantId).all();
    expect(rows.results).toEqual([
      {
        actor_type: "oauth_client", actor_id: client.clientId, grant_id: grantId,
        action: "messages:read.download_attachment", target_user_id: USER_ID, target_client_id: "client-one",
        conversation_id: null, message_count: null,
      },
      {
        actor_type: "oauth_client", actor_id: client.clientId, grant_id: grantId,
        action: "messages:read.list_messages", target_user_id: USER_ID, target_client_id: "client-one",
        conversation_id: conversationId, message_count: 1,
      },
    ]);

    // The audit write is part of the protected read's transaction boundary:
    // a store failure returns an error rather than the next page of content.
    await env.DB.prepare("DROP TABLE audit_log").run();
    const failedAudit = await SELF.fetch(`${ORIGIN}/v1/conversations/${conversationId}/messages?limit=1`, {
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(failedAudit.status).toBe(500);
    expect(await failedAudit.json()).toMatchObject({ error: { code: "internal_error" } });

    // T14.2: a reset/consent interleaving may still mint a provider token,
    // but an old security epoch cannot pass the D1 boundary. The same check
    // also covers an already-minted token when an account is disabled.
    await env.DB.prepare("UPDATE users SET session_version = session_version + 1 WHERE id = ?").bind(USER_ID).run();
    const resetDenied = await SELF.fetch(`${ORIGIN}/v1/conversations/${conversationId}/messages?limit=1`, {
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(resetDenied.status).toBe(401);
    await expect(resetDenied.json()).resolves.toMatchObject({ error: { code: "unauthenticated" } });
    await env.DB.prepare("UPDATE users SET disabled = 1 WHERE id = ?").bind(USER_ID).run();
    const disabled = await SELF.fetch(`${ORIGIN}/v1/conversations/${conversationId}/messages?limit=1`, {
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(disabled.status).toBe(401);
  });
});
