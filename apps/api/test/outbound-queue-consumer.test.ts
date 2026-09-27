import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { ACTIVE_INTERACTION_TTL_MS, insertClient, insertConversation, insertUser } from "@chat-gateway/core";
import { PlatformSendRejectedError } from "@chat-gateway/contracts/adapter";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import type { DeadLetterEnvelope, OutboundSendEnvelope } from "@chat-gateway/contracts/wire";
import { handleOutboundQueueBatch, isOutboundQueueBatch, type OutboundQueueConsumerEnv } from "../src/outbound-queue-consumer.js";

// T4.4 "Tests first" (implementation-plan.md): an adapter failing its first
// two attempts yields exactly one delivered message and a final `sent`
// status, the retry reusing the original `idempotency_key`; a permanently
// failing send reaches the DLQ and flips the message to `failed` with a
// surfaced reason; a send attempted while the client is `needs_reauth`
// fails fast rather than holding for the cooldown (§11).
//
// Unlike inbound-queue-consumer.test.ts, this consumer owns no D1 writes of
// its own — every write happens inside the real client-session-do.ts via
// `retryOutboundSend`/`markOutboundSendFailed` (design-spec §4: the API
// Worker only reaches a platform through the owning client's DO). So this
// file drives a REAL DO (`env.CLIENT_SESSION`), not a fake, and only fakes
// OUTBOUND_DLQ — same reasoning as OutboundQueueConsumerEnv's own header.

let userId: string;
let clientId: string;
let conversationId: string;

function fakeDlq() {
  const sent: DeadLetterEnvelope<OutboundSendEnvelope>[] = [];
  return {
    sent,
    send: (body: string) => {
      sent.push(JSON.parse(body) as DeadLetterEnvelope<OutboundSendEnvelope>);
      return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
    },
  };
}

/** Round-1 review regression fixture: a DLQ whose `send()` fails on its
 * first N calls, then succeeds — proves `giveUp()`'s DLQ-write-before-
 * status-flip ordering (outbound-queue-consumer.ts) actually recovers
 * rather than silently losing the failure reason. */
function flakyDlq(failTimes: number) {
  const sent: DeadLetterEnvelope<OutboundSendEnvelope>[] = [];
  let calls = 0;
  return {
    sent,
    send: (body: string) => {
      calls++;
      if (calls <= failTimes) return Promise.reject(new Error("simulated DLQ producer outage"));
      sent.push(JSON.parse(body) as DeadLetterEnvelope<OutboundSendEnvelope>);
      return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
    },
  };
}

function testEnv(
  dlq: ReturnType<typeof fakeDlq>,
  deferred: Array<{ body: string; delaySeconds: number | undefined }>,
): OutboundQueueConsumerEnv {
  return {
    CLIENT_SESSION: env.CLIENT_SESSION,
    OUTBOUND_DLQ: dlq,
    OUTBOUND_QUEUE: {
      send: (body: string, options?: QueueSendOptions) => {
        deferred.push({ body, delaySeconds: options?.delaySeconds });
        return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
      },
    },
  };
}

async function runBatch(bodies: { body: string; attempts: number }[], dlq: ReturnType<typeof fakeDlq>) {
  const batch = createMessageBatch<string>(
    "chat-gateway-outbound-dev",
    bodies.map((b, i) => ({ id: `q-${i}`, timestamp: new Date(), attempts: b.attempts, body: b.body })),
  );
  const ctx = createExecutionContext();
  const deferred: Array<{ body: string; delaySeconds: number | undefined }> = [];
  await handleOutboundQueueBatch(batch, testEnv(dlq, deferred));
  await waitOnExecutionContext(ctx);
  return { ...await getQueueResult(batch, ctx), deferred };
}

function stubFor(id: string) {
  return env.CLIENT_SESSION.getByName(id);
}

