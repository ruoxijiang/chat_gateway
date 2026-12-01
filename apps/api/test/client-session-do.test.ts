import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { ACTIVE_INTERACTION_TTL_MS, encryptCredential, generateMasterKeyMaterial, getAttachment, getClient, insertAttachment, insertClient, insertConversation, insertUser } from "@chat-gateway/core";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import type { AttachmentRef, InboundMessage, OutboundContent, PairingSession, ReplyTarget } from "@chat-gateway/contracts/adapter";
import type { InboundEventEnvelope, OutboundSendEnvelope } from "@chat-gateway/contracts/wire";

type DebugState = Awaited<ReturnType<ClientSessionDO["getDebugStateForTesting"]>>;

// T3.2 "Tests first": every C1.5 RPC round-trips with contract-shaped
// args/results; an eviction-simulation test proves credentials, poll
// cursor, pairing state, health counters, and rate-limit counters survive;
// getHealth() returns the §13 triple; the throttled health write-through
// fires on transition and on interval, not per cycle.

let userId: string;
let clientId: string;
let conversationId: string;

async function seedClient(overrides: Partial<Parameters<typeof insertClient>[1]> = {}) {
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
    ...overrides,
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
}

function stubFor(id: string) {
  return env.CLIENT_SESSION.getByName(id);
}

/** Injects a fresh MockAdapter into the DO instance the stub currently
 * addresses. Must be called (again, after any eviction) before an RPC that
 * needs the adapter — the factory is heap-only by design (never persisted;
 * `configureAdapterFactory()`'s own doc comment, client-session-do.ts). */
async function injectMockAdapter(
  stub: ReturnType<typeof stubFor>,
  options?: ConstructorParameters<typeof MockAdapter>[0],
) {
  await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
    instance.configureAdapterFactory(() => new MockAdapter(options));
  });
}

/** T3.4: `scriptInbound()` delivers synchronously to the DO's registered
 * onInboundMessage handler, which does real `ctx.storage` I/O
 * (enqueueInboundEvent → resolveUserId's storage.put). Workers' actor model
 * scopes I/O objects to the Durable Object whose context is currently
 * active — calling `adapter.scriptInbound()` directly from the test file's
 * own top-level context (as opposed to from inside a `runInDurableObject`
 * callback) throws "Cannot perform I/O on behalf of a different Durable
 * Object" even though `adapter` is the identical JS object either way
 * (confirmed empirically: this is what motivated adding this helper). */
async function scriptInboundInDO(
  stub: ReturnType<typeof stubFor>,
  adapter: MockAdapter,
  messages: Parameters<MockAdapter["scriptInbound"]>[0],
) {
  await runInDurableObject<ClientSessionDO, void>(stub, () => adapter.scriptInbound(messages));
}

beforeEach(() => {
  userId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  conversationId = crypto.randomUUID();
});

describe("connectClient", () => {
  it("round-trips: connects a client with stored credentials via the injected adapter", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);

    const result = await stub.connectClient({ clientId, reason: "user_request" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.status.state).toBe("connected");
    expect(result.incarnation).toBe(1);
  });

  it("client_wrong_state when the client has never been paired (no credential_blob)", async () => {
    await seedClient({ credential_blob: null, key_id: null });
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);

    const result = await stub.connectClient({ clientId, reason: "user_request" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("client_wrong_state");
    expect(result.error.retryable).toBe(false);
  });

  it("client_not_found for a clientId with no D1 row", async () => {
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    const result = await stub.connectClient({ clientId, reason: "user_request" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("client_not_found");
  });

  it("deactivation fence rejects both reconnect and a new pairing attempt", async () => {
    await seedClient();
    await env.DB.prepare("UPDATE users SET disabled = 1 WHERE id = ?").bind(userId).run();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);

    const reconnect = await stub.connectClient({ clientId, reason: "user_request" });
    expect(reconnect).toMatchObject({ ok: false, error: { code: "client_wrong_state", retryable: false } });
    const pairing = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(pairing).toMatchObject({ ok: false, error: { code: "client_wrong_state", retryable: false } });
  });

  it("client_not_found when a second clientId is sent to a DO instance already bound to a different one", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const otherClientId = crypto.randomUUID();
    const result = await stub.connectClient({ clientId: otherClientId, reason: "user_request" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("client_not_found");
  });

  it("selects the adapter from the persisted client platform, never a composition default", async () => {
    await seedClient({ platform: "telegram" });
    const stub = stubFor(clientId);
    let selectedPlatform: string | undefined;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory((platform) => {
        selectedPlatform = platform;
        return new MockAdapter({ platform });
      });
    });

    await expect(stub.connectClient({ clientId, reason: "user_request" })).resolves.toMatchObject({ ok: true });
    expect(selectedPlatform).toBe("telegram");
  });

  it("single-flights async platform selection across concurrent connects", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    let constructions = 0;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        constructions += 1;
        return new MockAdapter();
      });
    });

    await expect(Promise.all([
      stub.connectClient({ clientId, reason: "user_request" }),
      stub.connectClient({ clientId, reason: "user_request" }),
    ])).resolves.toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
    ]);
    expect(constructions).toBe(1);
  });
});

describe("T11.3 DO duration telemetry", () => {
  it("writes an alarm-wall-time sample keyed by the persisted client ID", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const samples: AnalyticsEngineDataPoint[] = [];
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => new MockAdapter());
      instance.setObservabilityForTesting({ writeDataPoint: (sample) => samples.push(sample ?? {}) });
    });
    await stub.connectClient({ clientId, reason: "user_request" });
    await runDurableObjectAlarm(stub);
    expect(samples).toEqual([expect.objectContaining({
      indexes: [clientId],
      blobs: ["do_alarm_duration"],
      doubles: [expect.any(Number)],
    })]);
  });
});

describe("disconnect", () => {
  it("user_removed transitions status to disconnected", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.disconnect({ clientId, reason: "user_removed" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.status.state).toBe("disconnected");
  });

  it("idle does not change status — the client stays logically connected (§4.2 cost ladder)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.disconnect({ clientId, reason: "idle" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.status.state).toBe("connected");
  });

  it("shutdown does not change status either — same DO-lifecycle path as idle (review round 1, T3.2: was untested)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.disconnect({ clientId, reason: "shutdown" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.status.state).toBe("connected");
  });
});

describe("send", () => {
  async function connectedStub() {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });
    return stub;
  }

  it("round-trips a send against MockAdapter and persists a messages row", async () => {
    const stub = await connectedStub();
    const idempotencyKey = crypto.randomUUID();
    const result = await stub.send({
      clientId,
      conversationId,
      content: { type: "text", text: "hello" },
      idempotencyKey,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.deduplicated).toBe(false);
    expect(result.queued).toBe(false);
    expect(typeof result.messageId).toBe("string");
  });

  it("deduplicates a repeated idempotencyKey without a second adapter call", async () => {
    const stub = await connectedStub();
    const idempotencyKey = crypto.randomUUID();
    const first = await stub.send({
      clientId,
      conversationId,
      content: { type: "text", text: "hello" },
      idempotencyKey,
    });
    expect(first.ok).toBe(true);
    const second = await stub.send({
      clientId,
      conversationId,
      content: { type: "text", text: "a different body — must not matter" },
      idempotencyKey,
    });
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("unreachable");
    expect(second.deduplicated).toBe(true);
    expect(second.messageId).toBe(first.messageId);
  });

  it("client_needs_reauth fails fast rather than holding for the cooldown (§11)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    // Establish clientId via a real connectClient() first (needs_reauth is
    // reached from an already-connected state in reality, via T3.3's poll
    // loop — never via connectClient() itself, which MockAdapter always
    // resolves to "connected").
    await stub.connectClient({ clientId, reason: "user_request" });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setStatusForTesting("needs_reauth"));

    const result = await stub.send({
      clientId,
      conversationId,
      content: { type: "text", text: "hi" },
      idempotencyKey: crypto.randomUUID(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("client_needs_reauth");
  });

  it("two concurrent sends with the same idempotencyKey reach the platform exactly once (review round 1, T3.2)", async () => {
    // Without send()'s single-flight guard, both calls could pass the "no
    // existing row" dedup check before either insertMessage() lands, since
    // the check-then-act sequence spans multiple awaits and Workers RPC lets
    // a second call's continuation run while the first is suspended.
    await seedClient();
    const stub = stubFor(clientId);

    let sendMessageCalls = 0;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const adapter = new MockAdapter();
        const original = adapter.sendMessage.bind(adapter);
        adapter.sendMessage = (...args: Parameters<typeof original>) => {
          sendMessageCalls++;
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              original(...args).then(resolve, reject);
            }, 30);
          });
        };
        return adapter;
      });
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    const idempotencyKey = crypto.randomUUID();
    const [first, second] = await Promise.all([
      stub.send({ clientId, conversationId, content: { type: "text", text: "a" }, idempotencyKey }),
      stub.send({ clientId, conversationId, content: { type: "text", text: "b" }, idempotencyKey }),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("unreachable");
    expect(first.messageId).toBe(second.messageId);
    expect(sendMessageCalls).toBe(1);

    const row = await env.DB.prepare(
      "SELECT COUNT(*) as n FROM messages WHERE client_id = ? AND idempotency_key = ?",
    )
      .bind(clientId, idempotencyKey)
      .first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it("threads the persisted reply target and context token to every platform send", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    let target: unknown;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const adapter = new MockAdapter();
        const original = adapter.sendMessage.bind(adapter);
        adapter.sendMessage = (...args: Parameters<typeof original>) => {
          target = args[0];
          return original(...args);
        };
        return adapter;
      });
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.send({
      clientId,
      conversationId,
      content: { type: "text", text: "reply" },
      idempotencyKey: crypto.randomUUID(),
    });

    expect(result.ok).toBe(true);
    expect(target).toEqual({
      conversationExternalId: "wechat-user-1",
      conversationType: "direct",
      replyToUserExternalId: "wechat-user-1",
      contextToken: "ctx-token-1",
    });
  });
});

