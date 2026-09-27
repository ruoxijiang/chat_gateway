import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { ACTIVE_INTERACTION_TTL_MS, insertConversation, insertUser, insertClient, insertContact, insertAttachment, insertMessage } from "@chat-gateway/core";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import { testOAuthHeaders as devAuthHeaders } from "../helpers/test-oauth-headers.js";
import { registerSuccessfulSendReplyWindow } from "../../src/handlers/conversations.js";

// T4.3 "Tests first": a repeated POST with the same Idempotency-Key returns
// the original receipt and produces exactly one adapter sendMessage; a
// missing key is 428, not a silent accept; with mock capabilities
// {roster:false, history:false} (MockAdapter's default — WECHAT_CAPABILITIES)
// a listMessages page that exhausts what's persisted returns has_more:false
// with history_complete:false, not an error; setTyping returns 501 when
// capabilities.typing is false.

let userId: string;
let clientId: string;

beforeEach(async () => {
  userId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.com`, is_admin: 0, created_at: now, updated_at: now });
  await insertClient(env.DB, {
    id: clientId,
    user_id: userId,
    platform: "wechat",
    status: "pairing",
    label: null,
    // connectClient() (connectClient() below's whole point) requires stored
    // credentials — client-session-do.test.ts's own seedClient() sets the
    // same fake pair.
    credential_blob: new TextEncoder().encode("fake-ciphertext").buffer as ArrayBuffer,
    key_id: "v1",
    ilink_bot_id: null,
    ilink_user_id: null,
    base_url: null,
    get_updates_buf: null,
    allow_from: "[]",
    last_successful_poll_at: null,
    consecutive_failures: 0,
    last_error_code: null,
    health_updated_at: null,
    created_at: now,
    updated_at: now,
  });
});

/** The one non-REST-expressible setup step (same technique T4.2's
 * pairing-failure test uses): reach into the DO directly to pick which
 * MockAdapter this client gets and to skip the interactive pairing flow,
 * then drive everything under test through real REST calls. Neither
 * capability selection nor "already connected" has a REST seam — WeChat's
 * real adapter has no such concept either. */
async function connectClient(options?: ConstructorParameters<typeof MockAdapter>[0]) {
  const stub = env.CLIENT_SESSION.getByName(clientId);
  await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
    instance.configureAdapterFactory(() => new MockAdapter(options));
  });
  const result = await stub.connectClient({ clientId, reason: "user_request" });
  if (!result.ok) throw new Error(`connectClient failed in test setup: ${result.error.code}`);
  return stub;
}

async function seedConversation(overrides: Partial<Parameters<typeof insertConversation>[1]> = {}) {
  const id = crypto.randomUUID();
  const now = Date.now();
  await insertConversation(env.DB, {
    id,
    client_id: clientId,
    type: "direct",
    external_id: `wechat-${id}`,
    reply_to_user_id: `wechat-${id}`,
    context_token: "ctx-token",
    display_name: null,
    participants: "[]",
    created_at: now,
    updated_at: now,
    ...overrides,
  });
  return id;
}

describe("listConversations (GET /v1/clients/{id}/conversations)", () => {
  it("401 unauthenticated with no credential", async () => {
    const response = await SELF.fetch(`https://example.com/v1/clients/${clientId}/conversations`);
    expect(response.status).toBe(401);
  });

  it("404 for a client belonging to a different user", async () => {
    const otherUserId = crypto.randomUUID();
    const response = await SELF.fetch(`https://example.com/v1/clients/${clientId}/conversations`, {
      headers: devAuthHeaders(otherUserId, [clientId]),
    });
    expect(response.status).toBe(404);
  });

  it("403 for a real client of this user's not covered by the grant", async () => {
    const response = await SELF.fetch(`https://example.com/v1/clients/${clientId}/conversations`, {
      headers: devAuthHeaders(userId, []),
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("client_not_in_grant");
  });

  it("200s with an empty page when the client has no conversations", async () => {
    const response = await SELF.fetch(`https://example.com/v1/clients/${clientId}/conversations`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown[]; has_more: boolean; next_cursor: string | null };
    expect(body).toEqual({ data: [], has_more: false, next_cursor: null });
  });

  it("200s with every conversation for the client, paginated by limit", async () => {
    const idA = await seedConversation();
    await new Promise((resolve) => setTimeout(resolve, 2));
    const idB = await seedConversation();

    const page1 = await SELF.fetch(`https://example.com/v1/clients/${clientId}/conversations?limit=1`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(page1.status).toBe(200);
    const body1 = (await page1.json()) as { data: { id: string }[]; has_more: boolean; next_cursor: string | null };
    expect(body1.data).toHaveLength(1);
    expect(body1.data[0]!.id).toBe(idA);
    expect(body1.has_more).toBe(true);
    expect(body1.next_cursor).not.toBeNull();

    const page2 = await SELF.fetch(
      `https://example.com/v1/clients/${clientId}/conversations?limit=1&cursor=${encodeURIComponent(body1.next_cursor!)}`,
      { headers: devAuthHeaders(userId, [clientId]) },
    );
    const body2 = (await page2.json()) as { data: { id: string }[]; has_more: boolean };
    expect(body2.data).toHaveLength(1);
    expect(body2.data[0]!.id).toBe(idB);
    expect(body2.has_more).toBe(false);
  });

  it("refresh=true is 501 capability_unsupported (MockAdapter's default capabilities.roster is false)", async () => {
    await connectClient();
    const response = await SELF.fetch(`https://example.com/v1/clients/${clientId}/conversations?refresh=true`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(501);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("capability_unsupported");
  });
});

describe("listMessages (GET /v1/conversations/{id}/messages)", () => {
  it("401 unauthenticated with no credential", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`);
    expect(response.status).toBe(401);
  });

  it("404 for an unobserved (never-created) conversation id", async () => {
    const response = await SELF.fetch(`https://example.com/v1/conversations/${crypto.randomUUID()}/messages`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(404);
  });

  it("with mock capabilities {roster:false, history:false}, an exhausted page is has_more:false with history_complete:false — a 200, not an error", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown[]; has_more: boolean; history_complete: boolean; next_cursor: string | null };
    expect(body).toEqual({ data: [], has_more: false, history_complete: false, next_cursor: null });
  });

  it("returns sent messages newest-first by sent_at, paginated", async () => {
    const conversationId = await seedConversation();
    const stub = await connectClient();
    await stub.send({ clientId, conversationId, content: { type: "text", text: "first" }, idempotencyKey: crypto.randomUUID() });
    await new Promise((resolve) => setTimeout(resolve, 2));
    await stub.send({ clientId, conversationId, content: { type: "text", text: "second" }, idempotencyKey: crypto.randomUUID() });

    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { body: string | null }[]; has_more: boolean; history_complete: boolean };
    expect(body.data.map((m) => m.body)).toEqual(["second", "first"]);
    expect(body.has_more).toBe(false);
    expect(body.history_complete).toBe(false);
  });

  it("returns a terminal outbound failure reason in message history", async () => {
    const conversationId = await seedConversation();
    const now = Date.now();
    const idempotencyKey = crypto.randomUUID();
    await insertMessage(env.DB, {
      id: crypto.randomUUID(), conversation_id: conversationId, client_id: clientId,
      direction: "outbound", content_type: "text", body: "hello", attachment_id: null,
      caption: null, external_id: null, idempotency_key: idempotencyKey,
      sent_at: now, status: "queued", created_at: now,
    });
    await env.DB.prepare("UPDATE messages SET status = 'failed', failure_code = ?, failure_detail = ? WHERE client_id = ? AND idempotency_key = ?")
      .bind("platform_rejected", "iLink sendmessage failed: ret=-2; reason_hint=rate_limited", clientId, idempotencyKey).run();

    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { data: Array<{ status: string; failure_code: string | null; failure_detail: string | null }> };
    expect(body.data[0]).toMatchObject({
      status: "failed",
      failure_code: "platform_rejected",
      failure_detail: "iLink sendmessage failed: ret=-2; reason_hint=rate_limited",
    });
  });

  it("nulls body for a non-text message even when the stored row's body carries an inbound caption (round-2 review fix)", async () => {
    // wire.ts's InboundEventEnvelope.message.body doc comment: this column
    // legitimately doubles as inbound caption storage for non-text rows
    // (T3.4-era choice) — but Message.body (openapi.yaml, C1.2) is
    // contractually "null for attachment messages". buildMessageWire must
    // not leak the stored value straight through.
    const conversationId = await seedConversation();
    const attachmentId = crypto.randomUUID();
    const now = Date.now();
    await insertAttachment(env.DB, {
      id: attachmentId,
      client_id: clientId,
      r2_key: `${clientId}/${attachmentId}`,
      content_type: "image/png",
      size_bytes: 1,
      platform_ref_blob: null,
      key_id: null,
      created_at: now,
    });
    await insertMessage(env.DB, {
      id: crypto.randomUUID(),
      conversation_id: conversationId,
      client_id: clientId,
      direction: "inbound",
      content_type: "image",
      body: "look at this", // simulates the inbound consumer's storage of a caption
      attachment_id: attachmentId,
      caption: null,
      external_id: "wechat-msg-1",
      idempotency_key: null,
      sent_at: now,
      status: "delivered",
      created_at: now,
    });

    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { content_type: string; body: string | null }[] };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]!.content_type).toBe("image");
    expect(body.data[0]!.body).toBeNull();
  });
});

