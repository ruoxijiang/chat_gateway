// T14.3 private management routes. They are reached only via the UI service
// binding, but still authenticate the shared session, verify CSRF on every
// mutation, and derive administrator authority from D1 on every request.
import {
  createManagedUser, deactivateManagedUser, reactivateManagedUser,
  resetManagedUserPassword,
} from "@chat-gateway/core/auth";
import { INLINE_ATTACHMENT_CONTENT_TYPES, normalizeOptionalClientLabel, PRIVATE_ATTACHMENT_HEADERS } from "@chat-gateway/contracts/ui-management";
import { buildApiError } from "@chat-gateway/core";
import { clientSessionStub, jsonError, resolveSessionOwner } from "./router.js";
import { requireUiCsrf } from "./ui-csrf.js";

async function session(request: Request, env: Env) {
  const resolved = await resolveSessionOwner(request, env);
  if (resolved instanceof Response) return resolved;
  if (!resolved) return jsonError(401, buildApiError("unauthenticated", {}).body);
  return resolved;
}

async function admin(request: Request, env: Env) {
  const resolved = await session(request, env);
  if (resolved instanceof Response) return resolved;
  const row = await env.DB.prepare("SELECT is_admin, disabled FROM users WHERE id = ?").bind(resolved.userId)
    .first<{ is_admin: 0 | 1; disabled: 0 | 1 }>();
  if (!row || row.is_admin !== 1 || row.disabled !== 0) return jsonError(403, buildApiError("insufficient_scope", {}).body);
  return resolved;
}

function mutationAllowed(request: Request): Response | null {
  return requireUiCsrf(request);
}

