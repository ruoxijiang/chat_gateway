import { env } from "cloudflare:workers";
import { insertUser, insertWebhookSubscription } from "@chat-gateway/core";
import { beforeEach, describe, expect, it } from "vitest";
import { WEBHOOK_HEADERS, buildWebhookSigningPayload, parseWebhookSignatureHeader } from "@chat-gateway/contracts/wire";
import { deliverWebhookEvent, disableFailedWebhookSubscriptions, WebhookDeliveryError } from "../src/webhook-delivery.js";

let userId: string;
let subscriptionId: string;
const secret = "whsec_t6_1";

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
  await insertWebhookSubscription(env.DB, { id: subscriptionId, user_id: userId, url: "https://hooks.example/one", secret, events: JSON.stringify(["message.received"]), active: 1, created_at: now });
});

const source = () => ({
  eventId: "event-1", event: "message.received" as const, userId, createdAt: 1_760_000_000_000,
  data: { clientId: "client", platform: "wechat" as const, conversationId: "conversation", conversationExternalId: "wx", conversationType: "direct" as const, messageId: "message", fromContactExternalId: "owner", contentType: "text" as const, sentAt: 1_760_000_000_000 },
});

describe("T6.1 webhook delivery", () => {
  it("signs the exact raw body plus timestamp and uses a stable delivery id across retries", async () => {
    const requests: Request[] = [];
    const fetchImpl: typeof fetch = async (input, init) => { requests.push(new Request(input, init)); return new Response(null, { status: 204 }); };
    await deliverWebhookEvent(source(), { DB: env.DB, fetchImpl, now: () => 1_760_000_100_000 }, 1);
    await deliverWebhookEvent(source(), { DB: env.DB, fetchImpl, now: () => 1_760_000_200_000 }, 2);
    expect(requests).toHaveLength(2);
    const firstBody = await requests[0]!.text();
    const timestamp = requests[0]!.headers.get(WEBHOOK_HEADERS.timestamp)!;
    const signature = parseWebhookSignatureHeader(requests[0]!.headers.get(WEBHOOK_HEADERS.signature)!)!;
    await expect(hmacHex(secret, buildWebhookSigningPayload(Number(timestamp), firstBody))).resolves.toBe(signature);
    expect(requests.map((request) => request.headers.get(WEBHOOK_HEADERS.delivery))).toEqual([`event-1:${subscriptionId}`, `event-1:${subscriptionId}`]);
    expect(JSON.parse(firstBody)).toMatchObject({ event: "message.received", attempt: 1 });
  });

  it("reports a failing endpoint, then disables it only after the caller's retry cap", async () => {
    const fetchImpl: typeof fetch = async () => new Response(null, { status: 503 });
    let failure: WebhookDeliveryError | undefined;
    try { await deliverWebhookEvent(source(), { DB: env.DB, fetchImpl }, 3); } catch (error) { failure = error as WebhookDeliveryError; }
    expect(failure?.subscriptionIds).toEqual([subscriptionId]);
    await disableFailedWebhookSubscriptions({ DB: env.DB }, failure!.subscriptionIds);
    const row = await env.DB.prepare("SELECT active FROM webhook_subscriptions WHERE id = ?").bind(subscriptionId).first<{ active: number }>();
    expect(row?.active).toBe(0);
  });
});