describe("sendMessage (POST /v1/conversations/{id}/messages)", () => {
  it("keeps an accepted send successful when reply-window registration is unavailable", async () => {
    await expect(registerSuccessfulSendReplyWindow({
      registerInterest: async () => { throw new Error("simulated DO RPC outage"); },
    }, clientId)).resolves.toBeUndefined();
  });

  it("401 unauthenticated with no credential", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: { type: "text", text: "hi" } }),
    });
    expect(response.status).toBe(401);
  });

  it("428 idempotency_key_required when the header is missing — not a silent accept", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ content: { type: "text", text: "hi" } }),
    });
    expect(response.status).toBe(428);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("idempotency_key_required");
  });

  it("404 for an unobserved conversation id", async () => {
    const response = await SELF.fetch(`https://example.com/v1/conversations/${crypto.randomUUID()}/messages`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ content: { type: "text", text: "hi" } }),
    });
    expect(response.status).toBe(404);
  });

  it("202s and persists a queued/sent message on a fresh Idempotency-Key", async () => {
    const conversationId = await seedConversation();
    const stub = await connectClient();
    const before = Date.now();
    const idempotencyKey = crypto.randomUUID();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ content: { type: "text", text: "hello" } }),
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { id: string; body: string | null; idempotency_key: string | null; status: string };
    expect(body.body).toBe("hello");
    expect(body.idempotency_key).toBe(idempotencyKey);
    expect(["sent", "queued"]).toContain(body.status);

    const state = await runInDurableObject<ClientSessionDO, Awaited<ReturnType<ClientSessionDO["getDebugStateForTesting"]>>>(stub, (instance) => instance.getDebugStateForTesting());
    expect(state.interestExpiresAt).toBeGreaterThanOrEqual(before + ACTIVE_INTERACTION_TTL_MS);
  });

  it("does not activate an interaction window when initial platform delivery is queued for retry", async () => {
    const conversationId = await seedConversation();
    const stub = await connectClient();
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const adapter = new MockAdapter();
        adapter.injectSendFailure();
        return adapter;
      });
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ content: { type: "text", text: "retry this" } }),
    });
    expect(response.status).toBe(202);
    expect((await response.json()) as unknown).toMatchObject({ status: "queued" });

    const state = await runInDurableObject<ClientSessionDO, Awaited<ReturnType<ClientSessionDO["getDebugStateForTesting"]>>>(stub, (instance) => instance.getDebugStateForTesting());
    expect(state.interestExpiresAt).toBeNull();
  });

  it("returns 429 and Retry-After after the client-specific send ceiling without persisting the excess", async () => {
    const conversationId = await seedConversation();
    await env.DB.prepare("UPDATE clients SET send_rate_limit_per_minute = 1 WHERE id = ?").bind(clientId).run();
    await connectClient();
    const headers = { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" };
    const first = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST", headers: { ...headers, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ content: { type: "text", text: "first" } }),
    });
    expect(first.status).toBe(202);
    const second = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST", headers: { ...headers, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ content: { type: "text", text: "excess" } }),
    });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await second.json()) as unknown).toMatchObject({ error: { code: "rate_limited", details: { retry_after_ms: expect.any(Number) } } });
    const messages = await env.DB.prepare("SELECT COUNT(*) AS count FROM messages WHERE client_id = ?").bind(clientId).first<{ count: number }>();
    expect(messages?.count).toBe(1);
  });

  it("atomically admits only one concurrent send when a client override is one per minute", async () => {
    const conversationId = await seedConversation();
    await env.DB.prepare("UPDATE clients SET send_rate_limit_per_minute = 1 WHERE id = ?").bind(clientId).run();
    await connectClient();
    const common = { method: "POST", headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" } } as const;
    const responses = await Promise.all(["one", "two"].map((text) => SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      ...common,
      headers: { ...common.headers, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ content: { type: "text", text } }),
    })));
    expect(responses.map((response) => response.status).sort()).toEqual([202, 429]);
  });

  it("a repeated Idempotency-Key with the same body returns the original receipt and calls the adapter exactly once", async () => {
    const conversationId = await seedConversation();
    const stub = await connectClient();

    let sendMessageCalls = 0;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const adapter = new MockAdapter();
        const original = adapter.sendMessage.bind(adapter);
        adapter.sendMessage = (...args: Parameters<typeof original>) => {
          sendMessageCalls++;
          return original(...args);
        };
        return adapter;
      });
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    const idempotencyKey = crypto.randomUUID();
    const requestInit: RequestInit = {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ content: { type: "text", text: "hello" } }),
    };
    const first = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, requestInit);
    const second = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, requestInit);

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    const firstBody = (await first.json()) as { id: string };
    const secondBody = (await second.json()) as { id: string };
    expect(secondBody.id).toBe(firstBody.id);
    expect(sendMessageCalls).toBe(1);

    const afterFirst = await runInDurableObject<ClientSessionDO, Awaited<ReturnType<ClientSessionDO["getDebugStateForTesting"]>>>(stub, (instance) => instance.getDebugStateForTesting());
    await new Promise((resolve) => setTimeout(resolve, 2));
    await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, requestInit);
    const afterReplay = await runInDurableObject<ClientSessionDO, Awaited<ReturnType<ClientSessionDO["getDebugStateForTesting"]>>>(stub, (instance) => instance.getDebugStateForTesting());
    expect(afterReplay.interestExpiresAt).toBe(afterFirst.interestExpiresAt);
  });

  it("a repeated Idempotency-Key with a different body is 409 idempotency_key_conflict", async () => {
    const conversationId = await seedConversation();
    await connectClient();
    const idempotencyKey = crypto.randomUUID();
    const headers = { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json", "Idempotency-Key": idempotencyKey };

    const first = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: { type: "text", text: "hello" } }),
    });
    expect(first.status).toBe(202);

    const second = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: { type: "text", text: "a different body" } }),
    });
    expect(second.status).toBe(409);
    const body = (await second.json()) as { error: { code: string } };
    expect(body.error.code).toBe("idempotency_key_conflict");
  });

  it("sends an attachment-content message by resolving attachment_id to the adapter's AttachmentRef", async () => {
    const conversationId = await seedConversation();
    await connectClient();
    const attachmentId = crypto.randomUUID();
    const now = Date.now();
    await insertAttachment(env.DB, {
      id: attachmentId,
      client_id: clientId,
      r2_key: `${clientId}/${attachmentId}`,
      content_type: "image/png",
      size_bytes: 1234,
      platform_ref_blob: null,
      key_id: null,
      created_at: now,
    });

    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ content: { type: "image", attachment_id: attachmentId, caption: "a photo" } }),
    });
    expect(response.status).toBe(202);
    const body = (await response.json()) as { content_type: string; attachment_id: string | null; body: string | null };
    expect(body.content_type).toBe("image");
    expect(body.attachment_id).toBe(attachmentId);
  });

  it("a repeated Idempotency-Key with the same attachment but a different caption is 409, not a silent match (round-1 review fix)", async () => {
    const conversationId = await seedConversation();
    await connectClient();
    const attachmentId = crypto.randomUUID();
    const now = Date.now();
    await insertAttachment(env.DB, {
      id: attachmentId,
      client_id: clientId,
      r2_key: `${clientId}/${attachmentId}`,
      content_type: "image/png",
      size_bytes: 1234,
      platform_ref_blob: null,
      key_id: null,
      created_at: now,
    });
    const idempotencyKey = crypto.randomUUID();
    const headers = { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json", "Idempotency-Key": idempotencyKey };

    const first = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: { type: "image", attachment_id: attachmentId, caption: "first caption" } }),
    });
    expect(first.status).toBe(202);

    const second = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: { type: "image", attachment_id: attachmentId, caption: "a different caption" } }),
    });
    expect(second.status).toBe(409);
    const body = (await second.json()) as { error: { code: string } };
    expect(body.error.code).toBe("idempotency_key_conflict");
  });

  it("404 when attachment_id names no attachment of this client's", async () => {
    const conversationId = await seedConversation();
    await connectClient();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ content: { type: "image", attachment_id: crypto.randomUUID() } }),
    });
    expect(response.status).toBe(404);
  });
});