describe("send() — outbound queue fallback (T4.4, design-spec §10)", () => {
  function capturingQueue() {
    const sent: string[] = [];
    return {
      sent,
      send: (body: string) => {
        sent.push(body);
        return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
      },
    };
  }

  it("an inline adapter failure falls back to a queued row and a well-formed OutboundSendEnvelope, not platform_rejected", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    adapter.injectSendFailure(new Error("simulated platform outage"), 1);
    const queue = capturingQueue();

    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setOutboundQueueForTesting(queue);
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    const idempotencyKey = crypto.randomUUID();
    const result = await stub.send({
      clientId,
      conversationId,
      content: { type: "text", text: "hello" },
      idempotencyKey,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.queued).toBe(true);
    expect(result.deduplicated).toBe(false);
    expect(result.externalId).toBeUndefined();

    const row = await env.DB.prepare("SELECT status, idempotency_key, body FROM messages WHERE id = ?")
      .bind(result.messageId)
      .first<{ status: string; idempotency_key: string; body: string | null }>();
    expect(row?.status).toBe("queued");
    expect(row?.idempotency_key).toBe(idempotencyKey);
    expect(row?.body).toBe("hello");

    expect(queue.sent).toHaveLength(1);
    const envelope = JSON.parse(queue.sent[0]!) as OutboundSendEnvelope;
    expect(envelope.kind).toBe("outbound_send");
    expect(envelope.clientId).toBe(clientId);
    expect(envelope.conversationId).toBe(conversationId);
    expect(envelope.idempotencyKey).toBe(idempotencyKey);
    expect(envelope.messageId).toBe(result.messageId);
    expect(envelope.content).toEqual({ type: "text", text: "hello" });
    expect(envelope.requestedBy).toEqual({ actorType: "user", actorId: userId });
  });
});

describe("retryOutboundSend / markOutboundSendFailed (T4.4)", () => {
  /** Drives send() through the exact same inline-failure fallback the
   * previous describe block proves, to reach a genuinely `queued` row —
   * the only way one is ever created — without duplicating that shape by
   * hand. */
  async function queuedSend(adapter: MockAdapter, stub: ReturnType<typeof stubFor>) {
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
    });
    await stub.connectClient({ clientId, reason: "user_request" });
    const idempotencyKey = crypto.randomUUID();
    adapter.injectSendFailure(new Error("simulated"), 1);
    const result = await stub.send({
      clientId,
      conversationId,
      content: { type: "text", text: "hi" },
      idempotencyKey,
    });
    if (!result.ok) throw new Error("unreachable");
    return { messageId: result.messageId, idempotencyKey };
  }

  it("a successful redelivery wins the guarded transition and reports delivered:true", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const { idempotencyKey } = await queuedSend(adapter, stub);

    const result = await stub.retryOutboundSend({
      clientId,
      conversationId,
      idempotencyKey,
      content: { type: "text", text: "hi" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.delivered).toBe(true);
    expect(typeof result.externalId).toBe("string");

    const row = await env.DB.prepare("SELECT status, external_id FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string; external_id: string | null }>();
    expect(row?.status).toBe("sent");
    expect(row?.external_id).toBe(result.externalId);
  });

  it("two genuinely concurrent retryOutboundSend calls for the same idempotencyKey reach the platform exactly once (round-1 review: mirrors send()'s inFlightSends proof, for inFlightRetries)", async () => {
    // Without retryOutboundSend()'s single-flight guard, both calls could
    // pass the "still queued" pre-check before either guarded UPDATE lands
    // — the check-then-act sequence spans multiple awaits, and Workers RPC
    // lets a second call's continuation run while the first is suspended
    // (the exact race send()'s own inFlightSends guard closes, T3.2 review
    // round 1). A real duplicate platform send, not just a duplicate D1
    // write, is what this proves against.
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const { idempotencyKey } = await queuedSend(adapter, stub);

    let sendMessageCalls = 0;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const original = adapter.sendMessage.bind(adapter);
        adapter.sendMessage = (...args: Parameters<typeof original>) => {
          sendMessageCalls++;
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              original(...args).then(resolve, reject);
            }, 30);
          });
        };
        return adapter;
      });
    });

    const [first, second] = await Promise.all([
      stub.retryOutboundSend({ clientId, conversationId, idempotencyKey, content: { type: "text", text: "hi" } }),
      stub.retryOutboundSend({ clientId, conversationId, idempotencyKey, content: { type: "text", text: "hi" } }),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("unreachable");
    expect(sendMessageCalls).toBe(1);
    // Both calls observe the identical outcome — inFlightRetries means the
    // second caller awaits the *same* in-flight attempt rather than racing
    // it (same shape as send()'s inFlightSends proof just above: both
    // callers get one shared result, not "one wins, one loses").
    expect(first.delivered).toBe(true);
    expect(second.delivered).toBe(true);
    expect(first.externalId).toBe(second.externalId);

    const row = await env.DB.prepare("SELECT status FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string }>();
    expect(row?.status).toBe("sent");
  });

  it("a redelivery after the row already left 'queued' reports delivered:false without a second adapter call", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const { idempotencyKey } = await queuedSend(adapter, stub);

    let sendMessageCalls = 0;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const original = adapter.sendMessage.bind(adapter);
        adapter.sendMessage = (...args: Parameters<typeof original>) => {
          sendMessageCalls++;
          return original(...args);
        };
        return adapter;
      });
    });

    const first = await stub.retryOutboundSend({
      clientId,
      conversationId,
      idempotencyKey,
      content: { type: "text", text: "hi" },
    });
    expect(first.ok && first.delivered).toBe(true);

    const second = await stub.retryOutboundSend({
      clientId,
      conversationId,
      idempotencyKey,
      content: { type: "text", text: "hi" },
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("unreachable");
    expect(second.delivered).toBe(false);
    // The second call's pre-check found the row already 'sent' and never
    // reached the adapter — sendMessageCalls counts only the fresh
    // configureAdapterFactory installed above, after queuedSend()'s own
    // (separately injected) failing attempt.
    expect(sendMessageCalls).toBe(1);
  });

  it("client_needs_reauth fails fast and leaves the row 'queued' — markOutboundSendFailed is a separate, explicit give-up step (§11)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const { idempotencyKey } = await queuedSend(adapter, stub);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setStatusForTesting("needs_reauth"));

    const result = await stub.retryOutboundSend({
      clientId,
      conversationId,
      idempotencyKey,
      content: { type: "text", text: "hi" },
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("client_needs_reauth");
    expect(result.error.retryable).toBe(false);

    const row = await env.DB.prepare("SELECT status FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string }>();
    expect(row?.status).toBe("queued");

    const markResult = await stub.markOutboundSendFailed({ clientId, idempotencyKey, failure: result.error });
    expect(markResult.ok).toBe(true);
    const afterMark = await env.DB.prepare("SELECT status, failure_code, failure_detail FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string; failure_code: string | null; failure_detail: string | null }>();
    expect(afterMark?.status).toBe("failed");
    expect(afterMark?.failure_code).toBe("client_needs_reauth");
    expect(afterMark?.failure_detail).toBeNull();
  });

  it("persists only a bounded, redacted iLink rejection detail for the message owner", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const { idempotencyKey } = await queuedSend(new MockAdapter(), stub);
    await stub.markOutboundSendFailed({
      clientId,
      idempotencyKey,
      failure: {
        code: "platform_rejected", retryable: false,
        detail: "iLink sendmessage failed: ret=-2; errmsg=rate limited Bearer secret-value",
        publicDetail: "iLink sendmessage failed: ret=-2; reason_hint=rate_limited",
      },
    });
    const row = await env.DB.prepare("SELECT failure_code, failure_detail FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ failure_code: string | null; failure_detail: string | null }>();
    expect(row?.failure_code).toBe("platform_rejected");
    expect(row?.failure_detail).toBe("iLink sendmessage failed: ret=-2; reason_hint=rate_limited");
    expect(row?.failure_detail).not.toContain("secret-value");
  });

  it("does not expose provider errmsg text without an adapter-supplied public summary", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const { idempotencyKey } = await queuedSend(new MockAdapter(), stub);
    await stub.markOutboundSendFailed({
      clientId,
      idempotencyKey,
      failure: { code: "platform_rejected", retryable: false, detail: "iLink sendmessage failed: ret=-2; errmsg=context_token=opaque-value" },
    });
    const row = await env.DB.prepare("SELECT failure_detail FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ failure_detail: string | null }>();
    expect(row?.failure_detail).toBeNull();
  });

  it("markOutboundSendFailed never overwrites a row that already left 'queued' (guarded, idempotent)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const { idempotencyKey } = await queuedSend(adapter, stub);

    const delivered = await stub.retryOutboundSend({
      clientId,
      conversationId,
      idempotencyKey,
      content: { type: "text", text: "hi" },
    });
    expect(delivered.ok && delivered.delivered).toBe(true);

    await stub.markOutboundSendFailed({ clientId, idempotencyKey, failure: { code: "platform_rejected", retryable: false, detail: "ret=-2" } });
    const row = await env.DB.prepare("SELECT status, failure_code FROM messages WHERE client_id = ? AND idempotency_key = ?")
      .bind(clientId, idempotencyKey)
      .first<{ status: string; failure_code: string | null }>();
    expect(row?.status).toBe("sent");
    expect(row?.failure_code).toBeNull();
  });
});

describe("errResult() detail redaction (review round 1, T3.2 — the §12 module is actually exercised at the RPC boundary, not just plumbing)", () => {
  it("a sensitive adapter error message is redacted before crossing the RPC boundary", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const adapter = new MockAdapter();
        adapter.connect = () => Promise.reject(new Error("platform rejected: Bearer abcd1234efgh5678wxyz"));
        return adapter;
      });
    });

    const result = await stub.connectClient({ clientId, reason: "user_request" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("platform_rejected");
    expect(result.error.detail).toContain("[REDACTED]");
    expect(result.error.detail).not.toContain("abcd1234efgh5678wxyz");
  });
});

