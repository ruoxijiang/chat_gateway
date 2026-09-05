import { SELF, env } from "cloudflare:test";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { insertAttachment, insertClient, insertConversation, insertMessage, insertOAuthClient, insertOAuthGrant, insertOAuthGrantClient } from "@chat-gateway/core";
import { afterEach, describe, expect, it } from "vitest";

async function userSession(admin: boolean) {
  const id = crypto.randomUUID(), email = `${id}@example.test`, password = "correct horse battery staple", now = Date.now();
  await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, email, admin ? 1 : 0, await hashPassword(password), now, now).run();
  const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
  const csrf = crypto.randomUUID();
  return { id, email, cookie: `cg_session=${session.sessionId}; cg_csrf=${csrf}`, csrf };
}

describe("T14.3 private management routes", () => {
  afterEach(async () => {
    await env.DB.prepare("UPDATE users SET is_admin = 0 WHERE is_admin = 1").run();
  });
  it("derives viewer role server-side and requires admin + CSRF for user lifecycle mutation", async () => {
    const admin = await userSession(true);
    const ordinary = await userSession(false);
    const viewer = await SELF.fetch("https://example.com/_internal/ui/me", { headers: { cookie: ordinary.cookie } });
    expect(await viewer.json()).toEqual({ email: ordinary.email, isAdmin: false });
    expect((await SELF.fetch("https://example.com/_internal/ui/users", { method: "POST", headers: { cookie: ordinary.cookie, "content-type": "application/json", "x-csrf-token": ordinary.csrf }, body: JSON.stringify({ email: "nope@example.test", initialPassword: "password-123" }) })).status).toBe(403);
    expect((await SELF.fetch("https://example.com/_internal/ui/users", { method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json" }, body: JSON.stringify({ email: "nope@example.test", initialPassword: "password-123" }) })).status).toBe(400);
    const created = await SELF.fetch("https://example.com/_internal/ui/users", { method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json", "x-csrf-token": admin.csrf }, body: JSON.stringify({ email: "managed@example.test", initialPassword: "password-123" }) });
    expect(created.status).toBe(201);
    const user = await created.json() as { id: string; email: string };
    expect(user.email).toBe("managed@example.test");
    expect(JSON.stringify(user)).not.toContain("password");
    expect((await SELF.fetch(`https://example.com/_internal/ui/users/${user.id}/password`, { method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json" }, body: JSON.stringify({ newPassword: "changed-password" }) })).status).toBe(400);
    expect((await SELF.fetch(`https://example.com/_internal/ui/users/${user.id}/password`, { method: "POST", headers: { cookie: ordinary.cookie, "content-type": "application/json", "x-csrf-token": ordinary.csrf }, body: JSON.stringify({ newPassword: "changed-password" }) })).status).toBe(403);
    expect((await SELF.fetch(`https://example.com/_internal/ui/users/${user.id}/password`, { method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json", "x-csrf-token": admin.csrf }, body: JSON.stringify({ newPassword: "changed-password" }) })).status).toBe(204);
    await expect(new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email: user.email, password: "changed-password" })).resolves.toMatchObject({ userId: user.id });
  });

  it("deactivation disconnects durable clients and requires a new pairing after reactivation", async () => {
    const admin = await userSession(true), target = await userSession(false), now = Date.now(), clientId = crypto.randomUUID();
    await insertClient(env.DB, { id: clientId, user_id: target.id, platform: "wechat", status: "disconnected", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const paired = await env.CLIENT_SESSION.getByName(clientId).beginPairing({ clientId, initiatedByUserId: target.id });
    expect(paired.ok).toBe(true);
    const deactivate = await SELF.fetch(`https://example.com/_internal/ui/users/${target.id}/deactivate`, { method: "POST", headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf } });
    expect(deactivate.status).toBe(204);
    expect(await env.DB.prepare("SELECT disabled FROM users WHERE id = ?").bind(target.id).first()).toEqual({ disabled: 1 });
    expect(await env.DB.prepare("SELECT status, credential_blob FROM clients WHERE id = ?").bind(clientId).first()).toEqual({ status: "disconnected", credential_blob: null });
    expect((await SELF.fetch(`https://example.com/_internal/ui/users/${target.id}/reactivate`, { method: "POST", headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf } })).status).toBe(204);
  });

  it("lists/revokes only the owner's grant and streams only the owner's attachment safely", async () => {
    const owner = await userSession(false), other = await userSession(false), now = Date.now(), clientId = crypto.randomUUID(), attachmentId = crypto.randomUUID(), grantId = crypto.randomUUID(), appId = `https://mcp.example/${crypto.randomUUID()}`;
    await insertClient(env.DB, { id: clientId, user_id: owner.id, platform: "wechat", status: "disconnected", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    await insertAttachment(env.DB, { id: attachmentId, client_id: clientId, r2_key: `${clientId}/${attachmentId}`, content_type: "image/png", size_bytes: 3, platform_ref_blob: null, key_id: null, created_at: now });
    await env.MEDIA.put(`${clientId}/${attachmentId}`, new Uint8Array([1, 2, 3]));
    await insertOAuthClient(env.DB, { id: appId, name: "MCP test", redirect_uris: "[]", created_at: now });
    await insertOAuthGrant(env.DB, { id: grantId, oauth_client_id: appId, user_id: owner.id, session_version: 1, scopes: '["clients:read"]', created_at: now, revoked_at: null });
    await insertOAuthGrantClient(env.DB, { grant_id: grantId, client_id: clientId });
    const grants = await SELF.fetch("https://example.com/_internal/ui/mcp-grants", { headers: { cookie: owner.cookie } });
    expect(await grants.json()).toEqual([expect.objectContaining({ grantId, application: { id: appId, name: "MCP test", displayName: null }, scopes: ["clients:read"], clientIds: [clientId], clients: [{ id: clientId, label: null, platform: "wechat" }] })]);
    const displayNamePath = `https://example.com/_internal/ui/mcp-grants/${grantId}/display-name`;
    expect((await SELF.fetch(displayNamePath, { method: "PATCH", headers: { cookie: other.cookie, "content-type": "application/json", "x-csrf-token": other.csrf }, body: JSON.stringify({ displayName: "Other user's name" }) })).status).toBe(404);
    expect((await SELF.fetch(displayNamePath, { method: "PATCH", headers: { cookie: owner.cookie, "content-type": "application/json" }, body: JSON.stringify({ displayName: "Personal assistant" }) })).status).toBe(400);
    const named = await SELF.fetch(displayNamePath, { method: "PATCH", headers: { cookie: owner.cookie, "content-type": "application/json", "x-csrf-token": owner.csrf }, body: JSON.stringify({ displayName: "  Personal assistant  " }) });
    expect(await named.json()).toEqual({ displayName: "Personal assistant" });
    expect(await env.DB.prepare("SELECT name FROM oauth_clients WHERE id = ?").bind(appId).first()).toEqual({ name: "MCP test" });
    const namedGrants = await SELF.fetch("https://example.com/_internal/ui/mcp-grants", { headers: { cookie: owner.cookie } });
    expect(await namedGrants.json()).toEqual([expect.objectContaining({ grantId, application: { id: appId, name: "MCP test", displayName: "Personal assistant" }, scopes: ["clients:read"] })]);
    const replacementGrantId = crypto.randomUUID();
    await env.DB.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ?").bind(now + 1, grantId).run();
    await insertOAuthGrant(env.DB, { id: replacementGrantId, oauth_client_id: appId, user_id: owner.id, session_version: 1, scopes: '["clients:read"]', created_at: now + 2, revoked_at: null });
    await insertOAuthGrantClient(env.DB, { grant_id: replacementGrantId, client_id: clientId });
    const reconsented = await SELF.fetch("https://example.com/_internal/ui/mcp-grants", { headers: { cookie: owner.cookie } });
    expect(await reconsented.json()).toEqual([expect.objectContaining({ grantId: replacementGrantId, application: { id: appId, name: "MCP test", displayName: "Personal assistant" }, scopes: ["clients:read"] })]);
    const replacementNamePath = `https://example.com/_internal/ui/mcp-grants/${replacementGrantId}/display-name`;
    const cleared = await SELF.fetch(replacementNamePath, { method: "PATCH", headers: { cookie: owner.cookie, "content-type": "application/json", "x-csrf-token": owner.csrf }, body: JSON.stringify({ displayName: " " }) });
    expect(await cleared.json()).toEqual({ displayName: null });
    expect((await SELF.fetch(`https://example.com/_internal/ui/mcp-grants/${replacementGrantId}`, { method: "DELETE", headers: { cookie: other.cookie, "x-csrf-token": other.csrf } })).status).toBe(404);
    expect((await SELF.fetch(`https://example.com/_internal/ui/mcp-grants/${replacementGrantId}`, { method: "DELETE", headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf } })).status).toBe(204);
    const media = await SELF.fetch(`https://example.com/_internal/ui/inbox/attachments/${attachmentId}`, { headers: { cookie: owner.cookie } });
    expect(media.headers.get("cache-control")).toBe("private, no-store");
    expect(media.headers.get("x-content-type-options")).toBe("nosniff");
    expect(media.headers.get("content-disposition")).toBe("inline");
    const fileId = crypto.randomUUID();
    await insertAttachment(env.DB, { id: fileId, client_id: clientId, r2_key: `${clientId}/${fileId}`, content_type: "application/pdf", size_bytes: 1, platform_ref_blob: null, key_id: null, created_at: now });
    await env.MEDIA.put(`${clientId}/${fileId}`, new Uint8Array([1]));
    expect((await SELF.fetch(`https://example.com/_internal/ui/inbox/attachments/${fileId}`, { headers: { cookie: owner.cookie } })).headers.get("content-disposition")).toBe("attachment");
    expect((await SELF.fetch(`https://example.com/_internal/ui/inbox/attachments/${attachmentId}`, { headers: { cookie: other.cookie } })).status).toBe(404);
  });

  it("returns attachment captions only through the deliberate owner inbox projection", async () => {
    const owner = await userSession(false), other = await userSession(false), now = Date.now(), clientId = crypto.randomUUID(), conversationId = crypto.randomUUID(), attachmentId = crypto.randomUUID();
    await insertClient(env.DB, { id: clientId, user_id: owner.id, platform: "wechat", status: "disconnected", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    await insertConversation(env.DB, { id: conversationId, client_id: clientId, type: "direct", external_id: "peer", reply_to_user_id: "peer", context_token: null, display_name: null, participants: "[]", created_at: now, updated_at: now });
    await insertAttachment(env.DB, { id: attachmentId, client_id: clientId, r2_key: `${clientId}/${attachmentId}`, content_type: "image/png", size_bytes: 3, platform_ref_blob: null, key_id: null, created_at: now });
    await insertMessage(env.DB, { id: crypto.randomUUID(), conversation_id: conversationId, client_id: clientId, direction: "inbound", content_type: "image", body: "a private caption", attachment_id: attachmentId, caption: null, external_id: "platform-message", idempotency_key: null, sent_at: now, status: "delivered", created_at: now });
    const messages = await SELF.fetch(`https://example.com/_internal/ui/conversations/${conversationId}/messages`, { headers: { cookie: owner.cookie } });
    expect(await messages.json()).toMatchObject({ data: [expect.objectContaining({ attachmentId, body: null, caption: "a private caption", sentAt: now, status: "delivered" })] });
    expect((await SELF.fetch(`https://example.com/_internal/ui/conversations/${conversationId}/messages`, { headers: { cookie: other.cookie } })).status).toBe(404);
  });

  it("uses the stored MIME allowlist, not an image message label, for private inbox media", async () => {
    const owner = await userSession(false), now = Date.now(), clientId = crypto.randomUUID(), conversationId = crypto.randomUUID(), attachmentId = crypto.randomUUID();
    await insertClient(env.DB, { id: clientId, user_id: owner.id, platform: "wechat", status: "disconnected", label: "Phone photos", credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    await insertConversation(env.DB, { id: conversationId, client_id: clientId, type: "direct", external_id: "peer", reply_to_user_id: "peer", context_token: null, display_name: null, participants: "[]", created_at: now, updated_at: now });
    await insertAttachment(env.DB, { id: attachmentId, client_id: clientId, r2_key: `${clientId}/${attachmentId}`, content_type: "application/octet-stream", size_bytes: 3, platform_ref_blob: null, key_id: null, created_at: now });
    await env.MEDIA.put(`${clientId}/${attachmentId}`, new Uint8Array([1, 2, 3]));
    await insertMessage(env.DB, { id: crypto.randomUUID(), conversation_id: conversationId, client_id: clientId, direction: "inbound", content_type: "image", body: null, attachment_id: attachmentId, caption: null, external_id: "opaque-image", idempotency_key: null, sent_at: now, status: "delivered", created_at: now });
    const messages = await SELF.fetch(`https://example.com/_internal/ui/conversations/${conversationId}/messages`, { headers: { cookie: owner.cookie } });
    expect(await messages.json()).toMatchObject({ data: [expect.objectContaining({ attachmentId, attachmentDisposition: "attachment", inlineMediaKind: null })] });
    expect((await SELF.fetch(`https://example.com/_internal/ui/inbox/attachments/${attachmentId}`, { headers: { cookie: owner.cookie } })).headers.get("content-disposition")).toBe("attachment");
  });
});
