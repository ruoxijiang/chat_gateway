import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { insertClient, insertConversation, insertMessage, insertUser } from "@chat-gateway/core";
import { beforeEach, describe, expect, it } from "vitest";
import { testOAuthHeaders } from "../helpers/test-oauth-headers.js";

const adminId = "00000000-0000-4000-8000-000000000042";
let ownerId: string;
let clientId: string;
let conversationId: string;

beforeEach(async () => {
  const now = Date.now();
  ownerId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  conversationId = crypto.randomUUID();
  await env.DB.prepare("INSERT OR IGNORE INTO users (id, email, is_admin, created_at, updated_at) VALUES (?, ?, 1, ?, ?)")
    .bind(adminId, `${adminId}@example.test`, now, now).run();
  await insertUser(env.DB, { id: ownerId, email: `${ownerId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
  await insertClient(env.DB, {
    id: clientId, user_id: ownerId, platform: "wechat", status: "connected", label: null,
    credential_blob: new TextEncoder().encode("fixture-credentials").buffer as ArrayBuffer, key_id: "v1",
    ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]",
    last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now,
  });
  await insertConversation(env.DB, {
    id: conversationId, client_id: clientId, type: "direct", external_id: `admin-${conversationId}`,
    reply_to_user_id: null, context_token: null, display_name: "Private", participants: '["alice"]', created_at: now, updated_at: now,
  });
  await insertMessage(env.DB, {
    id: crypto.randomUUID(), conversation_id: conversationId, client_id: clientId, direction: "inbound", content_type: "text",
    body: "sensitive", attachment_id: null, caption: null, external_id: "admin-message", idempotency_key: null,
    sent_at: now, status: "delivered", created_at: now,
  });
});

describe("T8.2 admin endpoints", () => {
  it("allows metadata with admin:metadata alone but rejects content reads", async () => {
    const metadata = testOAuthHeaders(adminId, [], ["admin:metadata"]);
    const users = await SELF.fetch("https://example.com/v1/admin/users", { headers: metadata });
    expect(users.status).toBe(200);
    expect((await users.json() as { data: { id: string }[] }).data.map((user) => user.id)).toContain(ownerId);
    const clients = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients`, { headers: metadata });
    expect(clients.status).toBe(200);
    expect(await clients.json()).toMatchObject({ data: [{ id: clientId, consecutive_failures: 0 }] });
    const forbidden = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations`, { headers: metadata });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ error: { code: "insufficient_scope", details: { missing_scopes: ["admin:content"] } } });
    const messagesForbidden = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations/${conversationId}/messages`, { headers: metadata });
    expect(messagesForbidden.status).toBe(403);
  });

  it("rejects an admin-scoped token belonging to a non-admin user", async () => {
    const response = await SELF.fetch("https://example.com/v1/admin/users", {
      headers: testOAuthHeaders(ownerId, [], ["admin:metadata"]),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "insufficient_scope" } });
  });

  it("rejects a valid admin-scoped token once its administrator is disabled", async () => {
    await env.DB.prepare("UPDATE users SET disabled = 1 WHERE id = ?").bind(adminId).run();
    const response = await SELF.fetch("https://example.com/v1/admin/users", {
      headers: testOAuthHeaders(adminId, [], ["admin:metadata"]),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "insufficient_scope" } });
    await env.DB.prepare("UPDATE users SET disabled = 0 WHERE id = ?").bind(adminId).run();
  });

  it("paginates the persisted metadata views without waking a client session", async () => {
    const now = Date.now() + 1;
    const secondClientId = crypto.randomUUID();
    const secondConversationId = crypto.randomUUID();
    await insertClient(env.DB, {
      id: secondClientId, user_id: ownerId, platform: "wechat", status: "needs_reauth", label: "second",
      credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]",
      last_successful_poll_at: now, consecutive_failures: 3, last_error_code: "-14", health_updated_at: now, created_at: now, updated_at: now,
    });
    await insertConversation(env.DB, {
      id: secondConversationId, client_id: clientId, type: "direct", external_id: `admin-${secondConversationId}`,
      reply_to_user_id: null, context_token: null, display_name: "Second", participants: "[]", created_at: now, updated_at: now,
    });
    await insertMessage(env.DB, {
      id: crypto.randomUUID(), conversation_id: conversationId, client_id: clientId, direction: "inbound", content_type: "text",
      body: "second sensitive", attachment_id: null, caption: null, external_id: `second-${conversationId}`, idempotency_key: null,
      sent_at: now, status: "delivered", created_at: now,
    });
    const metadata = testOAuthHeaders(adminId, [], ["admin:metadata"]);
    const content = testOAuthHeaders(adminId, [], ["admin:content"]);
    const firstClients = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients?limit=1`, { headers: metadata });
    const firstClientsBody = await firstClients.json() as { data: { id: string; poll_tier?: unknown }[]; next_cursor: string | null };
    expect(firstClients.status).toBe(200);
    expect(firstClientsBody.data).toHaveLength(1);
    expect(firstClientsBody.data[0]).not.toHaveProperty("poll_tier");
    expect(firstClientsBody.next_cursor).not.toBeNull();
    const secondClients = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients?limit=1&cursor=${encodeURIComponent(firstClientsBody.next_cursor!)}`, { headers: metadata });
    expect((await secondClients.json() as { data: { id: string }[] }).data).toHaveLength(1);
    const firstConversations = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations?limit=1`, { headers: content });
    const firstConversationsBody = await firstConversations.json() as { next_cursor: string | null };
    expect(firstConversationsBody.next_cursor).not.toBeNull();
    const secondConversations = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations?limit=1&cursor=${encodeURIComponent(firstConversationsBody.next_cursor!)}`, { headers: content });
    expect((await secondConversations.json() as { data: unknown[] }).data).toHaveLength(1);
    const firstMessages = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations/${conversationId}/messages?limit=1`, { headers: content });
    const firstMessagesBody = await firstMessages.json() as { next_cursor: string | null };
    expect(firstMessagesBody.next_cursor).not.toBeNull();
    const secondMessages = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations/${conversationId}/messages?limit=1&cursor=${encodeURIComponent(firstMessagesBody.next_cursor!)}`, { headers: content });
    expect((await secondMessages.json() as { data: unknown[] }).data).toHaveLength(1);
  });

  it("answers which of one user's clients are stuck, and since when, in one administrator metadata response", async () => {
    const stuckAt = Date.now() - 60_000;
    const stuckClientId = crypto.randomUUID();
    await insertClient(env.DB, {
      id: stuckClientId, user_id: ownerId, platform: "wechat", status: "needs_reauth", label: "Needs attention",
      credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]",
      last_successful_poll_at: stuckAt - 30_000, consecutive_failures: 4, last_error_code: "-14", health_updated_at: stuckAt, created_at: stuckAt, updated_at: stuckAt,
    });
    // The endpoint's generated AdminClient projection is intentionally the
    // persisted health surface; this assertion checks the one HTTP response
    // an administrator consumes to distinguish healthy and stuck clients.
    const response = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients?limit=50`, {
      headers: testOAuthHeaders(adminId, [], ["admin:metadata"]),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { data: Array<{ id: string; status: string; last_successful_poll_at: number | null; consecutive_failures: number; last_error_code: string | null; health_updated_at: number | null }> };
    expect(body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: clientId, status: "connected", consecutive_failures: 0, last_successful_poll_at: null }),
      expect.objectContaining({ id: stuckClientId, status: "needs_reauth", last_successful_poll_at: stuckAt - 30_000, consecutive_failures: 4, last_error_code: "-14", health_updated_at: stuckAt }),
    ]));
  });

  it("does not disclose or audit content outside the requested user/client hierarchy", async () => {
    const now = Date.now();
    const otherUserId = crypto.randomUUID();
    const otherClientId = crypto.randomUUID();
    const otherConversationId = crypto.randomUUID();
    await insertUser(env.DB, { id: otherUserId, email: `${otherUserId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
    await insertClient(env.DB, {
      id: otherClientId, user_id: otherUserId, platform: "wechat", status: "connected", label: null,
      credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]",
      last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now,
    });
    await insertConversation(env.DB, {
      id: otherConversationId, client_id: otherClientId, type: "direct", external_id: `other-${otherConversationId}`,
      reply_to_user_id: null, context_token: null, display_name: "Other", participants: "[]", created_at: now, updated_at: now,
    });
    const content = testOAuthHeaders(adminId, [], ["admin:content"]);
    const auditBefore = (await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_log").first<{ count: number }>())?.count;
    const wrongClient = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${otherClientId}/conversations`, { headers: content });
    expect(wrongClient.status).toBe(404);
    const wrongConversation = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations/${otherConversationId}/messages`, { headers: content });
    expect(wrongConversation.status).toBe(404);
    expect((await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_log").first<{ count: number }>())?.count).toBe(auditBefore);
  });

  it("requires admin:content and writes one complete audit row for each content route", async () => {
    const content = testOAuthHeaders(adminId, [], ["admin:content"]);
    const conversations = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations`, { headers: content });
    expect(conversations.status).toBe(200);
    expect((await conversations.json() as { data: unknown[] }).data).toHaveLength(1);
    const messages = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations/${conversationId}/messages`, { headers: content });
    expect(messages.status).toBe(200);
    expect((await messages.json() as { data: unknown[] }).data).toHaveLength(1);
    const audit = await env.DB.prepare(
      "SELECT actor_type, actor_id, grant_id, action, target_user_id, target_client_id, conversation_id, message_count, occurred_at FROM audit_log WHERE target_user_id = ? AND target_client_id = ? ORDER BY id ASC",
    ).bind(ownerId, clientId).all();
    expect(audit.results).toEqual([
      { actor_type: "admin", actor_id: adminId, grant_id: null, action: "admin:content.list_user_conversations", target_user_id: ownerId, target_client_id: clientId, conversation_id: null, message_count: null, occurred_at: expect.any(Number) },
      { actor_type: "admin", actor_id: adminId, grant_id: null, action: "admin:content.list_user_messages", target_user_id: ownerId, target_client_id: clientId, conversation_id: conversationId, message_count: 1, occurred_at: expect.any(Number) },
    ]);
  });

  it("fails closed when the mandatory content audit store is unavailable", async () => {
    await env.DB.prepare("DROP TABLE audit_log").run();
    const content = testOAuthHeaders(adminId, [], ["admin:content"]);
    const conversations = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations`, { headers: content });
    expect(conversations.status).toBe(500);
    expect(await conversations.json()).toMatchObject({ error: { code: "internal_error" } });
    const messages = await SELF.fetch(`https://example.com/v1/admin/users/${ownerId}/clients/${clientId}/conversations/${conversationId}/messages`, { headers: content });
    expect(messages.status).toBe(500);
    expect(await messages.json()).toMatchObject({ error: { code: "internal_error" } });
  });
});