describe("setTyping", () => {
  it("capability_unsupported (501 at the API edge) when capabilities.typing is false, never a silent success", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { capabilities: { typing: false } });
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.setTyping({ clientId, conversationId, on: true });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("capability_unsupported");
  });

  it("round-trips successfully when capabilities.typing is true", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { capabilities: { typing: true } });
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.setTyping({ clientId, conversationId, on: true });
    expect(result.ok).toBe(true);
  });

  it("client_needs_reauth fails fast rather than holding for the cooldown (§11, T4.3 fix)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { capabilities: { typing: true } });
    await stub.connectClient({ clientId, reason: "user_request" });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setStatusForTesting("needs_reauth"));

    const result = await stub.setTyping({ clientId, conversationId, on: true });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("client_needs_reauth");
  });
});

describe("uploadMedia (T4.3 — see wire.ts's UploadMediaArgs doc comment)", () => {
  it("relays to the adapter and reports its real byte count, not a client-asserted one", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const bytes = new TextEncoder().encode("hello attachment").buffer as ArrayBuffer;
    const result = await stub.uploadMedia({ clientId, attachmentId: crypto.randomUUID(), bytes, mime: "text/plain" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.contentType).toBe("text/plain");
    expect(result.sizeBytes).toBe(bytes.byteLength);
  });

  it("no reauth-cooldown gating, unlike send/setTyping (no 423 declared on this route)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setStatusForTesting("needs_reauth"));

    const bytes = new TextEncoder().encode("x").buffer as ArrayBuffer;
    const result = await stub.uploadMedia({ clientId, attachmentId: crypto.randomUUID(), bytes, mime: "text/plain" });
    expect(result.ok).toBe(true);
  });
});

describe("recipient-bound attachment preparation (T5.5)", () => {
  it("persists an encrypted CDN reference before a failed send is retried", async () => {
    await seedClient();
    const attachmentId = crypto.randomUUID();
    const r2Key = `${clientId}/${attachmentId}`;
    const bytes = new TextEncoder().encode("recipient-bound media");
    await env.MEDIA.put(r2Key, bytes, { httpMetadata: { contentType: "text/plain" } });
    await insertAttachment(env.DB, {
      id: attachmentId,
      client_id: clientId,
      r2_key: r2Key,
      content_type: "text/plain",
      file_name: "recipient-visible.txt",
      size_bytes: bytes.byteLength,
      platform_ref_blob: null,
      key_id: null,
      created_at: Date.now(),
    });

    class MediaAdapter extends MockAdapter {
      prepareCalls = 0;
      sent: OutboundContent[] = [];
      preparedFor: string[] = [];
      override async prepareAttachment(target: ReplyTarget, attachment: AttachmentRef, body: ReadableStream): Promise<AttachmentRef> {
        this.prepareCalls += 1;
        expect(attachment.fileName).toBe("recipient-visible.txt");
        this.preparedFor.push(`${target.replyToUserExternalId}:${attachment.platformRef ?? "new"}`);
        if (attachment.platformRef) return attachment;
        expect(await new Response(body).text()).toBe("recipient-bound media");
        return { ...attachment, platformRef: JSON.stringify({ fileKey: attachment.id, media: { encrypt_query_param: `cdn-query-${target.replyToUserExternalId}`, aes_key: "YWJj", encrypt_type: 1 } }) };
      }
      override async sendMessage(target: ReplyTarget, content: OutboundContent, idempotencyKey: string) {
        this.sent.push(content);
        return super.sendMessage(target, content, idempotencyKey);
      }
    }

    const adapter = new MediaAdapter();
    adapter.injectSendFailure(new Error("send after CDN upload failed"));
    const stub = stubFor(clientId);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setMediaKeyRingForTesting({ v1: generateMasterKeyMaterial() });
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    const content = { type: "file" as const, attachment: { id: attachmentId, contentType: "ignored/by/do", sizeBytes: 0 } };
    const first = await stub.send({ clientId, conversationId, content, idempotencyKey: "media-retry-key" });
    expect(first).toMatchObject({ ok: true, queued: true });
    const stored = await getAttachment(env.DB, attachmentId);
    expect(stored?.platform_ref_blob).not.toBeNull();
    expect(stored?.key_id).toBe("v1");

    const retry = await stub.retryOutboundSend({ clientId, conversationId, content, idempotencyKey: "media-retry-key" });
    expect(retry).toMatchObject({ ok: true, delivered: true });
    expect(adapter.prepareCalls).toBe(2);
    expect(adapter.sent[1]?.type).toBe("file");
    if (adapter.sent[1]?.type !== "file") throw new Error("unreachable");
    expect(adapter.sent[1].attachment.platformRef).toContain("cdn-query");

    const secondConversationId = crypto.randomUUID();
    await insertConversation(env.DB, {
      id: secondConversationId,
      client_id: clientId,
      type: "direct",
      external_id: "wechat-user-2",
      reply_to_user_id: "wechat-user-2",
      context_token: "ctx-token-2",
      display_name: null,
      participants: "[]",
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    const second = await stub.send({ clientId, conversationId: secondConversationId, content, idempotencyKey: "media-second-target" });
    expect(second).toMatchObject({ ok: true, queued: false });
    // The first retry reused user 1's reference, while this distinct target
    // was given no reference and had to prepare its own CDN upload.
    expect(adapter.preparedFor).toEqual([
      "wechat-user-1:new",
      expect.stringContaining("wechat-user-1:{\"fileKey\""),
      "wechat-user-2:new",
    ]);
    expect(adapter.sent[2]?.type).toBe("file");
    if (adapter.sent[2]?.type !== "file") throw new Error("unreachable");
    expect(adapter.sent[2].attachment.platformRef).toContain("cdn-query-wechat-user-2");
  });
});

describe("staged credential re-wrap (T12.1)", () => {
  it("re-wraps the owning client credential and its encrypted attachment references without schema changes", async () => {
    await seedClient();
    const keyRing = { v1: generateMasterKeyMaterial(), v2: generateMasterKeyMaterial() };
    const credential = await encryptCredential("staging-token", keyRing, "v1");
    await env.DB.prepare("UPDATE clients SET credential_blob = ?, key_id = ? WHERE id = ?")
      .bind(Uint8Array.from(credential.blob).buffer, credential.keyId, clientId).run();

    const attachmentId = crypto.randomUUID();
    const reference = await encryptCredential("staging-cdn-reference", keyRing, "v1");
    await insertAttachment(env.DB, {
      id: attachmentId,
      client_id: clientId,
      r2_key: `${clientId}/${attachmentId}`,
      content_type: "text/plain",
      size_bytes: 1,
      platform_ref_blob: Uint8Array.from(reference.blob).buffer,
      key_id: reference.keyId,
      created_at: Date.now(),
    });

    const stub = stubFor(clientId);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setMediaKeyRingForTesting(keyRing));
    await expect(stub.rotateEncryptedBlobs({ clientId, targetKeyId: "v2" })).resolves.toEqual({
      clientCredentialRotated: true,
      attachmentReferencesRotated: 1,
    });

    expect((await getClient(env.DB, clientId))?.key_id).toBe("v2");
    expect((await getAttachment(env.DB, attachmentId))?.key_id).toBe("v2");
  });

  it("fails visibly when an attachment has inconsistent encryption columns", async () => {
    await seedClient({ credential_blob: null, key_id: null });
    const attachmentId = crypto.randomUUID();
    await insertAttachment(env.DB, {
      id: attachmentId,
      client_id: clientId,
      r2_key: `${clientId}/${attachmentId}`,
      content_type: "text/plain",
      size_bytes: 1,
      platform_ref_blob: null,
      key_id: "v1",
      created_at: Date.now(),
    });
    const stub = stubFor(clientId);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setMediaKeyRingForTesting({
      v1: generateMasterKeyMaterial(), v2: generateMasterKeyMaterial(),
    }));
    await expect(runInDurableObject<ClientSessionDO, unknown>(
      stub,
      (instance) => instance.rotateEncryptedBlobs({ clientId, targetKeyId: "v2" }),
    )).rejects.toThrow(/inconsistent attachment encryption columns/);
  });
});

