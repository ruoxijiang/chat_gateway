// T6.1 signed webhook fan-out. This module deliberately starts from a
// persisted source event (not an API request), so a failing subscriber can
// never roll back inbound message persistence.
import {
  disableWebhookSubscription,
  listActiveWebhookSubscriptions,
} from "@chat-gateway/core";
import {
  WEBHOOK_HEADERS,
  buildWebhookSigningPayload,
  formatWebhookSignatureHeader,
  type WebhookEventName,
  type WebhookPayload,
} from "@chat-gateway/contracts/wire";

export interface WebhookDeliverySource {
  /** Stable producer event id. Combined with subscription id for dedup. */
  eventId: string;
  event: WebhookEventName;
  userId: string;
  createdAt: number;
  data: WebhookPayload["data"];
}

export interface WebhookDeliveryEnv {
  DB: D1Database;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class WebhookDeliveryError extends Error {
  constructor(readonly subscriptionIds: readonly string[]) {
    super(`webhook delivery failed for ${subscriptionIds.length} subscription(s)`);
  }
}

function subscribedTo(events: string, event: WebhookEventName): boolean {
  try {
    const parsed: unknown = JSON.parse(events);
    return Array.isArray(parsed) && parsed.includes(event);
  } catch {
    // A malformed internal row must not turn into an accidental broad
    // subscription. It is inert until an operator corrects it.
    return false;
  }
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sign(secret: string, timestampSeconds: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(buildWebhookSigningPayload(timestampSeconds, body)));
  return formatWebhookSignatureHeader(hex(signature));
}

/** Delivers every matching subscription once. Queue retry owns backoff; this
 * function only reports the set that failed so the caller can retry or,
 * after its capped attempts, disable exactly those subscriptions. */
export async function deliverWebhookEvent(source: WebhookDeliverySource, env: WebhookDeliveryEnv, attempt: number): Promise<void> {
  const subscriptions = await listActiveWebhookSubscriptions(env.DB, source.userId);
  const fetchImpl = env.fetchImpl ?? fetch;
  const timestamp = Math.floor((env.now ?? Date.now)() / 1000);
  const failures: string[] = [];
  for (const subscription of subscriptions) {
    if (!subscribedTo(subscription.events, source.event)) continue;
    const payload = {
      v: 1,
      deliveryId: `${source.eventId}:${subscription.id}`,
      attempt,
      event: source.event,
      createdAt: source.createdAt,
      userId: source.userId,
      subscriptionId: subscription.id,
      data: source.data,
    } as WebhookPayload;
    const body = JSON.stringify(payload);
    try {
      const response = await fetchImpl(subscription.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [WEBHOOK_HEADERS.signature]: await sign(subscription.secret, timestamp, body),
          [WEBHOOK_HEADERS.timestamp]: String(timestamp),
          [WEBHOOK_HEADERS.delivery]: payload.deliveryId,
          [WEBHOOK_HEADERS.event]: payload.event,
        },
        body,
      });
      if (!response.ok) failures.push(subscription.id);
    } catch {
      failures.push(subscription.id);
    }
  }
  if (failures.length) throw new WebhookDeliveryError(failures);
}

/** Once Queue has exhausted its bounded attempts, retire only the failing
 * endpoints. Healthy subscriptions remain active and persisted messages are
 * already durable, so a bad URL never blocks gateway ingestion. */
export async function disableFailedWebhookSubscriptions(env: WebhookDeliveryEnv, subscriptionIds: readonly string[]): Promise<void> {
  await Promise.all(subscriptionIds.map((id) => disableWebhookSubscription(env.DB, id)));
}