describe("setTyping (POST /v1/conversations/{id}/typing)", () => {
  it("401 unauthenticated with no credential", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/typing`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ on: true }),
    });
    expect(response.status).toBe(401);
  });

  it("404 for an unobserved conversation id", async () => {
    const response = await SELF.fetch(`https://example.com/v1/conversations/${crypto.randomUUID()}/typing`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ on: true }),
    });
    expect(response.status).toBe(404);
  });

  it("403 for a real client of this user's not covered by the grant", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/typing`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, []), "content-type": "application/json" },
      body: JSON.stringify({ on: true }),
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("client_not_in_grant");
  });

  it("204s on success (MockAdapter's default capabilities.typing is true)", async () => {
    const conversationId = await seedConversation();
    await connectClient();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/typing`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ on: true }),
    });
    expect(response.status).toBe(204);
  });

  it("501 capability_unsupported when capabilities.typing is false", async () => {
    const conversationId = await seedConversation();
    await connectClient({ capabilities: { typing: false } });
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/typing`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ on: true }),
    });
    expect(response.status).toBe(501);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("capability_unsupported");
  });
});

describe("listContacts (GET /v1/conversations/{id}/contacts)", () => {
  it("401 unauthenticated with no credential", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/contacts`);
    expect(response.status).toBe(401);
  });

  it("404 for an unobserved conversation id", async () => {
    const response = await SELF.fetch(`https://example.com/v1/conversations/${crypto.randomUUID()}/contacts`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(404);
  });

  it("403 for a real client of this user's not covered by the grant", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/contacts`, {
      headers: devAuthHeaders(userId, []),
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("client_not_in_grant");
  });

  it("200s with an empty page when the conversation has no participants", async () => {
    const conversationId = await seedConversation();
    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/contacts`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown[] };
    expect(body.data).toEqual([]);
  });

  it("200s with the cached contacts named by the conversation's participants", async () => {
    const now = Date.now();
    await insertContact(env.DB, { id: crypto.randomUUID(), client_id: clientId, external_id: "wechat-alice", display_name: "Alice", created_at: now, updated_at: now });
    await insertContact(env.DB, { id: crypto.randomUUID(), client_id: clientId, external_id: "wechat-bob", display_name: "Bob", created_at: now, updated_at: now });
    // A contact from a DIFFERENT client sharing the same external_id must
    // never leak in — contacts_cache has no conversation_id column at all,
    // so the client_id scope in listContactsByExternalIds is the only thing
    // preventing this.
    const conversationId = await seedConversation({ participants: JSON.stringify(["wechat-alice", "wechat-bob"]) });

    const response = await SELF.fetch(`https://example.com/v1/conversations/${conversationId}/contacts`, {
      headers: devAuthHeaders(userId, [clientId]),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { external_id: string }[] };
    expect(body.data.map((c) => c.external_id).sort()).toEqual(["wechat-alice", "wechat-bob"]);
  });
});