describe("WeChat reauthentication health transition (T5.6)", () => {
  it("emits exactly one lifecycle event across repeated errcode -14 poll failures", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const events: string[] = [];
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setClientEventsQueueForTesting({ send: async (body: string) => { events.push(body); return {} as QueueSendResponse; } });
    });
    await stub.connectClient({ clientId, reason: "user_request" });
    adapter.injectPollFailure(Object.assign(new Error("iLink getupdates failed: errcode -14"), { errcode: -14 }));
    await runDurableObjectAlarm(stub);

    const health = await stub.getHealth({ clientId });
    expect(health).toMatchObject({ ok: true, health: { status: "needs_reauth", lastErrorCode: "-14" } });
    if (!health.ok) throw new Error("unreachable");
    expect(health.health.reauthCooldownUntil).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!)).toMatchObject({ kind: "client_needs_reauth", clientId, lastErrorCode: "-14" });
    // Once the transition is recorded, repeated alarm firings during the
    // cooldown must never publish a second client.needs_reauth event.
    for (let i = 0; i < 8; i++) await runDurableObjectAlarm(stub);
    expect(events).toHaveLength(1);

    const send = await stub.send({
      clientId,
      conversationId,
      content: { type: "text", text: "blocked during reauth" },
      idempotencyKey: crypto.randomUUID(),
    });
    expect(send).toMatchObject({ ok: false, error: { code: "client_needs_reauth", retryable: false } });
  });

  it("publishes the durable reauth event even when the denormalised D1 status write fails", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const events: string[] = [];
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setClientEventsQueueForTesting({ send: async (body: string) => { events.push(body); return {} as QueueSendResponse; } });
    });
    await stub.connectClient({ clientId, reason: "user_request" });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.setClientStatusWriterForTesting(async () => { throw new Error("simulated D1 status outage"); });
    });
    adapter.injectPollFailure(Object.assign(new Error("expired"), { errcode: -14 }));
    await expect(runDurableObjectAlarm(stub)).rejects.toThrow("simulated D1 status outage");
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!)).toMatchObject({ kind: "client_needs_reauth", clientId });
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(false);
    expect(events).toHaveLength(1);
  });

  it("keeps a stable pending lifecycle event and retries it after a queue failure", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const delivered: string[] = [];
    let attempts = 0;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setClientEventsQueueForTesting({ send: async (body: string) => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary queue outage");
        delivered.push(body);
        return {} as QueueSendResponse;
      } });
    });
    await stub.connectClient({ clientId, reason: "user_request" });
    adapter.injectPollFailure(Object.assign(new Error("expired"), { errcode: -14 }));
    await runDurableObjectAlarm(stub);
    expect(delivered).toHaveLength(0);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setStatusForTesting("connected"));
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.retryPendingClientEventsForTesting());
    expect(delivered).toHaveLength(1);
    expect(attempts).toBe(2);
  });

  it("retains one lifecycle event for each separate reauth transition during an outage", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const delivered: string[] = [];
    let attempts = 0;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setClientEventsQueueForTesting({ send: async (body: string) => {
        attempts += 1;
        if (attempts <= 2) throw new Error("outage");
        delivered.push(body); return {} as QueueSendResponse;
      } });
    });
    await stub.connectClient({ clientId, reason: "user_request" });
    adapter.injectPollFailure(Object.assign(new Error("first"), { errcode: -14 }));
    await runDurableObjectAlarm(stub);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setStatusForTesting("connected"));
    adapter.injectPollFailure(Object.assign(new Error("second"), { errcode: -14 }));
    await runDurableObjectAlarm(stub);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.retryPendingClientEventsForTesting());
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.retryPendingClientEventsForTesting());
    expect(delivered).toHaveLength(2);
    expect(new Set(delivered.map((body) => JSON.parse(body).eventId))).toHaveLength(2);
  });
});

describe("getHealth", () => {
  it("returns the §13 triple (status, last-poll/failure telemetry, incarnation)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.getHealth({ clientId });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.health).toMatchObject({
      clientId,
      status: "connected",
      consecutiveFailures: 0,
      incarnation: 1,
    });
  });

  it("T4.2: capabilities are read live off the adapter, not cached or defaulted", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    // WeChat's real defaults (mock-adapter.ts WECHAT_CAPABILITIES) are
    // {roster:false, history:false, typing:true} — deliberately override
    // every field away from that default so a bug that hardcoded the
    // default instead of reading this adapter's own capabilities would
    // fail this test, not pass it by coincidence.
    await injectMockAdapter(stub, { capabilities: { roster: true, history: true, typing: false } });
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.getHealth({ clientId });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.health.capabilities).toEqual({ roster: true, history: true, typing: false });
  });
});

describe("beginPairing / submitVerifyCode / subscribePairing", () => {
  it("round-trips the full success sequence including the blocking verify-code wait", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { pairingOutcome: "success" });

    const begin = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(begin.ok).toBe(true);
    if (!begin.ok) throw new Error("unreachable");
    expect(typeof begin.pairingSessionId).toBe("string");

    const sub1 = await stub.subscribePairing({ clientId, pairingSessionId: begin.pairingSessionId });
    expect(sub1.ok).toBe(true);
    if (!sub1.ok) throw new Error("unreachable");
    // NOT asserted as exactly "qr_issued": the DO's background consumer
    // (consumePairingEvents) can race ahead of this RPC round-trip and
    // advance past it before subscribePairing() is even called — realistic
    // and expected (design-spec §11's resume model: "whichever... best
    // describes where the pairing session currently is," not a frozen
    // first frame). Only "defined, and a real C1.5b event type" is
    // guaranteed.
    expect(sub1.snapshot).toBeDefined();

    // Simulate a dropped browser connection. A fresh subscription receives
    // the current snapshot from the same live attempt; it does not create a
    // new pairing session or need a byte-offset cursor.
    await sub1.events.cancel();
    const sub2 = await stub.subscribePairing({ clientId, pairingSessionId: begin.pairingSessionId });
    expect(sub2.ok).toBe(true);
    if (!sub2.ok) throw new Error("unreachable");
    expect(sub2.snapshot.type).toBeTruthy();

    // Drain the live stream in the background while driving the code
    // submission — the DO's own consumePairingEvents() is what advances
    // the session forward regardless of whether anyone reads this stream.
    // One read() is not guaranteed to align with one encodePairingStreamLine()
    // enqueue (PAIRING_STREAM_FRAMING is ndjson-utf8-lf, not length-prefixed),
    // so this buffers and splits on '\n' rather than assuming 1 read = 1 line.
    let buffered = "";
    const lines: string[] = [];
    const reader = sub2.events.getReader();
    const decoder = new TextDecoder();
    const drain = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        let newlineIndex: number;
        while ((newlineIndex = buffered.indexOf("\n")) !== -1) {
          lines.push(buffered.slice(0, newlineIndex));
          buffered = buffered.slice(newlineIndex + 1);
        }
      }
    })();

    // Give the background consumer a moment to reach verify_code_required.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const submit = await stub.submitVerifyCode({
      clientId,
      pairingSessionId: begin.pairingSessionId,
      code: "000000",
    });
    expect(submit.ok).toBe(true);

    await drain;
    const events = lines.map((line) => JSON.parse(line) as { type: string });
    expect(events[events.length - 1]?.type).toBe("confirmed");

    const health = await stub.getHealth({ clientId });
    expect(health.ok).toBe(true);
    if (!health.ok) throw new Error("unreachable");
    expect(health.health.status).toBe("connected");
  });

  it("allows re-pairing to replace an unreadable prior credential", async () => {
    await seedClient({ key_id: "retired-key" });
    const stub = stubFor(clientId);
    const firstAdapter = Object.assign(new MockAdapter({ pairingOutcome: "success" }), {
      restoreStoredCredentials: async () => { throw new Error("old credential must not be restored for pairing"); },
    });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => firstAdapter);
    });
    // Establish the DO identity with an existing pairing attempt, then
    // simulate its eviction. This is the state from which the dashboard
    // reads health before offering a replacement pairing attempt.
    await expect(stub.beginPairing({ clientId, initiatedByUserId: userId })).resolves.toMatchObject({ ok: true });
    await evictDurableObject(stub);
    const resumedAdapter = Object.assign(new MockAdapter({ pairingOutcome: "success" }), {
      restoreStoredCredentials: async () => { throw new Error("health and pairing must not restore the old credential"); },
    });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => resumedAdapter);
    });
    // The UI reads health before showing its Re-pair action; this must not
    // try to decrypt the very credential the user is replacing.
    await expect(stub.getHealth({ clientId })).resolves.toMatchObject({ ok: true });
    await expect(stub.beginPairing({ clientId, initiatedByUserId: userId })).resolves.toMatchObject({ ok: true });
  });

  it("closes a reconnect immediately when its snapshot is already terminal", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { pairingOutcome: "success" });

    const begin = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(begin.ok).toBe(true);
    if (!begin.ok) throw new Error("unreachable");

    // This is the short real window after consumePairingEvents has observed
    // `failed` but before its asynchronous cleanup removes the live handle.
    // A test seam is necessary because Workers test RPC cannot issue a
    // second request while deliberately suspending the first in that window.
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      return instance.setLatestPairingEventForTesting({ type: "failed", reason: "verify_code_blocked" });
    });

    const resumed = await stub.subscribePairing({ clientId, pairingSessionId: begin.pairingSessionId });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) throw new Error("unreachable");
    expect(resumed.snapshot).toEqual({ type: "failed", reason: "verify_code_blocked" });
    expect((await resumed.events.getReader().read()).done).toBe(true);
  });

  it("replays an immediate terminal result after its heap-only pairing session has closed", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const adapter = new MockAdapter();
        adapter.beginPairing = async (): Promise<PairingSession> => ({
          id: "terminal-before-sse",
          events: (async function* () { yield { type: "failed", reason: "network_error" } as const; })(),
          submitVerifyCode: async () => undefined,
          abort: async () => undefined,
        });
        return adapter;
      });
    });

    const begin = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(begin.ok).toBe(true);
    if (!begin.ok) throw new Error("unreachable");
    // Let the single consumer observe the terminal event and remove the live
    // registry entry, exactly as can happen before a browser opens EventSource.
    await new Promise((resolve) => setTimeout(resolve, 20));

    const resumed = await stub.subscribePairing({ clientId, pairingSessionId: begin.pairingSessionId });
    expect(resumed).toMatchObject({ ok: true, snapshot: { type: "failed", reason: "network_error" } });
    if (!resumed.ok) throw new Error("unreachable");
    expect((await resumed.events.getReader().read()).done).toBe(true);
  });

  it("cancels the pairing expiry alarm after a normal terminal failure", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { pairingOutcome: "failure" });
    const begin = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(begin.ok).toBe(true);
    if (!begin.ok) throw new Error("unreachable");
    const sub = await stub.subscribePairing({ clientId, pairingSessionId: begin.pairingSessionId });
    expect(sub.ok).toBe(true);
    if (!sub.ok) throw new Error("unreachable");

    await new Promise((resolve) => setTimeout(resolve, 20));
    const submitted = await stub.submitVerifyCode({ clientId, pairingSessionId: begin.pairingSessionId, code: "wrong-code" });
    expect(submitted.ok).toBe(true);
    const reader = sub.events.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
    }
    // The subscriber closes as soon as it sees `failed`; allow the owning
    // consumer to finish its durable state/alarm cleanup before inspecting
    // the scheduled alarm itself.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await runDurableObjectAlarm(stub)).toBe(false);
  });

  it("expires an inactive pairing at the durable alarm and closes every subscriber", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { pairingOutcome: "success" });

    const begin = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(begin.ok).toBe(true);
    if (!begin.ok) throw new Error("unreachable");
    const sub = await stub.subscribePairing({ clientId, pairingSessionId: begin.pairingSessionId });
    expect(sub.ok).toBe(true);
    if (!sub.ok) throw new Error("unreachable");

    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      await instance.setPairingSnapshotForTesting({
        pairingSessionId: begin.pairingSessionId,
        expiresAt: Date.now() - 1,
        initiatedByUserId: userId,
      });
      // Alarm delivery and a retry/start RPC can overlap at an await. Two
      // expirers still produce one terminal event for this one attempt.
      await Promise.all([instance.alarm(), instance.alarm()]);
    });

    const reader = sub.events.getReader();
    const first = await reader.read();
    expect(JSON.parse(new TextDecoder().decode(first.value!))).toEqual({ type: "failed", reason: "timeout" });
    expect((await reader.read()).done).toBe(true);
    const health = await stub.getHealth({ clientId });
    expect(health).toMatchObject({ ok: true, health: { status: "disconnected", pairingSessionId: null } });
  });

  it("delivers the timeout deadline even when adapter abort cleanup never resolves", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    let abortStarted = false;
    const stalledSession: PairingSession = {
      id: "stalled-pairing-session",
      events: (async function* () {
        yield { type: "qr_issued", qrcodeUrl: "https://liteapp.weixin.qq.com/q/stalled", expiresAt: Date.now() + 5 * 60_000 };
        await new Promise<void>(() => undefined);
      })(),
      submitVerifyCode: async () => undefined,
      abort: () => {
        abortStarted = true;
        return new Promise<void>(() => undefined);
      },
    };
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const adapter = new MockAdapter();
        adapter.beginPairing = () => Promise.resolve(stalledSession);
        return adapter;
      });
    });

    const begin = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(begin.ok).toBe(true);
    if (!begin.ok) throw new Error("unreachable");
    const sub = await stub.subscribePairing({ clientId, pairingSessionId: begin.pairingSessionId });
    expect(sub.ok).toBe(true);
    if (!sub.ok) throw new Error("unreachable");

    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      await instance.setPairingSnapshotForTesting({
        pairingSessionId: begin.pairingSessionId,
        expiresAt: Date.now() - 1,
        initiatedByUserId: userId,
      });
      await instance.alarm();
    });

    const reader = sub.events.getReader();
    expect(JSON.parse(new TextDecoder().decode((await reader.read()).value!))).toEqual({ type: "failed", reason: "timeout" });
    expect((await reader.read()).done).toBe(true);
    expect(abortStarted).toBe(true);
  });

  it("submitVerifyCode is pairing_session_not_found for an unknown handle", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.submitVerifyCode({ clientId, pairingSessionId: "does-not-exist", code: "000000" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("pairing_session_not_found");
  });

  it("a second beginPairing() while one is already in progress is rejected — single-attempt-at-a-time per client (pairing-events.ts; review round 1, T3.2)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { pairingOutcome: "success" });

    const first = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("unreachable");

    const second = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("unreachable");
    expect(second.error.code).toBe("client_wrong_state");

    // The original attempt is unaffected by the rejected second call.
    const submit = await stub.submitVerifyCode({
      clientId,
      pairingSessionId: first.pairingSessionId,
      code: "000000",
    });
    expect(submit.ok).toBe(true);
  });

  it("two genuinely concurrent beginPairing() calls: exactly one reaches the adapter and succeeds (review round 2, T3.2)", async () => {
    // Round 1's guard checked this.pairingSnapshot synchronously but only
    // wrote it after two further awaits (adapter.beginPairing(),
    // iterator.next()) — a sequential "await the first call, then issue the
    // second" test couldn't catch that gap. This fires both calls via
    // Promise.all against an artificially delayed adapter, the same
    // technique the send() concurrency test above uses, so the guard's
    // check-then-reserve window is genuinely raced.
    await seedClient();
    const stub = stubFor(clientId);

    let beginPairingCalls = 0;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => {
        const adapter = new MockAdapter({ pairingOutcome: "success" });
        const original = adapter.beginPairing.bind(adapter);
        adapter.beginPairing = (...args: Parameters<typeof original>) => {
          beginPairingCalls++;
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              original(...args).then(resolve, reject);
            }, 30);
          });
        };
        return adapter;
      });
    });

    const [first, second] = await Promise.all([
      stub.beginPairing({ clientId, initiatedByUserId: userId }),
      stub.beginPairing({ clientId, initiatedByUserId: userId }),
    ]);

    const results = [first, second];
    const succeeded = results.filter((r) => r.ok);
    const rejected = results.filter((r) => !r.ok);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.ok !== false) throw new Error("unreachable");
    expect(rejected[0].error.code).toBe("client_wrong_state");
    // The rejected call never reached the adapter — the guard fires before
    // adapter.beginPairing() is even called.
    expect(beginPairingCalls).toBe(1);
  });

  it("an expired, never-terminated pairing snapshot is treated as abandoned and a fresh beginPairing() succeeds", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { pairingOutcome: "success" });
    await stub.connectClient({ clientId, reason: "user_request" });

    const staleSessionId = crypto.randomUUID();
    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      await instance.setPairingSnapshotForTesting({
        pairingSessionId: staleSessionId,
        expiresAt: Date.now() - 1,
        initiatedByUserId: userId,
      });
    });

    const result = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.pairingSessionId).not.toBe(staleSessionId);

    // The abandoned handle no longer resolves — its (never-registered, in
    // this test) registry entry was superseded, not merely left dangling.
    const staleSubmit = await stub.submitVerifyCode({ clientId, pairingSessionId: staleSessionId, code: "000000" });
    expect(staleSubmit.ok).toBe(false);
    if (staleSubmit.ok) throw new Error("unreachable");
    expect(staleSubmit.error.code).toBe("pairing_session_not_found");
  });
});

