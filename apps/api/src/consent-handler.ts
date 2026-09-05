// T7.5 — the consent bridge is deliberately application-owned. The OAuth
// provider validates protocol inputs and mints/revokes protocol grants; this
// module binds that approval to a human user, an explicit set of gateway
// clients, and the D1 grant mirror that API authorization can inspect.
import { listClientsForUser, type ClientRow } from "@chat-gateway/core";
import { ALL_SCOPES, type Scope } from "@chat-gateway/contracts/auth";
import { normalizeOptionalClientLabel } from "@chat-gateway/contracts/ui-management";
import type { components } from "@chat-gateway/contracts/openapi-types";
import { buildApiError } from "@chat-gateway/core/errors";
import { deletePendingConsent, getPendingConsent } from "./consent-store.js";
import { oauthApi } from "./oauth-provider.js";
import { jsonError, resolveSessionOwner } from "./router.js";

const CLIENT_PAGE_SIZE = 100;

function error(
  code: "unauthenticated" | "not_found" | "invalid_request" | "insufficient_scope",
  options: Parameters<typeof buildApiError>[1] = {},
): Response {
  const built = buildApiError(code, options);
  return jsonError(built.status, built.body);
}

function isScope(value: unknown): value is Scope {
  return typeof value === "string" && (ALL_SCOPES as readonly string[]).includes(value);
}

/** The consent screen is intentionally not paginated: a person must be able
 * to make a deliberate decision about every one of their clients, rather
 * than silently omitting the 101st one. Stable repository pagination avoids
 * SQLite's parameter limit and stays correct when multiple rows share a
 * creation timestamp. */
async function listAllClientsForUser(db: D1Database, userId: string): Promise<ClientRow[]> {
  const clients: ClientRow[] = [];
  let after: { afterCreatedAt: number; afterId: string } | undefined;
  while (true) {
    const page = await listClientsForUser(db, userId, { ...after, limit: CLIENT_PAGE_SIZE });
    clients.push(...page);
    const last = page.at(-1);
    if (page.length < CLIENT_PAGE_SIZE || !last) return clients;
    after = { afterCreatedAt: last.created_at, afterId: last.id };
  }
}

/** Consent must enumerate every owned client, including a dormant historic
 * row whose per-client DO has never needed to wake in this isolate. A choice
 * needs identity/status only, so do not fan out one live health RPC per
 * checkbox (which would both leak unrelated state and exhaust Worker
 * subrequest limits for a large account). */
function buildSelectableClients(rows: readonly ClientRow[]): components["schemas"]["ConsentClient"][] {
  return rows.map((row) => ({
    id: row.id,
    label: row.label,
    platform: row.platform as components["schemas"]["ConsentClient"]["platform"],
    status: row.status,
  }));
}

async function isAdmin(db: D1Database, userId: string): Promise<boolean> {
  const user = await db.prepare("SELECT is_admin FROM users WHERE id = ?").bind(userId).first<{ is_admin: 0 | 1 }>();
  return user?.is_admin === 1;
}

async function revokeExistingProviderGrants(userId: string, clientId: string, env: Env): Promise<void> {
  const api = oauthApi(env);
  const grantIds: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listUserGrants(userId, { cursor, limit: 100 });
    grantIds.push(...page.items.filter((grant) => grant.clientId === clientId).map((grant) => grant.id));
    cursor = page.cursor;
  } while (cursor);
  // The provider's convenience auto-revocation deliberately swallows every
  // failure. Re-consent cannot claim the D1 mirror is revoked unless these
  // actual KV revocations all complete, so await them explicitly instead.
  await Promise.all(grantIds.map((grantId) => api.revokeGrant(grantId, userId)));
}

/** `userId` is private and a client ID may be a URL, so never use either raw
 * in Durable Object diagnostic identity. The digest still makes every
 * user+OAuth-client replacement sequence share exactly one coordinator. */
