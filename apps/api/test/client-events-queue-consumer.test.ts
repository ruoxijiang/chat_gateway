import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { insertUser, insertWebhookSubscription } from "@chat-gateway/core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  WEBHOOK_HEADERS,
  buildWebhookSigningPayload,
  parseWebhookSignatureHeader,
  type ClientNeedsReauthEventEnvelope,
  type DeadLetterEnvelope,
} from "@chat-gateway/contracts/wire";
import {
  handleClientEventsQueueBatch,
  type ClientEventsQueueConsumerEnv,
} from "../src/client-events-queue-consumer.js";

let userId: string;
let subscriptionId: string;
const secret = "whsec_client_events";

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

function testEnv(dlq: ReturnType<typeof fakeDlq>, fetchImpl?: typeof fetch, uiOrigin = "https://ui.gateway.example"): ClientEventsQueueConsumerEnv {
  return { DB: env.DB, CLIENT_EVENTS_DLQ: dlq, CLIENT_SESSION: env.CLIENT_SESSION, UI_ORIGIN: uiOrigin, fetchImpl, now: () => 1_760_000_100_000 };
}

function envelope(): ClientNeedsReauthEventEnvelope {
  return {
    v: 1,
    kind: "client_needs_reauth",
    eventId: "reauth-transition-1",
    clientId: "client-1",
    userId,
    platform: "wechat",
    occurredAt: 1_760_000_000_000,
    lastErrorCode: "-14",
    reauthCooldownUntil: 1_760_003_600_000,
  };
}

async function run(body: string, dlq: ReturnType<typeof fakeDlq>, attempts = 1, fetchImpl?: typeof fetch, uiOrigin?: string) {
  const batch = createMessageBatch<string>("chat-gateway-client-events-dev", [
    { id: "client-event-queue-message", timestamp: new Date(1_760_000_000_123), attempts, body },
  ]);
  const ctx = createExecutionContext();
  await handleClientEventsQueueBatch(batch, testEnv(dlq, fetchImpl, uiOrigin));
  await waitOnExecutionContext(ctx);
  return getQueueResult(batch, ctx);
}

async function hmacHex(key: string, input: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(input));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

beforeEach(async () => {
  userId = crypto.randomUUID();
  subscriptionId = crypto.randomUUID();
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.com`, is_admin: 0, created_at: now, updated_at: now });
  await insertWebhookSubscription(env.DB, {
    id: subscriptionId,
    user_id: userId,
    url: "https://hooks.example/reauth",
    secret,
    events: JSON.stringify(["client.needs_reauth"]),
    active: 1,
    created_at: now,
  });
});

describe("T6.1 client-events queue consumer", () => {
  it("fans a needs-reauth transition out as a signed webhook", async () => {
    const requests: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push(new Request(input, init));
      return new Response(null, { status: 204 });
    };
    const dlq = fakeDlq();
    const result = await run(JSON.stringify(envelope()), dlq, 1, fetchImpl);

    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);
    expect(dlq.sent).toHaveLength(0);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const body = await request.text();
    const payload = JSON.parse(body);
    expect(payload).toMatchObject({
      deliveryId: `reauth-transition-1:${subscriptionId}`,
      attempt: 1,
      event: "client.needs_reauth",
      userId,
      data: {
        clientId: "client-1",
        platform: "wechat",
        status: "needs_reauth",
        since: 1_760_000_000_000,
        lastErrorCode: "-14",
        reauthCooldownUntil: 1_760_003_600_000,
        reauthUrl: "https://ui.gateway.example/clients/client-1/repair",
        notificationPolicy: "webhook-only-no-gateway-email",
      },
    });
    const timestamp = request.headers.get(WEBHOOK_HEADERS.timestamp)!;
    const signature = parseWebhookSignatureHeader(request.headers.get(WEBHOOK_HEADERS.signature)!)!;
    await expect(hmacHex(secret, buildWebhookSigningPayload(Number(timestamp), body))).resolves.toBe(signature);
  });

  it("retries a failed endpoint, then DLQs the lifecycle event and disables only that endpoint", async () => {
    const dlq = fakeDlq();
    const failingFetch: typeof fetch = async () => new Response(null, { status: 503 });
    const first = await run(JSON.stringify(envelope()), dlq, 1, failingFetch);
    expect(first.retryMessages).toHaveLength(1);
    expect(first.explicitAcks).toHaveLength(0);

    const final = await run(JSON.stringify(envelope()), dlq, 3, failingFetch);
    expect(final.explicitAcks).toHaveLength(1);
    expect(dlq.sent).toHaveLength(1);
    expect(dlq.sent[0]).toMatchObject({
      stage: "webhook",
      sourceQueue: "chat-gateway-client-events",
      dlqQueue: "chat-gateway-client-events-dlq",
      attempts: 3,
      firstAttemptAt: 1_760_000_000_123,
    });
    const subscription = await env.DB.prepare("SELECT active FROM webhook_subscriptions WHERE id = ?").bind(subscriptionId).first<{ active: number }>();
    expect(subscription?.active).toBe(0);
  });

  it("rejects a relative UI origin instead of sending subscribers an unusable deep link", async () => {
    const dlq = fakeDlq();
    const fetchImpl = async () => {
      throw new Error("must not contact endpoint for invalid deployment configuration");
    };
    const result = await run(JSON.stringify(envelope()), dlq, 1, fetchImpl as typeof fetch, "/not-an-origin");
    expect(result.retryMessages).toHaveLength(1);
    expect(result.explicitAcks).toHaveLength(0);
    expect(dlq.sent).toHaveLength(0);
  });
});