describe("listContactsLive", () => {
  it("capability_unsupported when capabilities.roster is false (WeChat's real default)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub); // WeChat defaults: roster false
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.listContactsLive({ clientId, conversationId });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("capability_unsupported");
  });
});

describe("health write-through throttle (T3.2: fires on transition and on interval, not per cycle)", () => {
  it("a status transition (pairing -> connected via connectClient) writes health/status through to D1 immediately", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const row = await env.DB.prepare("SELECT status, health_updated_at FROM clients WHERE id = ?")
      .bind(clientId)
      .first<{ status: string; health_updated_at: number | null }>();
    expect(row?.status).toBe("connected");
    expect(row?.health_updated_at).not.toBeNull();
  });

  it("recordHealthEventForTesting with no status change does not write through before the interval elapses", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" }); // establishes clientId + first write-through

    const afterConnect = await env.DB.prepare("SELECT consecutive_failures FROM clients WHERE id = ?")
      .bind(clientId)
      .first<{ consecutive_failures: number }>();
    expect(afterConnect?.consecutive_failures).toBe(0);

    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      await instance.recordHealthEventForTesting({ success: false, errorCode: "-14" });
    });

    // DO storage reflects it immediately (proven by the eviction test below);
    // D1 does not, because no status change occurred and the interval has
    // not elapsed.
    const stillStale = await env.DB.prepare("SELECT consecutive_failures FROM clients WHERE id = ?")
      .bind(clientId)
      .first<{ consecutive_failures: number }>();
    expect(stillStale?.consecutive_failures).toBe(0);
  });
});

describe("eviction survival (discard the instance via evictDurableObject, re-enter)", () => {
  it("client identity remains reachable (D1-backed, never DO-storage-cached — see below), and poll cursor / rate-limit counters / health telemetry round-trip through DO storage", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);

    await stub.connectClient({ clientId, reason: "user_request" });
    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      await instance.setPollCursorForTesting("cursor-abc-123");
      await instance.setRateLimitCountersForTesting({ windowStart: 1_000, count: 7 });
      await instance.recordHealthEventForTesting({ success: false, errorCode: "-14" });
    });

    const before = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(before.incarnation).toBe(1);

    await evictDurableObject(stub);

    // Fresh incarnation — re-inject the (heap-only) adapter factory before
    // any RPC that would need it. connectClient() succeeding here proves
    // the client row is reachable post-eviction — but that is D1's own
    // durability, not this DO's: credentials are never cached in DO storage
    // at all (§12's DO-scoped-decrypt design), so connectClient() always
    // reloads from D1 regardless of whether the DO's own rehydration logic
    // is correct (review round 1, T3.2 — flagged as a vacuous sub-claim
    // under the old "credentials survive" title; the pollCursor/
    // rateLimitCounters/health assertions below are the ones that actually
    // exercise DO storage round-tripping).
    await injectMockAdapter(stub);
    const reconnect = await stub.connectClient({ clientId, reason: "rehydrate" });
    expect(reconnect.ok).toBe(true);
    if (!reconnect.ok) throw new Error("unreachable");
    expect(reconnect.incarnation).toBe(2);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(after.incarnation).toBe(2);
    expect(after.pollCursor).toBe("cursor-abc-123");
    expect(after.rateLimitCounters).toEqual({ windowStart: 1_000, count: 7 });
    expect(after.health.consecutiveFailures).toBe(1);
    expect(after.health.lastErrorCode).toBe("-14");
  });

  it("pairing state (the serialisable snapshot, not the live PairingSession — see wire.ts's own header) survives eviction mid-pairing", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub, { pairingOutcome: "success" });

    const begin = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(begin.ok).toBe(true);
    if (!begin.ok) throw new Error("unreachable");

    await evictDurableObject(stub);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(after.pairingSnapshot?.pairingSessionId).toBe(begin.pairingSessionId);

    // The live PairingSession itself does NOT survive (heap-only, by
    // design) — a post-eviction submitVerifyCode() against the same handle
    // is pairing_session_not_found, not a resumed session.
    const result = await stub.submitVerifyCode({
      clientId,
      pairingSessionId: begin.pairingSessionId,
      code: "000000",
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("pairing_session_not_found");

    // The original live session is intentionally heap-only, but its
    // serialised snapshot must not make the user wait out the old five-minute
    // TTL before starting a replacement attempt after eviction.
    await injectMockAdapter(stub, { pairingOutcome: "success" });
    const replacement = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(replacement.ok).toBe(true);
    if (!replacement.ok) throw new Error("unreachable");
    expect(replacement.pairingSessionId).not.toBe(begin.pairingSessionId);
  });
});

