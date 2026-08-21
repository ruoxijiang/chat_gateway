import { env } from "cloudflare:workers";
import {
  insertClient,
  insertConversation,
  insertMessage,
  insertUser,
} from "@chat-gateway/core";
import { beforeAll, describe, expect, it } from "vitest";

// T2.4: "a duplicate (client_id, idempotency_key) raises a constraint error;
// a duplicate (client_id, external_id) on inbound raises one too" — the two
// dedup indexes contracts/schema.sql's messages table declares
// (idx_messages_client_idempotency, idx_messages_client_external).

let clientId: string;
let conversationId: string;

beforeAll(async () => {
  const userId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  conversationId = crypto.randomUUID();
  const now = Date.now();

  await insertUser(env.DB, {
    id: userId,
    email: "owner@example.com",
    is_admin: 0,
    created_at: now,
    updated_at: now,
  });
  await insertClient(env.DB, {
    id: clientId,
    user_id: userId,
    platform: "wechat",
    status: "connected",
    label: null,
    credential_blob: null,
    key_id: null,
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
  await insertConversation(env.DB, {
    id: conversationId,
    client_id: clientId,
    type: "direct",
    external_id: "wechat-user-1",
    reply_to_user_id: "wechat-user-1",
    context_token: null,
    display_name: null,
    participants: "[]",
    created_at: now,
    updated_at: now,
  });
});

function baseMessage() {
  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    conversation_id: conversationId,
    client_id: clientId,
    content_type: "text",
    body: "hi",
    attachment_id: null,
    caption: null,
    sent_at: now,
    created_at: now,
  };
}

describe("messages outbound dedup: UNIQUE(client_id, idempotency_key)", () => {
  it("rejects a second outbound message with the same idempotency_key for the same client", async () => {
    const idempotencyKey = crypto.randomUUID();
    await insertMessage(env.DB, {
      ...baseMessage(),
      direction: "outbound",
      status: "sent",
      external_id: null,
      idempotency_key: idempotencyKey,
    });

    await expect(
      insertMessage(env.DB, {
        ...baseMessage(),
        direction: "outbound",
        status: "sent",
        external_id: null,
        idempotency_key: idempotencyKey,
      }),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });

  it("allows the same idempotency_key across two different clients (index is per-client)", async () => {
    // Different client_id (and its own conversation) — different partition
    // of the same partial unique index, must not collide.
    const otherUserId = crypto.randomUUID();
    const otherClientId = crypto.randomUUID();
    const otherConversationId = crypto.randomUUID();
    const now = Date.now();
    await insertUser(env.DB, {
      id: otherUserId,
      email: `owner-${otherUserId}@example.com`,
      is_admin: 0,
      created_at: now,
      updated_at: now,
    });
    await insertClient(env.DB, {
      id: otherClientId,
      user_id: otherUserId,
      platform: "wechat",
      status: "connected",
      label: null,
      credential_blob: null,
      key_id: null,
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
    await insertConversation(env.DB, {
      id: otherConversationId,
      client_id: otherClientId,
      type: "direct",
      external_id: "wechat-user-2",
      reply_to_user_id: "wechat-user-2",
      context_token: null,
      display_name: null,
      participants: "[]",
      created_at: now,
      updated_at: now,
    });

    const sharedKey = crypto.randomUUID();
    await insertMessage(env.DB, {
      ...baseMessage(),
      direction: "outbound",
      status: "sent",
      external_id: null,
      idempotency_key: sharedKey,
    });
    await expect(
      insertMessage(env.DB, {
        id: crypto.randomUUID(),
        conversation_id: otherConversationId,
        client_id: otherClientId,
        content_type: "text",
        body: "hi",
        attachment_id: null,
        caption: null,
        sent_at: Date.now(),
        created_at: Date.now(),
        direction: "outbound",
        status: "sent",
        external_id: null,
        idempotency_key: sharedKey,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("messages inbound dedup: UNIQUE(client_id, external_id)", () => {
  it("rejects a second inbound message with the same platform external_id for the same client", async () => {
    const externalId = crypto.randomUUID();
    await insertMessage(env.DB, {
      ...baseMessage(),
      direction: "inbound",
      status: "delivered",
      external_id: externalId,
      idempotency_key: null,
    });

    await expect(
      insertMessage(env.DB, {
        ...baseMessage(),
        direction: "inbound",
        status: "delivered",
        external_id: externalId,
        idempotency_key: null,
      }),
    ).rejects.toThrow(/UNIQUE constraint failed/i);
  });
});