export async function handleUiManagement(request: Request, env: Env, path: string): Promise<Response> {
  if (path === "/_internal/ui/me" && request.method === "GET") {
    const resolved = await session(request, env);
    if (resolved instanceof Response) return resolved;
    const user = await env.DB.prepare("SELECT email, is_admin FROM users WHERE id = ?").bind(resolved.userId).first<{ email: string; is_admin: 0 | 1 }>();
    return user ? Response.json({ email: user.email, isAdmin: user.is_admin === 1 }) : jsonError(401, buildApiError("unauthenticated", {}).body);
  }
  if (path === "/_internal/ui/users" && request.method === "GET") {
    const actor = await admin(request, env); if (actor instanceof Response) return actor;
    const users = await env.DB.prepare("SELECT id, email, disabled, created_at, updated_at FROM users WHERE is_admin = 0 ORDER BY created_at, id").all();
    return Response.json(users.results.map((row: any) => ({ id: row.id, email: row.email, disabled: row.disabled === 1, createdAt: row.created_at, updatedAt: row.updated_at })));
  }
  if (path === "/_internal/ui/users" && request.method === "POST") {
    const csrf = mutationAllowed(request); if (csrf) return csrf;
    const actor = await admin(request, env); if (actor instanceof Response) return actor;
    let body: { email?: unknown; initialPassword?: unknown }; try { body = await request.json(); } catch { return jsonError(400, buildApiError("invalid_request", {}).body); }
    if (typeof body.email !== "string" || typeof body.initialPassword !== "string") return jsonError(400, buildApiError("invalid_request", {}).body);
    const created = await createManagedUser(env.DB, actor.userId, body.email, body.initialPassword);
    return created ? Response.json(created, { status: 201 }) : jsonError(400, buildApiError("invalid_request", {}).body);
  }
  if (path === "/_internal/ui/mcp-grants" && request.method === "GET") {
    const owner = await session(request, env); if (owner instanceof Response) return owner;
    const grants = await env.DB.prepare(
      `SELECT oauth_grants.id, oauth_grants.scopes, oauth_grants.created_at,
              oauth_clients.id AS application_id, oauth_clients.name AS application_name,
              oauth_client_user_preferences.display_name AS display_name
         FROM oauth_grants JOIN oauth_clients ON oauth_clients.id = oauth_grants.oauth_client_id
         LEFT JOIN oauth_client_user_preferences
           ON oauth_client_user_preferences.user_id = oauth_grants.user_id
          AND oauth_client_user_preferences.oauth_client_id = oauth_grants.oauth_client_id
        WHERE oauth_grants.user_id = ? AND oauth_grants.revoked_at IS NULL
        ORDER BY oauth_grants.created_at DESC, oauth_grants.id DESC`,
    ).bind(owner.userId).all<{ id: string; scopes: string; created_at: number; application_id: string; application_name: string; display_name: string | null }>();
    const clientRows = await env.DB.prepare(
      `SELECT oauth_grant_clients.grant_id, clients.id, clients.label, clients.platform
         FROM oauth_grant_clients
         JOIN oauth_grants ON oauth_grants.id = oauth_grant_clients.grant_id
         JOIN clients ON clients.id = oauth_grant_clients.client_id
        WHERE oauth_grants.user_id = ? AND oauth_grants.revoked_at IS NULL AND clients.user_id = ?`,
    ).bind(owner.userId, owner.userId).all<{ grant_id: string; id: string; label: string | null; platform: string }>();
    return Response.json(grants.results.map((grant) => {
      const clients = clientRows.results.filter((row) => row.grant_id === grant.id).map(({ id, label, platform }) => ({ id, label, platform }));
      return { grantId: grant.id, application: { id: grant.application_id, name: grant.application_name, displayName: grant.display_name }, scopes: JSON.parse(grant.scopes), clientIds: clients.map((client) => client.id), clients, createdAt: grant.created_at };
    }));
  }
  const displayNameMatch = /^\/_internal\/ui\/mcp-grants\/([^/]+)\/display-name$/.exec(path);
  if (displayNameMatch && request.method === "PATCH") {
    const csrf = mutationAllowed(request); if (csrf) return csrf;
    const owner = await session(request, env); if (owner instanceof Response) return owner;
    let body: { displayName?: unknown };
    try { body = await request.json(); } catch { return jsonError(400, buildApiError("invalid_request", {}).body); }
    if (typeof body.displayName !== "string" && body.displayName !== null) return jsonError(400, buildApiError("invalid_request", {}).body);
    const grantId = decodeURIComponent(displayNameMatch[1]!);
    const grant = await env.DB.prepare("SELECT oauth_client_id FROM oauth_grants WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(grantId, owner.userId).first<{ oauth_client_id: string }>();
    if (!grant) return jsonError(404, buildApiError("not_found", {}).body);
    let displayName: string | null;
    try { displayName = normalizeOptionalClientLabel(body.displayName ?? undefined); } catch {
      return jsonError(400, buildApiError("invalid_request", { message: "displayName must be blank or 1–128 Unicode scalar values" }).body);
    }
    if (displayName === null) {
      await env.DB.prepare("DELETE FROM oauth_client_user_preferences WHERE user_id = ? AND oauth_client_id = ?").bind(owner.userId, grant.oauth_client_id).run();
    } else {
      await env.DB.prepare(
        `INSERT INTO oauth_client_user_preferences (user_id, oauth_client_id, display_name, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, oauth_client_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at`,
      ).bind(owner.userId, grant.oauth_client_id, displayName, Date.now()).run();
    }
    return Response.json({ displayName });
  }
  const grantMatch = /^\/_internal\/ui\/mcp-grants\/([^/]+)$/.exec(path);
  if (grantMatch && request.method === "DELETE") {
    const csrf = mutationAllowed(request); if (csrf) return csrf;
    const owner = await session(request, env); if (owner instanceof Response) return owner;
    const grantId = decodeURIComponent(grantMatch[1]!);
    const grant = await env.DB.prepare("SELECT id FROM oauth_grants WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(grantId, owner.userId).first<{ id: string }>();
    if (!grant) return jsonError(404, buildApiError("not_found", {}).body);
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND user_id = ?").bind(now, grantId, owner.userId),
      env.DB.prepare("INSERT OR IGNORE INTO oauth_revocation_jobs (grant_id, reason, requested_at, attempts, next_attempt_at, completed_at, last_error_code) VALUES (?, 'user_request', ?, 0, ?, NULL, NULL)").bind(grantId, now, now),
      env.DB.prepare("INSERT INTO admin_events (id, actor_user_id, action, target_user_id, target_grant_id, detail, occurred_at) VALUES (?, ?, 'oauth_grant_revoked', ?, ?, 'user_request', ?)").bind(crypto.randomUUID(), owner.userId, owner.userId, grantId, now),
    ]);
    return new Response(null, { status: 204 });
  }
  const attachmentMatch = /^\/_internal\/ui\/inbox\/attachments\/([^/]+)$/.exec(path);
  if (attachmentMatch && request.method === "GET") {
    const owner = await session(request, env); if (owner instanceof Response) return owner;
    const attachment = await env.DB.prepare(
      `SELECT attachments.r2_key, attachments.content_type
         FROM attachments JOIN clients ON clients.id = attachments.client_id
        WHERE attachments.id = ? AND clients.user_id = ?`,
    ).bind(decodeURIComponent(attachmentMatch[1]!), owner.userId).first<{ r2_key: string; content_type: string }>();
    if (!attachment) return jsonError(404, buildApiError("not_found", {}).body);
    const object = await env.MEDIA.get(attachment.r2_key);
    if (!object) return jsonError(500, buildApiError("internal_error", {}).body);
    const inline = (INLINE_ATTACHMENT_CONTENT_TYPES as readonly string[]).includes(attachment.content_type);
    return new Response(object.body, { headers: {
      "content-type": attachment.content_type,
      "cache-control": PRIVATE_ATTACHMENT_HEADERS.cacheControl,
      "x-content-type-options": PRIVATE_ATTACHMENT_HEADERS.contentTypeOptions,
      "content-disposition": inline ? "inline" : "attachment",
    } });
  }
  const action = /^\/_internal\/ui\/users\/([^/]+)\/(password|deactivate|reactivate)$/.exec(path);
  if (action && request.method === "POST") {
    const csrf = mutationAllowed(request); if (csrf) return csrf;
    const actor = await admin(request, env); if (actor instanceof Response) return actor;
    const targetId = decodeURIComponent(action[1]!);
    if (action[2] === "password") {
      let body: { newPassword?: unknown }; try { body = await request.json(); } catch { return jsonError(400, buildApiError("invalid_request", {}).body); }
      const ok = typeof body.newPassword === "string" && await resetManagedUserPassword(env.DB, actor.userId, targetId, body.newPassword);
      return ok ? new Response(null, { status: 204 }) : jsonError(404, buildApiError("not_found", {}).body);
    }
    if (action[2] === "deactivate") {
      const clients = await env.DB.prepare("SELECT id FROM clients WHERE user_id = ?").bind(targetId).all<{ id: string }>();
      // D1 denial is the security boundary. It must commit before best-effort
      // DO cleanup, so a slow/failed RPC cannot leave browser or bearer access
      // live. Durable credential clearing means a later eviction/reactivation
      // still requires fresh pairing.
      if (!await deactivateManagedUser(env.DB, actor.userId, targetId)) return jsonError(404, buildApiError("not_found", {}).body);
      await Promise.allSettled(clients.results.map(({ id }) => clientSessionStub(env, id).disconnect({ clientId: id, reason: "user_removed" })));
      return new Response(null, { status: 204 });
    }
    return await reactivateManagedUser(env.DB, actor.userId, targetId) ? new Response(null, { status: 204 }) : jsonError(404, buildApiError("not_found", {}).body);
  }
  return jsonError(404, buildApiError("not_found", {}).body);
}
