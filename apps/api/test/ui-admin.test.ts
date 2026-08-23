import { SELF, env } from "cloudflare:test";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { insertClient, insertConversation, insertMessage } from "@chat-gateway/core";
import { describe, expect, it } from "vitest";

async function sessionFor(email: string, admin: boolean): Promise<{ userId: string; cookie: string }> {
  const userId = crypto.randomUUID(), password = "correct horse battery staple", now = Date.now();
  await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(userId, email, admin ? 1 : 0, await hashPassword(password), now, now).run();
  const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
  return { userId, cookie: `cg_session=${session.sessionId}` };
}

describe("T10.4 private admin UI bridge", () => {
  it("permits metadata for an administrator but requires a distinct audited content action for message bodies", async () => {
    const admin = await sessionFor(`admin-${crypto.randomUUID()}@example.test`, true);
    const owner = await sessionFor(`owner-${crypto.randomUUID()}@example.test`, false);
    const now = Date.now(), clientId = crypto.randomUUID(), conversationId = crypto.randomUUID();
    await insertClient(env.DB, { id: clientId, user_id: owner.userId, platform: "wechat", status: "connected", label: "Owner account", credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    await insertConversation(env.DB, { id: conversationId, client_id: clientId, type: "direct", external_id: "owner", reply_to_user_id: "owner", context_token: "ctx", display_name: "Private conversation", participants: "[]", created_at: now, updated_at: now });
    await insertMessage(env.DB, { id: crypto.randomUUID(), client_id: clientId, conversation_id: conversationId, direction: "inbound", content_type: "text", body: "sensitive body", caption: null, attachment_id: null, external_id: "m1", idempotency_key: null, sent_at: now, status: "delivered", created_at: now });

    const users = await SELF.fetch("https://example.com/_internal/ui/admin/users", { headers: { cookie: admin.cookie } });
    expect(users.status).toBe(200);
    expect(JSON.stringify(await users.json())).not.toContain("sensitive body");
    const clients = await SELF.fetch(`https://example.com/_internal/ui/admin/users/${owner.userId}/clients`, { headers: { cookie: admin.cookie } });
    expect(clients.status).toBe(200);
    expect(JSON.stringify(await clients.json())).not.toContain("sensitive body");
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_log").first<{ count: number }>())?.count).toBe(0);

    const messages = await SELF.fetch(`https://example.com/_internal/ui/admin/users/${owner.userId}/clients/${clientId}/conversations/${conversationId}/messages`, { headers: { cookie: admin.cookie } });
    expect(messages.status).toBe(200);
    expect(await messages.json()).toMatchObject({ data: [{ body: "sensitive body" }] });
    expect(await env.DB.prepare("SELECT actor_type, actor_id, action, conversation_id, message_count FROM audit_log WHERE conversation_id = ?").bind(conversationId).first()).toEqual({ actor_type: "admin", actor_id: admin.userId, action: "admin:content.list_user_messages", conversation_id: conversationId, message_count: 1 });
  });

  it("does not turn an ordinary UI session into admin metadata access", async () => {
    const user = await sessionFor(`not-admin-${crypto.randomUUID()}@example.test`, false);
    const response = await SELF.fetch("https://example.com/_internal/ui/admin/users", { headers: { cookie: user.cookie } });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "insufficient_scope" } });
  });
});