describe("inbound event production (T3.4: DO producer half of the inbound queue path)", () => {
  it("durably deduplicates media rejection metadata before queue delivery and retries queue failures", async () => {
    await seedClient();
    const stub = stubFor(clientId), adapter = new MockAdapter();
    let failQueue = true;
    const sent: string[] = [];
    await runInDurableObject<ClientSessionDO, void>(stub, instance => {
      instance.configureAdapterFactory(() => adapter);
      instance.setQueueForTesting({ send: async body => {
        const row = await env.DB.prepare("SELECT reason FROM inbound_media_rejections WHERE client_id = ? AND external_id = ?").bind(clientId, "rejected-1").first();
        expect(row).toMatchObject({ reason: "media_too_large" });
        if (failQueue) throw new Error("queue unavailable");
        sent.push(body); return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
      } });
    });
    await stub.connectClient({ clientId, reason: "user_request" });
    const message: InboundMessage = { externalId: "rejected-1", conversationExternalId: "wx-owner", conversationType: "direct", fromContactExternalId: "wx-owner", content: { type: "text", text: "[Attachment rejected: 10 MiB limit.]" }, rejectedMedia: { reason: "media_too_large", originalType: "file" }, receivedAt: Date.now() };
    await env.DB.prepare("CREATE TRIGGER rejection_write_outage BEFORE INSERT ON inbound_media_rejections BEGIN SELECT RAISE(ABORT, 'D1 unavailable'); END").run();
    try {
      await expect(scriptInboundInDO(stub, adapter, [message])).rejects.toThrow("D1 unavailable");
      expect(sent).toHaveLength(0);
    } finally {
      await env.DB.prepare("DROP TRIGGER rejection_write_outage").run();
    }
    await expect(scriptInboundInDO(stub, adapter, [message])).rejects.toThrow("queue unavailable");
    failQueue = false;
    await scriptInboundInDO(stub, adapter, [message]);
    expect(sent).toHaveLength(1);
    const incident = await env.DB.prepare("SELECT * FROM inbound_media_rejections WHERE client_id = ?").bind(clientId).all();
    expect(incident.results).toHaveLength(1);
    expect(Object.keys(incident.results[0]!)).toEqual(expect.arrayContaining(["client_id", "external_id", "reason", "detected_at"]));
    expect(JSON.stringify(incident.results)).not.toContain("Attachment rejected");
  });
  /** A `setQueueForTesting`-shaped fake that records every sent body and
   * resolves a promise on first send, so a test can `await` delivery
   * deterministically instead of guessing a setTimeout — enqueueInboundEvent()
   * is fire-and-forget from the adapter's onInboundMessage callback (same
   * reasoning as consumePairingEvents' "deliberately not ctx.waitUntil"), so
   * nothing else signals completion. */
  function capturingQueue() {
    const sent: string[] = [];
    let resolveFirst: (() => void) | undefined;
    const firstSent = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    return {
      sent,
      firstSent,
      send: (body: string) => {
        sent.push(body);
        resolveFirst?.();
        return Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } });
      },
    };
  }

  it("a scripted inbound text message is enqueued as a well-formed InboundEventEnvelope", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const queue = capturingQueue();

    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setQueueForTesting(queue);
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    await scriptInboundInDO(stub, adapter, [
      {
        conversationExternalId: "wx-conv-99",
        conversationType: "direct",
        fromContactExternalId: "wx-user-99",
        content: { type: "text", text: "hello from wechat" },
        externalId: "wx-msg-1",
        replyToUserExternalId: "wx-bot-1",
        contextToken: "ctx-abc",
        receivedAt: 1_700_000_000_000,
      },
    ]);
    await queue.firstSent;

    expect(queue.sent).toHaveLength(1);
    const envelope = JSON.parse(queue.sent[0]!) as InboundEventEnvelope;
    expect(envelope.kind).toBe("inbound_message");
    expect(envelope.clientId).toBe(clientId);
    // Resolved via connectClient()'s eager cache (repository row's user_id),
    // not the beginPairing()-only lazy fallback — see the next test.
    expect(envelope.userId).toBe(userId);
    expect(envelope.platform).toBe("wechat");
    expect(envelope.conversation).toEqual({
      externalId: "wx-conv-99",
      type: "direct",
      replyToUserExternalId: "wx-bot-1",
      participantExternalIds: ["wx-user-99"],
    });
    expect(envelope.fromContactExternalId).toBe("wx-user-99");
    expect(envelope.message).toMatchObject({
      externalId: "wx-msg-1",
      contentType: "text",
      body: "hello from wechat",
      // No platform timestamp exists on InboundMessage (C1.3) for any
      // phase-1 adapter — sentAt falls back to receivedAt, per the
      // envelope's own documented rule (wire.ts).
      sentAt: 1_700_000_000_000,
    });
    expect(envelope.contextToken).toBe("ctx-abc");
    expect(envelope.conversation.replyToUserExternalId).toBe("wx-bot-1");
    expect(envelope.receivedAt).toBe(1_700_000_000_000);
    expect(envelope.producer).toMatchObject({ incarnation: 1, cycle: 0 });

    const state = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(state.interestExpiresAt).toBeGreaterThanOrEqual(Date.now() + ACTIVE_INTERACTION_TTL_MS - 1_000);
  });

  it("a second scripted message advances producer.cycle without changing incarnation", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const queue = capturingQueue();

    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setQueueForTesting(queue);
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    await scriptInboundInDO(stub, adapter, [
      {
        conversationExternalId: "wx-conv-1",
        conversationType: "direct",
        fromContactExternalId: "wx-user-1",
        content: { type: "text", text: "one" },
        externalId: "wx-msg-a",
        receivedAt: 1,
      },
      {
        conversationExternalId: "wx-conv-1",
        conversationType: "direct",
        fromContactExternalId: "wx-user-1",
        content: { type: "text", text: "two" },
        externalId: "wx-msg-b",
        receivedAt: 2,
      },
    ]);
    await queue.firstSent;
    // scriptInbound() awaits each handler dispatch in a loop, but the
    // handler itself is fire-and-forget — give the second enqueue a moment
    // to land too.
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(queue.sent).toHaveLength(2);
    const envelopes = queue.sent.map((body) => JSON.parse(body) as InboundEventEnvelope);
    expect(envelopes.map((e) => e.producer.incarnation)).toEqual([1, 1]);
    expect(envelopes.map((e) => e.producer.cycle).sort()).toEqual([0, 1]);
  });

  it("resolves userId via the lazy D1 fallback when the client was only ever paired, never connectClient()'d", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter({ pairingOutcome: "success" });
    const queue = capturingQueue();

    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setQueueForTesting(queue);
    });

    const begin = await stub.beginPairing({ clientId, initiatedByUserId: userId });
    expect(begin.ok).toBe(true);
    if (!begin.ok) throw new Error("unreachable");
    const submit = await stub.submitVerifyCode({
      clientId,
      pairingSessionId: begin.pairingSessionId,
      code: "000000",
    });
    expect(submit.ok).toBe(true);

    await scriptInboundInDO(stub, adapter, [
      {
        conversationExternalId: "wx-conv-lazy",
        conversationType: "direct",
        fromContactExternalId: "wx-user-lazy",
        content: { type: "text", text: "hi" },
        externalId: "wx-msg-lazy",
        receivedAt: 5,
      },
    ]);
    await queue.firstSent;

    expect(queue.sent).toHaveLength(1);
    const envelope = JSON.parse(queue.sent[0]!) as InboundEventEnvelope;
    expect(envelope.userId).toBe(userId);
  });

  it("maps non-text (attachment) content into the envelope's attachment field, caption as body", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    const queue = capturingQueue();

    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setQueueForTesting(queue);
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    await scriptInboundInDO(stub, adapter, [
      {
        conversationExternalId: "wx-conv-media",
        conversationType: "direct",
        fromContactExternalId: "wx-user-media",
        content: {
          type: "image",
          attachment: { contentType: "image/png", sizeBytes: 1234 },
          caption: "look at this",
        },
        externalId: "wx-msg-media",
        receivedAt: 9,
      },
    ]);
    await queue.firstSent;

    const envelope = JSON.parse(queue.sent[0]!) as InboundEventEnvelope;
    expect(envelope.message.contentType).toBe("image");
    expect(envelope.message.body).toBe("look at this");
    expect(envelope.message.attachment).toEqual({ contentType: "image/png", sizeBytes: 1234 });
  });

  it("propagates a queue.send() failure so the pull adapter retains its upstream cursor", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();

    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => adapter);
      instance.setQueueForTesting({
        send: () => Promise.reject(new Error("simulated queue outage")),
      });
    });
    await stub.connectClient({ clientId, reason: "user_request" });

    await expect(scriptInboundInDO(stub, adapter, [
      {
        conversationExternalId: "wx-conv-fail",
        conversationType: "direct",
        fromContactExternalId: "wx-user-fail",
        content: { type: "text", text: "will fail to enqueue" },
        externalId: "wx-msg-fail",
        receivedAt: 1,
      },
    ])).rejects.toThrow("simulated queue outage");

    const health = await stub.getHealth({ clientId });
    expect(health.ok).toBe(true);

    const state = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(state.interestExpiresAt).toBeNull();
  });
});

