import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { insertClient, insertUser, insertWebhookSubscription } from "@chat-gateway/core";
import { beforeEach, describe, expect, it } from "vitest";
import { handleInboundQueueBatch, type InboundQueueConsumerEnv } from "../src/inbound-queue-consumer.js";
import type { DeadLetterEnvelope, InboundEventEnvelope } from "@chat-gateway/contracts/wire";

// T3.4 "Tests first" (real local Queues [MessageBatch/ack/retry simulation,
// via cloudflare:test's createMessageBatch/getQueueResult] + real D1): 1,000
// mock messages across 20 conversations is contracts/wire.queue-
// sufficiency.test.ts's job (a sim-queue + node:sqlite proof that C1.5's
// envelope shape is sufficient at all) — this file is the same three
// assertions against the REAL consumer (handleInboundQueueBatch) and REAL
// D1, at a scale that keeps a single test run fast rather than
// re-proving 1,000-message throughput a second time.

let userId: string;
let clientId: string;

function fakeDlq() {
  const sent: DeadLetterEnvelope[] = [];
  return {
    sent,
    send: (body: string) => {
      sent.push(JSON.parse(body) as DeadLetterEnvelope);
      return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
    },
  };
}

function testEnv(dlq: ReturnType<typeof fakeDlq>, fetchImpl?: typeof fetch): InboundQueueConsumerEnv {
  return { DB: env.DB, INBOUND_DLQ: dlq, CLIENT_SESSION: env.CLIENT_SESSION, fetchImpl };
}

function makeEnvelope(index: number, conversationCount: number): InboundEventEnvelope {
  const conversationIndex = index % conversationCount;
  const sentAt = 1_760_000_000_000 + index * 1000;
  return {
    v: 1,
    kind: "inbound_message",
    envelopeId: `env-${index}`,
    clientId,
    userId,
    platform: "wechat",
    conversation: {
      externalId: `wx-conv-${conversationIndex}`,
      type: conversationIndex % 3 === 0 ? "group" : "direct",
      replyToUserExternalId: `wx-bot-${conversationIndex}`,
      displayName: `Conversation ${conversationIndex}`,
      participantExternalIds: [`wx-user-${conversationIndex}`],
    },
    fromContactExternalId: `wx-user-${conversationIndex}`,
    message: {
      externalId: `wx-msg-${index}`,
      contentType: "text",
      body: `message ${index}`,
      sentAt,
    },
    contextToken: `ctx-${conversationIndex}-${index}`,
    receivedAt: sentAt + 25,
    producer: { incarnation: 1, cycle: Math.floor(index / 10), producedAt: sentAt + 30 },
  };
}

