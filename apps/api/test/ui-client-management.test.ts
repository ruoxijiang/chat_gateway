import { SELF, env } from "cloudflare:test";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { insertClient, insertConversation, insertMessage, upsertUserDisclosureAck } from "@chat-gateway/core";
import { describe, expect, it } from "vitest";
import { WECHAT_PAIRING_DISCLOSURE_KEY, WECHAT_PAIRING_DISCLOSURE_VERSION } from "../src/pairing-disclosure.js";

async function sessionFor(email: string): Promise<{ userId: string; cookie: string; csrf: string }> {
  const userId = crypto.randomUUID(), password = "correct horse battery staple", now = Date.now();
  await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)")
    .bind(userId, email, await hashPassword(password), now, now).run();
  const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
  await upsertUserDisclosureAck(env.DB, { user_id: userId, disclosure_key: WECHAT_PAIRING_DISCLOSURE_KEY, text_version: WECHAT_PAIRING_DISCLOSURE_VERSION, acked_at: now });
  const csrf = crypto.randomUUID();
  return { userId, cookie: `cg_session=${session.sessionId}; cg_csrf=${csrf}`, csrf };
}

async function seedClient(userId: string) {
  const id = crypto.randomUUID(), now = Date.now();
  await insertClient(env.DB, { id, user_id: userId, platform: "wechat", status: "disconnected", label: "Personal", credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
  const begin = await env.CLIENT_SESSION.getByName(id).beginPairing({ clientId: id, initiatedByUserId: userId });
  if (!begin.ok) throw new Error(`fixture pairing failed: ${begin.error.code}`);
  return id;
}

describe("T10.3 private client management and inbox", () => {
  it("never reveals another owner's inbox and preserves history when the owner removes a client", async () => {
    const owner = await sessionFor(`owner-${crypto.randomUUID()}@example.test`);
    const other = await sessionFor(`other-${crypto.randomUUID()}@example.test`);
    const clientId = await seedClient(owner.userId);
    const conversationId = crypto.randomUUID(), secondConversationId = crypto.randomUUID(), now = Date.now();
    await insertConversation(env.DB, { id: conversationId, client_id: clientId, type: "direct", external_id: "person", reply_to_user_id: "person", context_token: "ctx", display_name: "Person", participants: "[]", created_at: now, updated_at: now });
    await insertConversation(env.DB, { id: secondConversationId, client_id: clientId, type: "direct", external_id: "person-two", reply_to_user_id: "person-two", context_token: "ctx", display_name: "Person two", participants: "[]", created_at: now + 1, updated_at: now + 1 });
    await insertMessage(env.DB, { id: crypto.randomUUID(), client_id: clientId, conversation_id: conversationId, direction: "inbound", content_type: "text", body: "hello", caption: null, attachment_id: null, external_id: "m1", idempotency_key: null, sent_at: now, status: "delivered", created_at: now });
    await insertMessage(env.DB, { id: crypto.randomUUID(), client_id: clientId, conversation_id: conversationId, direction: "inbound", content_type: "text", body: "newer hello", caption: null, attachment_id: null, external_id: "m2", idempotency_key: null, sent_at: now + 1, status: "delivered", created_at: now + 1 });

    const denied = await SELF.fetch(`https://example.com/_internal/ui/clients/${clientId}/conversations`, { headers: { cookie: other.cookie } });
    expect(denied.status).toBe(404);
    const conversations = await SELF.fetch(`https://example.com/_internal/ui/clients/${clientId}/conversations?limit=1`, { headers: { cookie: owner.cookie } });
    const conversationPage = await conversations.json() as { data: Array<{ id: string }>; has_more: boolean; next_cursor: string | null };
    expect(conversationPage).toMatchObject({ data: [{ id: conversationId }], has_more: true });
    const nextConversations = await SELF.fetch(`https://example.com/_internal/ui/clients/${clientId}/conversations?cursor=${encodeURIComponent(conversationPage.next_cursor!)}`, { headers: { cookie: owner.cookie } });
    expect(await nextConversations.json()).toMatchObject({ data: [{ id: secondConversationId }], has_more: false, next_cursor: null });
    const messages = await SELF.fetch(`https://example.com/_internal/ui/conversations/${conversationId}/messages?limit=1`, { headers: { cookie: owner.cookie } });
    const messagePage = await messages.json() as { data: Array<{ body: string }>; has_more: boolean; next_cursor: string | null };
    expect(messagePage).toMatchObject({ data: [{ body: "newer hello" }], has_more: true });
    const nextMessages = await SELF.fetch(`https://example.com/_internal/ui/conversations/${conversationId}/messages?cursor=${encodeURIComponent(messagePage.next_cursor!)}`, { headers: { cookie: owner.cookie } });
    expect(await nextMessages.json()).toMatchObject({ data: [{ body: "hello" }], has_more: false, next_cursor: null });

    expect((await SELF.fetch(`https://example.com/_internal/ui/clients/${clientId}`, { method: "DELETE", headers: { cookie: owner.cookie } })).status).toBe(400);
    expect((await SELF.fetch(`https://example.com/_internal/ui/clients/${clientId}`, { method: "DELETE", headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf } })).status).toBe(204);
    expect(await env.DB.prepare("SELECT id FROM messages WHERE conversation_id = ?").bind(conversationId).first()).not.toBeNull();
  });
});
