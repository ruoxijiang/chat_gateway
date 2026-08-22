import { listClientsForUser } from "@chat-gateway/core";
import { ALL_SCOPES, type Scope } from "@chat-gateway/contracts/auth";
import { buildApiError } from "@chat-gateway/core/errors";
import { deletePendingConsent, getPendingConsent } from "./consent-store.js";
import { oauthApi } from "./oauth-provider.js";
import { jsonError, resolveSessionOwner } from "./router.js";

function error(code: "unauthenticated" | "not_found" | "invalid_request", options: Parameters<typeof buildApiError>[1] = {}) {
  const built = buildApiError(code, options);
  return jsonError(built.status, built.body);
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
    const clients = await listClientsForUser(env.DB, session.userId, { limit: 101 });
    return Response.json({
      consent_id: consentId,
      oauth_client: { id: client.clientId, name: client.clientName, redirect_uris: client.redirectUris },
      requested_scopes: pending.requestedScopes,
      // Deliberately a safe projection, never a raw D1 clients row.
      selectable_clients: clients.slice(0, 100).map((row) => ({ id: row.id, label: row.label, platform: row.platform, status: row.status })),
    });
  }

  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  let body: { consent_id?: unknown; approved?: unknown; client_ids?: unknown; scopes?: unknown };
  try { body = await request.json(); } catch { return error("invalid_request", { message: "request body must be JSON" }); }
  if (typeof body.consent_id !== "string" || typeof body.approved !== "boolean") return error("invalid_request", { message: "consent_id and approved are required" });
  const pending = await getPendingConsent(env.OAUTH_KV, body.consent_id);
  if (!pending) return error("not_found");
  const parsed = await oauthApi(env).parseAuthRequest(new Request(pending.requestUrl));
  if (!body.approved) {
    await deletePendingConsent(env.OAUTH_KV, body.consent_id);
    const redirect = new URL(parsed.redirectUri);
    redirect.searchParams.set("error", "access_denied");
    if (parsed.state) redirect.searchParams.set("state", parsed.state);
    if (parsed.issuer) redirect.searchParams.set("iss", parsed.issuer);
    return Response.json({ redirect_to: redirect.toString() });
  }
  if (!Array.isArray(body.client_ids) || body.client_ids.length === 0 || !body.client_ids.every((id): id is string => typeof id === "string")) return error("invalid_request", { message: "approval requires one or more client_ids" });
  const owned = await listClientsForUser(env.DB, session.userId, { limit: 101 });
  const ownedIds = new Set(owned.map((row) => row.id));
  if (body.client_ids.some((id) => !ownedIds.has(id))) return error("not_found");
  const requested = new Set(pending.requestedScopes);
  const scopes = (body.scopes === undefined ? pending.requestedScopes : body.scopes) as unknown;
  if (!Array.isArray(scopes) || !scopes.every((scope): scope is Scope => typeof scope === "string" && (ALL_SCOPES as readonly string[]).includes(scope) && requested.has(scope))) return error("invalid_request", { message: "scopes must be requested OAuth scopes" });
  const grantId = crypto.randomUUID();
  const client = await oauthApi(env).lookupClient(parsed.clientId);
  if (!client) return error("not_found");
  const completed = await oauthApi(env).completeAuthorization({ request: parsed, userId: session.userId, metadata: { clientName: client.clientName }, scope: scopes, props: { grantId, userId: session.userId, clientIds: [...new Set(body.client_ids)] } });
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)").bind(parsed.clientId, client.clientName, JSON.stringify(client.redirectUris), now),
    env.DB.prepare("INSERT INTO oauth_grants (id, oauth_client_id, user_id, scopes, created_at) VALUES (?, ?, ?, ?, ?)").bind(grantId, parsed.clientId, session.userId, JSON.stringify(scopes), now),
    ...[...new Set(body.client_ids)].map((id) => env.DB.prepare("INSERT INTO oauth_grant_clients (grant_id, client_id) VALUES (?, ?)").bind(grantId, id)),
  ]);
  await deletePendingConsent(env.OAUTH_KV, body.consent_id);
  return Response.json({ redirect_to: completed.redirectTo, grant: { id: grantId, client_ids: body.client_ids, scopes } });
}
