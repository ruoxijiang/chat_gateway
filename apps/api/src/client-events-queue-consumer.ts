// T6.1/T6.4's client lifecycle event fan-out. T5.6's DO outbox produces the
// transition exactly once; this queue consumer expands it to subscriptions
// without letting an endpoint outage change the client's persisted status.
import { SafeLogger } from "@chat-gateway/core/redact";
import {
  QUEUE_NAMES,
  WIRE_VERSION,
  type ClientNeedsReauthEventEnvelope,
  type DeadLetterEnvelope,
} from "@chat-gateway/contracts/wire";
import {
  deliverWebhookEvent,
  WebhookDeliveryError,
  type WebhookDeliveryEnv,
} from "./webhook-delivery.js";
import { disableFailedWebhookSubscriptionsAndSync } from "./webhook-subscriptions.js";

const MAX_ATTEMPTS = 3;

export interface ClientEventsQueueConsumerEnv extends WebhookDeliveryEnv {
  CLIENT_EVENTS_DLQ: Pick<Queue<string>, "send">;
  CLIENT_SESSION: DurableObjectNamespace<import("./client-session-do.js").ClientSessionDO>;
  /** Absolute origin of the UI deployment, configured per environment. */
  UI_ORIGIN: string;
}

function toBase64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function isClientNeedsReauthEvent(value: unknown): value is ClientNeedsReauthEventEnvelope {
  if (!value || typeof value !== "object") return false;
  const event = value as Record<string, unknown>;
  return event.v === WIRE_VERSION && event.kind === "client_needs_reauth" &&
    typeof event.eventId === "string" && typeof event.clientId === "string" &&
    typeof event.userId === "string" && typeof event.platform === "string" &&
    typeof event.occurredAt === "number" && typeof event.reauthCooldownUntil === "number";
}

/** A lifecycle webhook can be consumed on an unrelated origin, so a relative
 * route would point at the subscriber instead of the Gateway UI. Keep this
 * deployment-owned base explicit and reject an invalid setting before any
 * endpoint is contacted (the message will use normal retry/DLQ handling). */
function reauthUrl(uiOrigin: string, clientId: string): string {
  const origin = new URL(uiOrigin);
  if ((origin.protocol !== "https:" && origin.protocol !== "http:") || origin.origin !== uiOrigin.replace(/\/$/, "")) {
    throw new Error("UI_ORIGIN must be an absolute origin without a path");
  }
  return new URL(`/clients/${encodeURIComponent(clientId)}/repair`, origin).toString();
}

async function sendToDlq(env: ClientEventsQueueConsumerEnv, raw: string, decoded: ClientNeedsReauthEventEnvelope | undefined, attempts: number, firstAttemptAt: number, stage: "decode" | "validate" | "webhook"): Promise<void> {
  const envelope: DeadLetterEnvelope<ClientNeedsReauthEventEnvelope> = {
    v: WIRE_VERSION,
    kind: "dead_letter",
    envelopeId: crypto.randomUUID(),
    sourceQueue: QUEUE_NAMES.clientEvents,
    dlqQueue: QUEUE_NAMES.clientEventsDlq,
    deadLetteredAt: Date.now(),
    attempts,
    firstAttemptAt,
    lastAttemptAt: Date.now(),
    stage,
    failure: stage === "webhook"
      ? { code: "platform_unreachable", retryable: true, detail: "webhook endpoint failed after max attempts" }
      : { code: "malformed", retryable: false, detail: "invalid client lifecycle event" },
    payload: { decoded, raw: toBase64(raw), originalEnvelopeId: decoded?.eventId, clientId: decoded?.clientId },
  };
  await env.CLIENT_EVENTS_DLQ.send(JSON.stringify(envelope), { contentType: "text" });
}

async function consumeOne(message: Message<string>, env: ClientEventsQueueConsumerEnv): Promise<void> {
  const firstAttemptAt = message.timestamp.getTime();
  let decoded: unknown;
  try { decoded = JSON.parse(message.body); } catch {
    await sendToDlq(env, message.body, undefined, message.attempts, firstAttemptAt, "decode");
    message.ack();
    return;
  }
  if (!isClientNeedsReauthEvent(decoded)) {
    await sendToDlq(env, message.body, undefined, message.attempts, firstAttemptAt, "validate");
    message.ack();
    return;
  }
  try {
    await deliverWebhookEvent({
      eventId: decoded.eventId,
      event: "client.needs_reauth",
      userId: decoded.userId,
      createdAt: decoded.occurredAt,
      data: {
        clientId: decoded.clientId,
        platform: decoded.platform,
        status: "needs_reauth",
        since: decoded.occurredAt,
        lastErrorCode: decoded.lastErrorCode,
        reauthCooldownUntil: decoded.reauthCooldownUntil,
        // This is a UI SPA route, not the API's read-only pairing-event
        // stream. T10.3 owns the screen behind it; the stable route lets a
        // subscriber hand the user directly to that re-pair flow meanwhile.
        reauthUrl: reauthUrl(env.UI_ORIGIN, decoded.clientId),
        notificationPolicy: "webhook-only-no-gateway-email",
      },
    }, env, message.attempts);
    message.ack();
  } catch (error) {
    if (message.attempts >= MAX_ATTEMPTS) {
      if (error instanceof WebhookDeliveryError) await disableFailedWebhookSubscriptionsAndSync(env, error.subscriptionIds);
      await sendToDlq(env, message.body, decoded, message.attempts, firstAttemptAt, "webhook");
      message.ack();
      return;
    }
    SafeLogger.warn("client-events-queue-consumer: webhook delivery failed, retrying", { detail: error instanceof Error ? error.message : String(error) });
    message.retry();
  }
}

export async function handleClientEventsQueueBatch(batch: MessageBatch<string>, env: ClientEventsQueueConsumerEnv): Promise<void> {
  for (const message of batch.messages) await consumeOne(message, env);
}

export function isClientEventsQueueBatch(batch: Pick<MessageBatch<unknown>, "queue">): boolean {
  return batch.queue.startsWith("chat-gateway-client-events-");
}