describe("alarm() — demand-scaled poll loop (T3.3, design-spec §4.1/§4.2)", () => {
  /** One scripted pollOnce() cycle's worth of messages, distinct per index
   * so delivery order/identity is checkable. */
  function pollMessage(i: number): InboundMessage {
    return {
      conversationExternalId: "wx-conv-alarm",
      conversationType: "direct",
      fromContactExternalId: "wx-user-alarm",
      content: { type: "text", text: `cycle ${i}` },
      externalId: `wx-msg-alarm-${i}`,
      receivedAt: i,
    };
  }

  /** Connects a client and puts it in the hot tier far enough in the future
   * to stay there for the whole test — hot is what exercises the
   * bounded-multi-cycle-per-firing path this describe block cares about.
   * Uses `setInterestForTesting`, not the real `registerInterest` RPC:
   * the RPC's own "wake the alarm right now" side effect (an alarm armed at
   * `Date.now()`) fires almost immediately via Miniflare's background
   * alarm delivery, racing this describe block's explicit
   * `runDurableObjectAlarm()` calls (found empirically — see
   * `registerInterest`'s own describe block below for a dedicated test of
   * that side effect, written to not race it). */
  async function connectAndGoHot(stub: ReturnType<typeof stubFor>, adapter: MockAdapter) {
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.configureAdapterFactory(() => adapter));
    const connect = await stub.connectClient({ clientId, reason: "user_request" });
    expect(connect.ok).toBe(true);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.setInterestForTesting(Date.now() + 10 * 60_000));
  }

  it("a single hot-tier firing runs a bounded multi-cycle loop, persisting the cursor and health after every cycle", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    adapter.scriptPollCycles([0, 1, 2].map(pollMessage).map((m) => [m]));
    await connectAndGoHot(stub, adapter);

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    // 3 scripted cycles all consumed in one firing (hot ceiling covers far
    // more than 3), then quiet cycles for the rest of the bounded count —
    // cursor stays at "3", the last cycle that actually advanced it.
    expect(after.pollCursor).toBe("3");
    expect(after.health.consecutiveFailures).toBe(0);
    expect(after.health.lastSuccessfulPollAt).not.toBeNull();
    expect(after.health.nextPollAt).not.toBeNull();
  });

  it("stops a hot batch after the in-flight cycle when its interest lease expires", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    adapter.scriptPollCycles([[]]);
    const originalPollOnce = adapter.pollOnce.bind(adapter);
    let signalFirstPoll: (() => void) | undefined;
    let releaseFirstPoll: (() => void) | undefined;
    const firstPollStarted = new Promise<void>((resolve) => { signalFirstPoll = resolve; });
    const firstPollGate = new Promise<void>((resolve) => { releaseFirstPoll = resolve; });
    const pollOnce = vi.fn(async (cursor: string | null) => {
      if (pollOnce.mock.calls.length === 1) {
        signalFirstPoll?.();
        await firstPollGate;
      }
      return originalPollOnce(cursor);
    });
    adapter.pollOnce = pollOnce;
    await connectAndGoHot(stub, adapter);

    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      const firing = instance.alarm();
      await firstPollStarted;
      await instance.setInterestForTesting(Date.now() - 1);
      releaseFirstPoll?.();
      await firing;
    });

    expect(pollOnce).toHaveBeenCalledTimes(1);
    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(after.pollCursor).toBe("1");
    const idleWaitMs = after.health.nextPollAt! - Date.now();
    expect(idleWaitMs).toBeGreaterThan(50_000);
    expect(idleWaitMs).toBeLessThan(90_000);
  });

  it("refreshes WeChat presence between idle polls without issuing an early poll", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter({ platform: "wechat" }) as MockAdapter & { refreshPresence?: () => Promise<void> };
    const refreshPresence = vi.fn(async () => undefined);
    adapter.refreshPresence = refreshPresence;
    const originalPollOnce = adapter.pollOnce.bind(adapter);
    const pollOnce = vi.fn(originalPollOnce);
    adapter.pollOnce = pollOnce;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.configureAdapterFactory(() => adapter));
    await stub.connectClient({ clientId, reason: "user_request" });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    expect(refreshPresence).toHaveBeenCalledOnce();
    expect(pollOnce).not.toHaveBeenCalled();
  });

  it("an interaction wake makes a WeChat client poll now instead of only refreshing presence", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter({ platform: "wechat" }) as MockAdapter & { refreshPresence?: () => Promise<void> };
    adapter.refreshPresence = vi.fn(async () => undefined);
    const originalPollOnce = adapter.pollOnce.bind(adapter);
    const pollOnce = vi.fn(originalPollOnce);
    adapter.pollOnce = pollOnce;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.configureAdapterFactory(() => adapter));
    await stub.connectClient({ clientId, reason: "user_request" });

    // Prove the precondition: a normal early WeChat alarm is presence-only.
    await runDurableObjectAlarm(stub);
    expect(pollOnce).not.toHaveBeenCalled();

    const result = await stub.registerInterest({ clientId, ttlMs: ACTIVE_INTERACTION_TTL_MS });
    expect(result.ok).toBe(true);
    // The immediate alarm is delivered by Miniflare asynchronously, so
    // observe its completed effect rather than racing it with a manual run.
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Hot tier is a bounded multi-cycle firing; MockAdapter returns each
    // cycle immediately, so assert that it polled rather than pinning the
    // production ceiling's exact number of cycles here.
    expect(pollOnce.mock.calls.length).toBeGreaterThan(0);
    const state = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(state.health.nextPollAt! - Date.now()).toBeLessThan(60_000);
  });

  it("does not let a presence refresh overwrite a concurrent interaction's immediate poll wake", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter({ platform: "wechat" }) as MockAdapter & { refreshPresence?: () => Promise<void> };
    let releaseRefresh: (() => void) | undefined;
    const refreshEntered = new Promise<void>((resolve) => {
      adapter.refreshPresence = async () => {
        resolve();
        await new Promise<void>((resume) => { releaseRefresh = resume; });
      };
    });
    const originalPollOnce = adapter.pollOnce.bind(adapter);
    const pollOnce = vi.fn(originalPollOnce);
    adapter.pollOnce = pollOnce;
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.configureAdapterFactory(() => adapter));
    await stub.connectClient({ clientId, reason: "user_request" });

    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      const oldAlarm = instance.alarm();
      await refreshEntered;
      const result = await instance.registerInterest({ clientId, ttlMs: ACTIVE_INTERACTION_TTL_MS });
      expect(result.ok).toBe(true);
      releaseRefresh?.();
      await oldAlarm;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(pollOnce.mock.calls.length).toBeGreaterThan(0);
  });

  it("does not let a post-plan alarm rearm overwrite a concurrent interaction's immediate wake", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.configureAdapterFactory(() => adapter));
    await stub.connectClient({ clientId, reason: "user_request" });

    let releasePersist: (() => void) | undefined;
    let signalPersist: (() => void) | undefined;
    const persistEntered = new Promise<void>((resolve) => { signalPersist = resolve; });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      const target = instance as unknown as {
        persistHealth: (changed: boolean) => Promise<void>;
      };
      const original = target.persistHealth.bind(instance);
      let first = true;
      target.persistHealth = async (changed) => {
        if (first) {
          first = false;
          signalPersist?.();
          await new Promise<void>((resume) => { releasePersist = resume; });
        }
        await original(changed);
      };
    });

    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      const oldAlarm = instance.alarm();
      // The first persistHealth call above is the final alarm rearm's yield.
      // Wait until it is paused before registering the fresh interaction.
      await persistEntered;
      const result = await instance.registerInterest({ clientId, ttlMs: ACTIVE_INTERACTION_TTL_MS });
      expect(result.ok).toBe(true);
      releasePersist?.();
      await oldAlarm;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const state = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(state.health.nextPollAt! - Date.now()).toBeLessThan(60_000);
  });

  it("a failure partway through a bounded firing does not discard the cursor progress from the cycles that already succeeded (rule 3: persisted per-cycle, not batched at exit)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    // Cycles 0,1,2 are real scripted messages; cycle 3 (cursor "3") is
    // where the injected failure lands — targeted by cursor, not call
    // order, specifically so cycles 0-2 get a chance to run and persist
    // first (see injectPollFailureAtCursor's header).
    adapter.scriptPollCycles([0, 1, 2].map(pollMessage).map((m) => [m]));
    adapter.injectPollFailureAtCursor("3", new Error("simulated platform error at cycle 3"));
    await connectAndGoHot(stub, adapter);

    await runDurableObjectAlarm(stub);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    // If the cursor were only ever written once at the end of the loop
    // (batched), a mid-loop failure would leave it at its pre-firing value
    // (null) instead of reflecting cycles 0-2's real progress.
    expect(after.pollCursor).toBe("3");
    expect(after.health.consecutiveFailures).toBe(1);
    expect(after.health.lastErrorCode).toContain("simulated platform error at cycle 3");
  });

  it("a discard-and-re-enter mid-sequence resumes from the persisted cursor with zero duplicates and zero drops against the scripted sequence", async () => {
    await seedClient();
    const stub = stubFor(clientId);

    // 8 cycles is deliberately more than one hot firing's ceiling can
    // consume (floor(240000/35000) = 6), so a real second firing — after a
    // real eviction in between — is required to finish the sequence, not
    // just a formality.
    const cycles = Array.from({ length: 8 }, (_, i) => [pollMessage(i)]);

    const delivered: string[] = [];
    const adapter1 = new MockAdapter();
    adapter1.scriptPollCycles(cycles);
    await connectAndGoHot(stub, adapter1);
    // Safe to register a second handler on the captured instance from the
    // test's own context — onInboundMessage only pushes into an array, no
    // I/O, unlike scriptInbound's delivery (see scriptInboundInDO's header).
    adapter1.onInboundMessage((msg) => { delivered.push(msg.externalId ?? "missing-external-id"); });

    const firstRan = await runDurableObjectAlarm(stub);
    expect(firstRan).toBe(true);

    const mid = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(mid.pollCursor).toBe("6"); // 6 cycles consumed by the hot ceiling

    await evictDurableObject(stub);

    // Fresh incarnation, fresh MockAdapter instance — heap-only state
    // (script, handlers) does not survive eviction, exactly like a real
    // adapter's connection object wouldn't. Re-scripted with the *same*
    // content: a real platform's history doesn't depend on which DO
    // incarnation is asking, so re-arriving at cursor "6" against the same
    // canonical sequence is the faithful simulation, not a cheat.
    const adapter2 = new MockAdapter();
    adapter2.scriptPollCycles(cycles);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.configureAdapterFactory(() => adapter2));
    adapter2.onInboundMessage((msg) => { delivered.push(msg.externalId ?? "missing-external-id"); });

    const secondRan = await runDurableObjectAlarm(stub);
    expect(secondRan).toBe(true);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(after.pollCursor).toBe("8"); // all 8 scripted cycles now consumed
    expect(after.incarnation).toBe(2);

    expect(delivered).toEqual(cycles.map((_, i) => `wx-msg-alarm-${i}`));
  });

  it("restores encrypted platform credentials before an alarm poll after eviction", async () => {
    const keyRing = { v1: generateMasterKeyMaterial() };
    const credential = await encryptCredential("restored-bot-token", keyRing, "v1");
    await seedClient({
      credential_blob: Uint8Array.from(credential.blob).buffer,
      key_id: credential.keyId,
      base_url: "https://restored.ilink.example",
      allow_from: JSON.stringify(["owner-1"]),
    });
    const stub = stubFor(clientId);
    const initialAdapter = new MockAdapter();
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => initialAdapter);
      instance.setMediaKeyRingForTesting(keyRing);
    });
    await expect(stub.connectClient({ clientId, reason: "user_request" })).resolves.toMatchObject({ ok: true });
    await evictDurableObject(stub);

    const restored: Array<{ secret: string; baseUrl?: string; allowFrom?: string[] }> = [];
    const resumedAdapter = Object.assign(new MockAdapter(), {
      restoreStoredCredentials: async (credentials: { secret: string; baseUrl?: string; allowFrom?: string[] }) => {
        restored.push(credentials);
      },
    });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => resumedAdapter);
      instance.setMediaKeyRingForTesting(keyRing);
    });

    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    expect(restored).toEqual([{ secret: "restored-bot-token", baseUrl: "https://restored.ilink.example", allowFrom: ["owner-1"] }]);
  });

  it("waits for an in-flight old-token restore before beginning a replacement pairing", async () => {
    const keyRing = { v1: generateMasterKeyMaterial() };
    const credential = await encryptCredential("old-bot-token", keyRing, "v1");
    await seedClient({ credential_blob: Uint8Array.from(credential.blob).buffer, key_id: credential.keyId });
    const stub = stubFor(clientId);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => new MockAdapter());
      instance.setMediaKeyRingForTesting(keyRing);
    });
    await expect(stub.connectClient({ clientId, reason: "user_request" })).resolves.toMatchObject({ ok: true });
    await evictDurableObject(stub);

    let restoreStarted!: () => void;
    const restoringStarted = new Promise<void>((resolve) => { restoreStarted = resolve; });
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => { releaseRestore = resolve; });
    const resumedAdapter = Object.assign(new MockAdapter({ pairingOutcome: "success" }), {
      restoreStoredCredentials: async () => {
        restoreStarted();
        await restoreGate;
      },
    });
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
      instance.configureAdapterFactory(() => resumedAdapter);
      instance.setMediaKeyRingForTesting(keyRing);
    });

    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      const alarm = instance.alarm();
      await restoringStarted;
      let rePairSettled = false;
      const rePair = instance.beginPairing({ clientId, initiatedByUserId: userId }).then((result) => {
        rePairSettled = true;
        return result;
      });
      await Promise.resolve();
      expect(rePairSettled).toBe(false);

      releaseRestore();
      await expect(alarm).resolves.toBeUndefined();
      await expect(rePair).resolves.toMatchObject({ ok: true });
    });
  });

  it("registerInterest() landing mid-firing is not clobbered by that firing's own end-of-loop re-arm (round-1 review regression)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    // A real (if short) delay so registerInterest() has a genuine window to
    // land while this firing's single cycle is suspended on pollOnce() —
    // not a contrived interleaving, exactly what T6.2's future webhook/MCP
    // interest wiring will produce if it happens to fire mid-poll.
    const adapter = new MockAdapter({ inboundDelayMs: 50 });
    adapter.scriptPollCycles([[pollMessage(0)]]);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.configureAdapterFactory(() => adapter));
    const connect = await stub.connectClient({ clientId, reason: "user_request" });
    expect(connect.ok).toBe(true);
    // Idle tier (no interest registered yet) — this is the firing whose
    // rearm plan must NOT ignore the registerInterest() call landing during
    // it, per the assertion below.
    const firing = runDurableObjectAlarm(stub);
    const interest = await stub.registerInterest({ clientId, ttlMs: 5 * 60_000 });
    expect(interest.ok).toBe(true);
    expect(await firing).toBe(true);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    // Before the round-1 fix, alarm()'s rearm plan used an `interest`
    // snapshot captured before the loop started (still idle at that
    // point) — nextPollAt would land minutes out instead of the hot
    // cadence registerInterest() actually asked for.
    expect(after.health.nextPollAt! - Date.now()).toBeLessThan(60_000);
  });

  it("backs off after a poll failure — the re-armed cadence is slower than the base hot cadence, and the firing runs only one cycle", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    adapter.injectPollFailure(new Error("simulated platform outage"), 5);
    await connectAndGoHot(stub, adapter);

    await runDurableObjectAlarm(stub);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(after.health.consecutiveFailures).toBe(1);
    expect(after.health.lastErrorCode).toContain("simulated platform outage");
    // nextPollAt was computed from a backed-off cadence (2x the 35s hot
    // cadence for one failure — poll-scheduler.test.ts proves the exact
    // multiplier at L0), not the un-backed-off 35s.
    expect(after.health.nextPollAt).not.toBeNull();
    const backoffMs = after.health.nextPollAt! - Date.now();
    expect(backoffMs).toBeGreaterThan(35_000);
  });

  it("a client with neither interest nor inbound activity stays on one-minute idle cadence", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    const adapter = new MockAdapter();
    // A received message itself now creates interaction interest (T15.7),
    // so use a quiet poll to exercise the genuine idle branch.
    adapter.scriptPollCycles([[]]);
    await runInDurableObject<ClientSessionDO, void>(stub, (instance) => instance.configureAdapterFactory(() => adapter));
    const connect = await stub.connectClient({ clientId, reason: "user_request" });
    expect(connect.ok).toBe(true);
    // Deliberately no registerInterest() call — idle tier applies.

    await runDurableObjectAlarm(stub);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(after.pollCursor).toBe("1");
    expect(after.health.lastSuccessfulPollAt).not.toBeNull(); // one quiet cycle ran
    const cadenceMs = after.health.nextPollAt! - Date.now();
    expect(cadenceMs).toBeGreaterThan(50_000); // idle (~60s), not hot (~35s)
    expect(cadenceMs).toBeLessThan(90_000);
  });

  it("connecting arms an alarm (idle cadence by default — no free immediate hot poll bypassing the ladder)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    const connect = await stub.connectClient({ clientId, reason: "user_request" });
    expect(connect.ok).toBe(true);

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true); // an alarm really was armed by the connect transition
  });

  it("disconnecting cancels the armed alarm — no more polling for a client with nothing to poll", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const disconnect = await stub.disconnect({ clientId, reason: "user_removed" });
    expect(disconnect.ok).toBe(true);

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(false); // nothing armed anymore
  });
});