async function grantReplacementStub(env: Env, userId: string, clientId: string) {
  const input = new TextEncoder().encode(`${userId}\u0000${clientId}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  const name = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return env.OAUTH_CODE_EXCHANGE.getByName(`grant-replacement:${name}`);
}

function normalizedConsentDisplayName(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value !== null && typeof value !== "string") throw new TypeError("display_name must be a string or null");
  return normalizeOptionalClientLabel(value ?? undefined);
}

async function handleConsentDecision(
  body: { consent_id: string; approved: boolean; client_ids?: unknown; scopes?: unknown; display_name?: unknown },
  userId: string,
  sessionVersion: number,
  env: Env,
  displayName: string | null | undefined,
): Promise<Response> {
  const pending = await getPendingConsent(env.OAUTH_KV, body.consent_id);
  if (!pending) return error("not_found");
  const parsed = await oauthApi(env).parseAuthRequest(new Request(pending.requestUrl));

  if (!body.approved) {
    await deletePendingConsent(env.OAUTH_KV, body.consent_id);
    const redirect = new URL(parsed.redirectUri);
    redirect.searchParams.set("error", "access_denied");
    if (parsed.state) redirect.searchParams.set("state", parsed.state);
    if (parsed.issuer) redirect.searchParams.set("iss", parsed.issuer);
    const result: components["schemas"]["ConsentResult"] = { redirect_to: redirect.toString() };
    return Response.json(result);
  }

  if (
    !Array.isArray(body.client_ids) ||
    body.client_ids.length === 0 ||
    !body.client_ids.every((id): id is string => typeof id === "string")
  ) {
    return error("invalid_request", { message: "approval requires one or more client_ids" });
  }
  const selectedClientIds = [...new Set(body.client_ids)];
  const ownedClients = await listAllClientsForUser(env.DB, userId);
  const ownedIds = new Set(ownedClients.map((row) => row.id));
  if (selectedClientIds.some((id) => !ownedIds.has(id))) return error("not_found");

  const requestedScopes = new Set(pending.requestedScopes);
  const requested = body.scopes === undefined ? pending.requestedScopes : body.scopes;
  if (!Array.isArray(requested) || !requested.every((scope) => isScope(scope) && requestedScopes.has(scope))) {
    return error("invalid_request", { message: "scopes must be requested OAuth scopes" });
  }
  const scopes = requested as Scope[];
  if (scopes.length === 0) {
    return error("invalid_request", { message: "approval requires one or more requested OAuth scopes" });
  }
  if (scopes.some((scope) => scope.startsWith("admin:")) && !(await isAdmin(env.DB, userId))) {
    // A session proves who is approving, not that the session holder may
    // delegate cross-user admin access. The admin-only scope boundary is
    // enforced at consent time as well as later per-route authorization.
    return error("insufficient_scope", { message: "Only an administrator may grant admin scopes." });
  }
  const client = await oauthApi(env).lookupClient(parsed.clientId);
  if (!client) return error("not_found");
  // `client_name` is optional in OAuth dynamic registration; our wire schema
  // requires a displayable name, so use the already-validated public client
  // id as the deterministic fallback rather than emitting an invalid DTO.
  const clientName = client.clientName ?? parsed.clientId;
  const oauthClientCreatedAt = client.registrationDate === undefined
    ? pending.createdAt
    : client.registrationDate * 1_000;
  const grantId = crypto.randomUUID();
  // Do this before creating a replacement code. If a backend failure leaves
  // a partial revoke, the pending consent is terminally claimed and the user
  // restarts authorization; we never falsely report a revoked D1 grant while
  // its provider token can still be used.
  await revokeExistingProviderGrants(userId, parsed.clientId, env);
  const completed = await oauthApi(env).completeAuthorization({
    request: parsed,
    userId,
    metadata: { clientName },
    scope: scopes,
    props: { grantId, userId, sessionVersion, oauthClientId: parsed.clientId, clientIds: selectedClientIds },
    revokeExistingGrants: false,
  });
  const now = Date.now();
  await env.DB.batch([
    // workers-oauth-provider revokes its previous KV grant as part of the
    // successful completion. Keep our queryable D1 mirror in lockstep.
    env.DB.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE oauth_client_id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(now, parsed.clientId, userId),
    env.DB.prepare("INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
      .bind(parsed.clientId, clientName, JSON.stringify(client.redirectUris), oauthClientCreatedAt),
    env.DB.prepare("INSERT INTO oauth_grants (id, oauth_client_id, user_id, session_version, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(grantId, parsed.clientId, userId, sessionVersion, JSON.stringify(scopes), now),
    ...selectedClientIds.map((id) => env.DB.prepare("INSERT INTO oauth_grant_clients (grant_id, client_id) VALUES (?, ?)").bind(grantId, id)),
    ...(displayName === undefined ? [] : displayName === null
      ? [env.DB.prepare("DELETE FROM oauth_client_user_preferences WHERE user_id = ? AND oauth_client_id = ?").bind(userId, parsed.clientId)]
      : [env.DB.prepare(
        `INSERT INTO oauth_client_user_preferences (user_id, oauth_client_id, display_name, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, oauth_client_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at`,
      ).bind(userId, parsed.clientId, displayName, now)]),
  ]);
  await deletePendingConsent(env.OAUTH_KV, body.consent_id);
  const result: components["schemas"]["ConsentResult"] = {
    redirect_to: completed.redirectTo,
    grant: {
      id: grantId,
      oauth_client_id: parsed.clientId,
      user_id: userId,
      scopes,
      client_ids: selectedClientIds,
      created_at: now,
      revoked_at: null,
    },
  };
  return Response.json(result);
}

export async function handleConsentInternal(request: Request, env: Env): Promise<Response> {
  const session = await resolveSessionOwner(request, env);
  if (session instanceof Response) return session;
  if (!session) return error("unauthenticated");

  if (request.method === "GET") {
    const consentId = new URL(request.url).searchParams.get("consent_id");
    if (!consentId) return error("invalid_request", { message: "consent_id is required" });
    const pending = await getPendingConsent(env.OAUTH_KV, consentId);
    if (!pending) return error("not_found");
    const client = await oauthApi(env).lookupClient(pending.clientId);
    if (!client) return error("not_found");
    const clientName = client.clientName ?? pending.clientId;
    const [clients, currentGrantClients, mirroredClient] = await Promise.all([
      listAllClientsForUser(env.DB, session.userId),
      env.DB.prepare(
        `SELECT oauth_grant_clients.client_id
         FROM oauth_grants
         JOIN oauth_grant_clients ON oauth_grant_clients.grant_id = oauth_grants.id
         WHERE oauth_grants.oauth_client_id = ? AND oauth_grants.user_id = ? AND oauth_grants.revoked_at IS NULL`,
      ).bind(pending.clientId, session.userId).all<{ client_id: string }>(),
      env.DB.prepare(
        `SELECT oauth_clients.created_at, oauth_client_user_preferences.display_name
           FROM oauth_clients
           LEFT JOIN oauth_client_user_preferences
             ON oauth_client_user_preferences.oauth_client_id = oauth_clients.id
            AND oauth_client_user_preferences.user_id = ?
          WHERE oauth_clients.id = ?`,
      ).bind(session.userId, pending.clientId).first<{ created_at: number; display_name: string | null }>(),
    ]);
    const selectableClients = buildSelectableClients(clients);
    const oauthClientCreatedAt = mirroredClient?.created_at ?? (client.registrationDate === undefined
      ? pending.createdAt
      : client.registrationDate * 1_000);
    const result: components["schemas"]["ConsentRequest"] = {
      consent_id: consentId,
      // Dynamic-registration clients live in the provider's KV. Prefer its
      // registration timestamp; once this application's D1 mirror exists,
      // return that exact persisted value on every later re-consent.
      oauth_client: {
        id: client.clientId,
        name: clientName,
        redirect_uris: client.redirectUris,
        created_at: oauthClientCreatedAt,
      },
      requested_scopes: pending.requestedScopes.filter(isScope),
      selectable_clients: selectableClients,
      preselected_client_ids: currentGrantClients.results.map((row) => row.client_id),
      owner_display_name: mirroredClient?.display_name ?? null,
    };
    return Response.json(result);
  }

  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  let body: { consent_id?: unknown; approved?: unknown; client_ids?: unknown; scopes?: unknown; display_name?: unknown };
  try {
    body = await request.json();
  } catch {
    return error("invalid_request", { message: "request body must be JSON" });
  }
  if (typeof body.consent_id !== "string" || typeof body.approved !== "boolean") {
    return error("invalid_request", { message: "consent_id and approved are required" });
  }
  let displayName: string | null | undefined;
  if (body.approved) {
    try { displayName = normalizedConsentDisplayName(body.display_name); } catch {
      return error("invalid_request", { message: "display_name must be blank or 1–128 Unicode scalar values" });
    }
  }

  // KV has no compare-and-set. A terminal claim in the per-consent DO is
  // written before provider/D1 work, so competing or delayed retries cannot
  // mint another code/grant after a short mutex lease happens to expire.
  const pending = await getPendingConsent(env.OAUTH_KV, body.consent_id);
  if (!pending) return error("not_found");
  // This parse reuses the provider's original redirect/client validation
  // solely to choose a per-user/per-client coordinator. It happens before
  // consuming the consent id, so a transient busy response remains retryable.
  const parsed = await oauthApi(env).parseAuthRequest(new Request(pending.requestUrl));
  const replacement = await grantReplacementStub(env, session.userId, parsed.clientId);
  const replacementLease = await replacement.acquireGrantReplacement();
  if (!replacementLease.acquired) {
    const retryAfterSeconds = Math.max(1, Math.ceil(replacementLease.retryAfterMs / 1_000));
    const built = buildApiError("rate_limited", {
      message: "Another authorization decision for this application is in progress. Please retry shortly.",
      details: { retry_after_ms: replacementLease.retryAfterMs },
    });
    return jsonError(built.status, built.body, { "retry-after": String(retryAfterSeconds) });
  }
  const stub = env.OAUTH_CODE_EXCHANGE.getByName(`pending-consent:${body.consent_id}`);
  try {
    if (!await stub.claimConsent()) return error("not_found", { message: "This consent request has already been decided." });
    return handleConsentDecision(
      body as { consent_id: string; approved: boolean; client_ids?: unknown; scopes?: unknown; display_name?: unknown },
      session.userId,
      session.sessionVersion,
      env,
      displayName,
    );
  } finally {
    await replacement.release(replacementLease.id);
  }
}