beforeEach(async () => {
  userId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  conversationId = crypto.randomUUID();
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.com`, is_admin: 0, created_at: now, updated_at: now });
  await insertClient(env.DB, {
    id: clientId,
    user_id: userId,
    platform: "wechat",
    status: "pairing",
    label: null,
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
  await insertConversation(env.DB, {
    id: conversationId,
    client_id: clientId,
    type: "direct",
    external_id: "wechat-user-1",
    reply_to_user_id: "wechat-user-1",
    context_token: "ctx-token-1",
    display_name: null,
    participants: "[]",
    created_at: now,
    updated_at: now,
  });
});

/** Produces a genuinely `queued` row + its real `OutboundSendEnvelope`, the
 * same way `client-session-do.test.ts`'s own outbound-fallback tests do —
 * driving the real inline-failure fallback rather than hand-constructing an
 * envelope that could drift from what the producer actually emits.
 * `adapter` is returned so a test can further script it (more injected
 * failures, a status change) before feeding the envelope to the consumer. */
async function seedQueuedSend(): Promise<{ adapter: MockAdapter; envelope: string; idempotencyKey: string }> {
  const stub = stubFor(clientId);
  const adapter = new MockAdapter();
  let capturedEnvelope: string | undefined;
  await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
    instance.configureAdapterFactory(() => adapter);
    instance.setOutboundQueueForTesting({
      send: (body: string) => {
        capturedEnvelope = body;
        return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
      },
    });
  });
  await stub.connectClient({ clientId, reason: "user_request" });

  const idempotencyKey = crypto.randomUUID();
  adapter.injectSendFailure(new Error("simulated inline failure"), 1);
  const result = await stub.send({
    clientId,
    conversationId,
    content: { type: "text", text: "hello" },
    idempotencyKey,
  });
  if (!result.ok || !result.queued) throw new Error("seedQueuedSend: expected a queued fallback");
  if (!capturedEnvelope) throw new Error("seedQueuedSend: no envelope captured");
  return { adapter, envelope: capturedEnvelope, idempotencyKey };
}

describe("handleOutboundQueueBatch", () => {
  it("keeps a rate-limited queued send retryable instead of acknowledging or dropping it", async () => {
    await env.DB.prepare("UPDATE clients SET send_rate_limit_per_minute = 1 WHERE id = ?").bind(clientId).run();
    const { envelope, idempotencyKey } = await seedQueuedSend();
    const delivery = await runBatch([{ body: envelope, attempts: 1 }], fakeDlq());
    expect(delivery.retryMessages).toHaveLength(0);
    expect(delivery.explicitAcks).toHaveLength(1);
    expect(delivery.deferred).toEqual([{ body: envelope, delaySeconds: expect.any(Number) }]);
    const row = await env.DB.prepare("SELECT status FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey).first<{ status: string }>();
    expect(row?.status).toBe("queued");
  });

  it("does not DLQ a rate-limited queued send merely because it reached the generic retry cap", async () => {
    await env.DB.prepare("UPDATE clients SET send_rate_limit_per_minute = 1 WHERE id = ?").bind(clientId).run();
    const { envelope, idempotencyKey } = await seedQueuedSend();
    const dlq = fakeDlq();
    const delivery = await runBatch([{ body: envelope, attempts: 3 }], dlq);
    expect(delivery.retryMessages).toHaveLength(0);
    expect(delivery.explicitAcks).toHaveLength(1);
    expect(delivery.deferred).toEqual([{ body: envelope, delaySeconds: expect.any(Number) }]);
    expect(dlq.sent).toHaveLength(0);
    const row = await env.DB.prepare("SELECT status FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey).first<{ status: string }>();
    expect(row?.status).toBe("queued");
  });

  it("an adapter failing its first two (queue-level) attempts yields exactly one delivered message and a final 'sent' status, reusing the idempotency_key throughout", async () => {
    const { adapter, envelope, idempotencyKey } = await seedQueuedSend();
    const dlq = fakeDlq();

    // First queue delivery also fails.
    adapter.injectSendFailure(new Error("simulated queue-delivery failure"), 1);
    const firstDelivery = await runBatch([{ body: envelope, attempts: 1 }], dlq);
    expect(firstDelivery.retryMessages).toHaveLength(1);
    expect(firstDelivery.explicitAcks).toHaveLength(0);
    expect(dlq.sent).toHaveLength(0);

    let row = await env.DB.prepare("SELECT status, idempotency_key FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string; idempotency_key: string }>();
    expect(row?.status).toBe("queued");
    expect(row?.idempotency_key).toBe(idempotencyKey);

    // Second queue delivery (the platform's own redelivery after retry())
    // succeeds — no more injected failures.
    const secondDelivery = await runBatch([{ body: envelope, attempts: 2 }], dlq);
    expect(secondDelivery.explicitAcks).toHaveLength(1);
    expect(secondDelivery.retryMessages).toHaveLength(0);
    expect(dlq.sent).toHaveLength(0);

    row = await env.DB.prepare("SELECT status, idempotency_key FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string; idempotency_key: string }>();
    expect(row?.status).toBe("sent");
    expect(row?.idempotency_key).toBe(idempotencyKey);

    const stub = env.CLIENT_SESSION.getByName(clientId);
    const state = await runInDurableObject<ClientSessionDO, Awaited<ReturnType<ClientSessionDO["getDebugStateForTesting"]>>>(stub, (instance) => instance.getDebugStateForTesting());
    expect(state.interestExpiresAt).toBeGreaterThanOrEqual(Date.now() + ACTIVE_INTERACTION_TTL_MS - 1_000);

    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("acks a delivered queued retry even if the optional reply-window renewal fails", async () => {
    const { envelope, idempotencyKey } = await seedQueuedSend();
    const stub = env.CLIENT_SESSION.getByName(clientId);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      // Deliberately exercise the post-delivery optimization boundary. This
      // is a runtime-only test seam: setInterestExpiry is private in the
      // production type but can fail at either DO storage/alarm call.
      (instance as unknown as { setInterestExpiry: () => Promise<void> }).setInterestExpiry = async () => {
        throw new Error("simulated reply-window persistence outage");
      };
    });

    const delivery = await runBatch([{ body: envelope, attempts: 1 }], fakeDlq());
    expect(delivery.explicitAcks).toHaveLength(1);
    expect(delivery.retryMessages).toHaveLength(0);
    const row = await env.DB.prepare("SELECT status FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey).first<{ status: string }>();
    expect(row?.status).toBe("sent");
  });

  it("a permanently failing send reaches the DLQ and flips the message to 'failed' with a surfaced reason", async () => {
    const { adapter, envelope, idempotencyKey } = await seedQueuedSend();
    const dlq = fakeDlq();

    // Enough failures to exhaust every queue-level attempt.
    adapter.injectSendFailure(new PlatformSendRejectedError(
      "iLink sendmessage failed: ret=-2; errmsg=rate limited",
      "iLink sendmessage failed: ret=-2; reason_hint=rate_limited",
    ), 10);

    let last: Awaited<ReturnType<typeof runBatch>> | undefined;
    for (let attempts = 1; attempts <= 3; attempts++) {
      last = await runBatch([{ body: envelope, attempts }], dlq);
    }

    expect(last?.explicitAcks).toHaveLength(1);
    expect(dlq.sent).toHaveLength(1);
    const entry = dlq.sent[0]!;
    expect(entry.stage).toBe("adapter");
    expect(entry.failure.code).toBe("platform_rejected");
    expect(entry.failure.retryable).toBe(true);
    expect(entry.failure.detail).toContain("ret=-2; errmsg=rate limited");
    expect(entry.payload.decoded?.idempotencyKey).toBe(idempotencyKey);
    expect(entry.sourceQueue).toBe("chat-gateway-outbound-sends");
    expect(entry.dlqQueue).toBe("chat-gateway-outbound-sends-dlq");

    const row = await env.DB.prepare("SELECT status, failure_code, failure_detail FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string; failure_code: string | null; failure_detail: string | null }>();
    expect(row?.status).toBe("failed");
    expect(row?.failure_code).toBe("platform_rejected");
    expect(row?.failure_detail).toBe("iLink sendmessage failed: ret=-2; reason_hint=rate_limited");
  });

  it("round-1 review regression: a DLQ-write failure during give-up is retried, not silently acked with the row stuck 'queued' and the reason lost", async () => {
    const { adapter, envelope, idempotencyKey } = await seedQueuedSend();
    // The DLQ write on the give-up delivery (attempts=3) fails once.
    const dlq = flakyDlq(1);
    adapter.injectSendFailure(new Error("permanently down"), 10);

    for (let attempts = 1; attempts <= 2; attempts++) {
      await runBatch([{ body: envelope, attempts }], dlq);
    }
    // The give-up delivery: giveUp() writes the DLQ record first (throws,
    // per flakyDlq's first failure) — must not reach markOutboundSendFailed
    // at all, so the row stays 'queued', not silently 'failed' with no DLQ
    // record (the exact bug this test guards against).
    const giveUpAttempt = await runBatch([{ body: envelope, attempts: 3 }], dlq);
    expect(giveUpAttempt.retryMessages).toHaveLength(1);
    expect(giveUpAttempt.explicitAcks).toHaveLength(0);
    expect(dlq.sent).toHaveLength(0);

    let row = await env.DB.prepare("SELECT status, failure_detail FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string; failure_detail: string | null }>();
    expect(row?.status).toBe("queued");

    // Redelivery: DLQ write now succeeds, and the row finally flips.
    const redelivery = await runBatch([{ body: envelope, attempts: 4 }], dlq);
    expect(redelivery.explicitAcks).toHaveLength(1);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]!.failure.code).toBe("platform_rejected");

    row = await env.DB.prepare("SELECT status, failure_detail FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string; failure_detail: string | null }>();
    expect(row?.status).toBe("failed");
    expect(row?.failure_detail).toBeNull();
  });

  it("a send attempted while the client is needs_reauth fails fast — DLQ'd and 'failed' on the first delivery, not after exhausting attempts (§11)", async () => {
    const { envelope, idempotencyKey } = await seedQueuedSend();
    const stub = stubFor(clientId);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setStatusForTesting("needs_reauth"));

    const dlq = fakeDlq();
    const result = await runBatch([{ body: envelope, attempts: 1 }], dlq);

    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]!.failure.code).toBe("client_needs_reauth");
    expect(dlq.sent[0]!.failure.retryable).toBe(false);
    // One delivery, not MAX_ATTEMPTS (3) — the fail-fast rule.
    expect(dlq.sent[0]!.attempts).toBe(1);

    const row = await env.DB.prepare("SELECT status FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string }>();
    expect(row?.status).toBe("failed");
  });

  it("an undecodable body routes to the DLQ (stage 'decode') and is acked, not retried", async () => {
    const dlq = fakeDlq();
    const result = await runBatch([{ body: "{not json", attempts: 1 }], dlq);
    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]!.stage).toBe("decode");
    expect(dlq.sent[0]!.failure.retryable).toBe(false);
    expect(dlq.sent[0]!.payload.decoded).toBeUndefined();
  });

  it("a well-formed-JSON body missing a required field routes to the DLQ (stage 'validate') and is acked", async () => {
    const dlq = fakeDlq();
    const malformed = JSON.stringify({ v: 1, kind: "outbound_send", clientId, conversationId });
    const result = await runBatch([{ body: malformed, attempts: 1 }], dlq);
    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]!.stage).toBe("validate");
    expect(dlq.sent[0]!.failure.code).toBe("malformed");
  });
});

describe("isOutboundQueueBatch", () => {
  it("matches every environment's outbound queue name and rejects inbound ones", () => {
    expect(isOutboundQueueBatch({ queue: "chat-gateway-outbound-dev" })).toBe(true);
    expect(isOutboundQueueBatch({ queue: "chat-gateway-outbound-staging" })).toBe(true);
    expect(isOutboundQueueBatch({ queue: "chat-gateway-outbound-prod" })).toBe(true);
    expect(isOutboundQueueBatch({ queue: "chat-gateway-inbound-dev" })).toBe(false);
  });
});