describe("registerInterest (T3.3, design-spec §4.2)", () => {
  it("sets interestExpiresAt", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });
    // Drain the alarm connectClient() itself armed (idle cadence, one minute
    // out) — deterministic since it isn't due yet, nothing else can have
    // raced it.
    await runDurableObjectAlarm(stub);

    const before = Date.now();
    const result = await stub.registerInterest({ clientId, ttlMs: 60_000 });
    expect(result.ok).toBe(true);

    const state = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(state.interestExpiresAt).not.toBeNull();
    expect(state.interestExpiresAt!).toBeGreaterThanOrEqual(before + 60_000);
  });

  it("wakes an already-connected client's alarm immediately, not up to a whole idle interval later", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });
    await runDurableObjectAlarm(stub); // drain the idle-cadence arm from connectClient(), deterministic (not yet due)

    const before = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(before.health.nextPollAt! - Date.now()).toBeGreaterThan(50_000); // idle, about a minute out

    const result = await stub.registerInterest({ clientId, ttlMs: 60_000 });
    expect(result.ok).toBe(true);

    // registerInterest() re-arms the alarm at Date.now() — already-due, so
    // Miniflare's own background alarm delivery fires it almost
    // immediately, asynchronously, outside this test's control. Racing it
    // with a manual runDurableObjectAlarm() call is genuinely
    // nondeterministic (confirmed empirically: whichever caller's
    // getAlarm()/deleteAlarm() pair lands first wins, the other sees
    // null and no-ops) — so this test observes the *effect* after a short
    // real wait instead of trying to trigger the alarm itself.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    // The auto-fired alarm ran under the now-hot tier and re-armed at hot
    // cadence (~35s out), not the idle cadence that was there before.
    expect(after.health.nextPollAt! - Date.now()).toBeLessThan(60_000);
  });

  it("a clientId that doesn't match this session's established identity is rejected, not silently accepted", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });

    const result = await stub.registerInterest({ clientId: crypto.randomUUID(), ttlMs: 60_000 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error.code).toBe("client_not_found");
  });

  it("interestExpiresAt survives eviction (DO storage, not heap state)", async () => {
    await seedClient();
    const stub = stubFor(clientId);
    await injectMockAdapter(stub);
    await stub.connectClient({ clientId, reason: "user_request" });
    const result = await stub.registerInterest({ clientId, ttlMs: 60_000 });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");

    const before = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());

    await evictDurableObject(stub);

    const after = await runInDurableObject<ClientSessionDO, DebugState>(stub, (instance) => instance.getDebugStateForTesting());
    expect(after.interestExpiresAt).toBe(before.interestExpiresAt);
  });
});