async function runBatch(bodies: string[], dlq: ReturnType<typeof fakeDlq>, attempts = 1, fetchImpl?: typeof fetch) {
  const batch = createMessageBatch<string>(
    "chat-gateway-inbound-dev",
    bodies.map((body, i) => ({ id: `q-${i}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await handleInboundQueueBatch(batch, testEnv(dlq, fetchImpl));
  await waitOnExecutionContext(ctx);
  return getQueueResult(batch, ctx);
}

beforeEach(async () => {
  userId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.com`, is_admin: 0, created_at: now, updated_at: now });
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
});

describe("handleInboundQueueBatch — exactly-once persistence across a batch", () => {
  it("persists a pre-staged inbound R2 attachment and links the received message to it", async () => {
    const envelope = makeEnvelope(1, 1);
    envelope.message = {
      ...envelope.message,
      contentType: "file",
      body: undefined,
      attachment: {
        attachmentId: "inbound-attachment",
        contentType: "application/octet-stream",
        sizeBytes: 12,
        r2Key: `${clientId}/inbound-attachment`,
      },
    };
    const dlq = fakeDlq();
    await runBatch([JSON.stringify(envelope)], dlq);
    const attachment = await env.DB.prepare("SELECT id, r2_key, size_bytes FROM attachments WHERE id = ?")
      .bind("inbound-attachment").first<{ id: string; r2_key: string; size_bytes: number }>();
    expect(attachment).toEqual({ id: "inbound-attachment", r2_key: `${clientId}/inbound-attachment`, size_bytes: 12 });
    const message = await env.DB.prepare("SELECT attachment_id FROM messages WHERE client_id = ? AND external_id = ?")
      .bind(clientId, envelope.message.externalId).first<{ attachment_id: string | null }>();
    expect(message?.attachment_id).toBe("inbound-attachment");
  });

  it("100 messages across 5 conversations land exactly once each, deduped by C1.1's UNIQUE(client_id, external_id)", async () => {
    const MESSAGE_COUNT = 100;
    const CONVERSATION_COUNT = 5;
    const envelopes = Array.from({ length: MESSAGE_COUNT }, (_, i) => makeEnvelope(i, CONVERSATION_COUNT));

    // 20 redeliveries: the same platform message, a fresh envelopeId — what
    // at-least-once queue delivery actually looks like.
    const redeliveries = Array.from({ length: 20 }, (_, i) => {
      const source = envelopes[i * 4]!;
      return { ...source, envelopeId: `${source.envelopeId}-redelivery` };
    });

    const bodies = [...envelopes, ...redeliveries].map((e) => JSON.stringify(e));
    // Shuffle (fixed order swap) so redeliveries interleave with fresh
    // traffic rather than trailing it, matching real unordered delivery.
    for (let i = bodies.length - 1; i > 0; i--) {
      const j = (i * 7919) % (i + 1);
      [bodies[i], bodies[j]] = [bodies[j]!, bodies[i]!];
    }

    const dlq = fakeDlq();
    const result = await runBatch(bodies, dlq);

    expect(dlq.sent).toHaveLength(0);
    expect(result.explicitAcks).toHaveLength(bodies.length);
    expect(result.retryMessages).toHaveLength(0);

    const messageCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE client_id = ?")
      .bind(clientId)
      .first<{ n: number }>();
    const distinctExternal = await env.DB.prepare(
      "SELECT COUNT(DISTINCT external_id) AS n FROM messages WHERE client_id = ?",
    )
      .bind(clientId)
      .first<{ n: number }>();
    expect(messageCount?.n).toBe(MESSAGE_COUNT);
    expect(distinctExternal?.n).toBe(MESSAGE_COUNT);

    const conversationCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM conversations WHERE client_id = ?")
      .bind(clientId)
      .first<{ n: number }>();
    expect(conversationCount?.n).toBe(CONVERSATION_COUNT);

    const contactCount = await env.DB.prepare("SELECT COUNT(*) AS n FROM contacts_cache WHERE client_id = ?")
      .bind(clientId)
      .first<{ n: number }>();
    expect(contactCount?.n).toBe(CONVERSATION_COUNT);
  });

  it("leaves each conversation's context_token reflecting its most recent inbound message, under shuffled delivery", async () => {
    const MESSAGE_COUNT = 40;
    const CONVERSATION_COUNT = 4;
    const envelopes = Array.from({ length: MESSAGE_COUNT }, (_, i) => makeEnvelope(i, CONVERSATION_COUNT));

    const expected = new Map<string, { sentAt: number; token: string }>();
    for (const e of envelopes) {
      const key = e.conversation.externalId;
      const current = expected.get(key);
      if (!current || e.message.sentAt > current.sentAt) {
        expected.set(key, { sentAt: e.message.sentAt, token: e.contextToken! });
      }
    }

    const bodies = envelopes.map((e) => JSON.stringify(e));
    for (let i = bodies.length - 1; i > 0; i--) {
      const j = (i * 6151) % (i + 1);
      [bodies[i], bodies[j]] = [bodies[j]!, bodies[i]!];
    }

    const dlq = fakeDlq();
    await runBatch(bodies, dlq);

    const rows = await env.DB.prepare("SELECT external_id, context_token FROM conversations WHERE client_id = ?")
      .bind(clientId)
      .all<{ external_id: string; context_token: string | null }>();
    expect(rows.results).toHaveLength(CONVERSATION_COUNT);
    for (const row of rows.results) {
      expect(row.context_token).toBe(expected.get(row.external_id)!.token);
    }
  });

  it("keeps a group reply target paired with the newest context token", async () => {
    const older = makeEnvelope(1, 1);
    older.conversation = { ...older.conversation, type: "group", externalId: "wx-group-1", replyToUserExternalId: "old-bot" };
    older.contextToken = "old-context";
    older.message = { ...older.message, externalId: "old-message", sentAt: 100 };
    const newer = {
      ...older,
      envelopeId: "new-envelope",
      conversation: { ...older.conversation, replyToUserExternalId: "new-bot" },
      contextToken: "new-context",
      message: { ...older.message, externalId: "new-message", sentAt: 200 },
    };

    const dlq = fakeDlq();
    await runBatch([JSON.stringify(newer), JSON.stringify(older)], dlq);
    const row = await env.DB.prepare(
      "SELECT external_id, reply_to_user_id, context_token FROM conversations WHERE client_id = ?",
    ).bind(clientId).first<{ external_id: string; reply_to_user_id: string | null; context_token: string | null }>();
    expect(row).toEqual({ external_id: "wx-group-1", reply_to_user_id: "new-bot", context_token: "new-context" });
  });
});

describe("handleInboundQueueBatch — conversations.participants accumulates senders, never clobbers (T3.4 review round 1 regression)", () => {
  it("three different senders messaging the same conversation end up all three in participants, not just the last", async () => {
    const base = makeEnvelope(0, 1);
    const fromA = { ...base, envelopeId: "env-a", fromContactExternalId: "wx-user-a", conversation: { ...base.conversation, participantExternalIds: ["wx-user-a"] }, message: { ...base.message, externalId: "wx-msg-a" } };
    const fromB = { ...base, envelopeId: "env-b", fromContactExternalId: "wx-user-b", conversation: { ...base.conversation, participantExternalIds: ["wx-user-b"] }, message: { ...base.message, externalId: "wx-msg-b" } };
    const fromCAgain = { ...base, envelopeId: "env-c", fromContactExternalId: "wx-user-c", conversation: { ...base.conversation, participantExternalIds: ["wx-user-c"] }, message: { ...base.message, externalId: "wx-msg-c" } };
    // A re-observation of A: proves the union is also idempotent, not just additive.
    const fromAAgain = { ...base, envelopeId: "env-a2", fromContactExternalId: "wx-user-a", conversation: { ...base.conversation, participantExternalIds: ["wx-user-a"] }, message: { ...base.message, externalId: "wx-msg-a2" } };

    const dlq = fakeDlq();
    await runBatch([fromA, fromB, fromCAgain, fromAAgain].map((e) => JSON.stringify(e)), dlq);

    expect(dlq.sent).toHaveLength(0);
    const row = await env.DB.prepare("SELECT participants FROM conversations WHERE client_id = ? AND external_id = ?")
      .bind(clientId, base.conversation.externalId)
      .first<{ participants: string }>();
    const participants = JSON.parse(row!.participants) as string[];
    expect(new Set(participants)).toEqual(new Set(["wx-user-a", "wx-user-b", "wx-user-c"]));
    expect(participants).toHaveLength(3);
  });
});

describe("handleInboundQueueBatch — poisoned messages reach the DLQ without blocking the queue", () => {
  it("an undecodable body is DLQ'd at the decode stage and acked, healthy neighbours still persist", async () => {
    const healthy = makeEnvelope(0, 1);
    const bodies = [
      JSON.stringify(healthy),
      '{"v":1,"kind":"inbound_message","clientId":"not valid json',
    ];

    const dlq = fakeDlq();
    const result = await runBatch(bodies, dlq);

    expect(result.explicitAcks).toHaveLength(2);
    expect(result.retryMessages).toHaveLength(0);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]!.stage).toBe("decode");
    expect(dlq.sent[0]!.failure.code).toBe("malformed");
    expect(dlq.sent[0]!.failure.retryable).toBe(false);
    expect(dlq.sent[0]!.payload.decoded).toBeUndefined();
    expect(atob(dlq.sent[0]!.payload.raw)).toBe(bodies[1]);

    const healthyRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE client_id = ? AND external_id = ?")
      .bind(clientId, healthy.message.externalId)
      .first<{ n: number }>();
    expect(healthyRow?.n).toBe(1);
  });

  it("a well-formed-JSON but undedupable envelope (no message.externalId) is DLQ'd at the validate stage, never inserted with a NULL external_id", async () => {
    const malformed: Omit<InboundEventEnvelope, "message"> & { message: Omit<InboundEventEnvelope["message"], "externalId"> } = {
      v: 1,
      kind: "inbound_message",
      envelopeId: "env-poison",
      clientId,
      userId,
      platform: "wechat",
      conversation: { externalId: "wx-conv-poison", type: "direct" },
      fromContactExternalId: "wx-user-poison",
      message: { contentType: "text", body: "no external id", sentAt: 1_760_000_000_000 },
      receivedAt: 1_760_000_000_000,
      producer: { incarnation: 1, cycle: 0, producedAt: 1_760_000_000_000 },
    };

    const dlq = fakeDlq();
    const result = await runBatch([JSON.stringify(malformed)], dlq);

    expect(result.explicitAcks).toHaveLength(1);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]!.stage).toBe("validate");
    expect(dlq.sent[0]!.payload.decoded).toBeDefined();
    expect(dlq.sent[0]!.payload.originalEnvelopeId).toBe("env-poison");
    expect(dlq.sent[0]!.payload.clientId).toBe(clientId);

    const nullExternal = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM messages WHERE client_id = ? AND external_id IS NULL",
    )
      .bind(clientId)
      .first<{ n: number }>();
    expect(nullExternal?.n).toBe(0);
  });

  it("a message that exceeds max attempts without persisting is DLQ'd at the persist stage instead of retried forever", async () => {
    // clientId with no D1 row at all: the FK on messages.client_id makes
    // every insert attempt fail, so this exercises the "give up after N
    // attempts" path deterministically rather than needing to inject a
    // fault into the DB layer itself.
    const orphanClientId = crypto.randomUUID();
    const envelope = makeEnvelope(0, 1);
    envelope.clientId = orphanClientId;

    const batch = createMessageBatch<string>("chat-gateway-inbound-dev", [
      { id: "q-1", timestamp: new Date(), attempts: 3, body: JSON.stringify(envelope) },
    ]);
    const ctx = createExecutionContext();
    const dlq = fakeDlq();
    await handleInboundQueueBatch(batch, testEnv(dlq));
    await waitOnExecutionContext(ctx);
    const result = await getQueueResult(batch, ctx);

    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]!.stage).toBe("persist");
    expect(dlq.sent[0]!.failure.code).toBe("persistence_failed");
    expect(dlq.sent[0]!.attempts).toBe(3);
  });

  it("a message below max attempts that fails to persist is retried, not DLQ'd", async () => {
    const orphanClientId = crypto.randomUUID();
    const envelope = makeEnvelope(0, 1);
    envelope.clientId = orphanClientId;

    const batch = createMessageBatch<string>("chat-gateway-inbound-dev", [
      { id: "q-1", timestamp: new Date(), attempts: 1, body: JSON.stringify(envelope) },
    ]);
    const ctx = createExecutionContext();
    const dlq = fakeDlq();
    await handleInboundQueueBatch(batch, testEnv(dlq));
    await waitOnExecutionContext(ctx);
    const result = await getQueueResult(batch, ctx);

    expect(result.explicitAcks).toHaveLength(0);
    expect(result.retryMessages).toHaveLength(1);
    expect(dlq.sent).toHaveLength(0);
  });

  it("a failing webhook retries and then DLQs/disables its endpoint without rolling back the persisted message", async () => {
    const subscriptionId = crypto.randomUUID();
    await insertWebhookSubscription(env.DB, {
      id: subscriptionId, user_id: userId, url: "https://hooks.example/failing", secret: "whsec", events: JSON.stringify(["message.received"]), active: 1, created_at: Date.now(),
    });
    const envelope = makeEnvelope(91, 1);
    const failingFetch: typeof fetch = async () => new Response(null, { status: 503 });
    const dlq = fakeDlq();

    const first = await runBatch([JSON.stringify(envelope)], dlq, 1, failingFetch);
    expect(first.retryMessages).toHaveLength(1);
    const persisted = await env.DB.prepare("SELECT id FROM messages WHERE client_id = ? AND external_id = ?")
      .bind(clientId, envelope.message.externalId).first<{ id: string }>();
    expect(persisted?.id).toBeTruthy();

    const final = await runBatch([JSON.stringify(envelope)], dlq, 3, failingFetch);
    expect(final.explicitAcks).toHaveLength(1);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]!.stage).toBe("webhook");
    const subscription = await env.DB.prepare("SELECT active FROM webhook_subscriptions WHERE id = ?").bind(subscriptionId).first<{ active: number }>();
    expect(subscription?.active).toBe(0);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE client_id = ? AND external_id = ?")
      .bind(clientId, envelope.message.externalId).first<{ n: number }>();
    expect(count?.n).toBe(1);
  });
});

describe("handleInboundQueueBatch — redelivery dedup is a success, not a failure", () => {
  it("a redelivered message (fresh envelopeId, same external_id) is acked, not retried or DLQ'd", async () => {
    const envelope = makeEnvelope(0, 1);
    const redelivery = { ...envelope, envelopeId: `${envelope.envelopeId}-redelivery` };

    const dlq = fakeDlq();
    const result = await runBatch([JSON.stringify(envelope), JSON.stringify(redelivery)], dlq);

    expect(result.explicitAcks).toHaveLength(2);
    expect(result.retryMessages).toHaveLength(0);
    expect(dlq.sent).toHaveLength(0);

    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE client_id = ? AND external_id = ?")
      .bind(clientId, envelope.message.externalId)
      .first<{ n: number }>();
    expect(row?.n).toBe(1);
  });
});
