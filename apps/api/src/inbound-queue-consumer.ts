// T3.4 — the inbound queue consumer half of design-spec §10's inbound event
// path (packages/core/src/do/client-session-do.ts's enqueueInboundEvent()
// is the producer half). Implements C1.5's InboundEventEnvelope contract
// exactly as proven sufficient by contracts/wire.queue-sufficiency.test.ts —
// this file's `consumeOne` is the real version of that test's `makeConsumer`
// reference consumer, run against real D1 and a real Cloudflare Queues
// MessageBatch instead of node:sqlite + SimQueue.
//
// Body is a JSON-stringified string (contentType: "text"), not the default
// "json" content type — see client-session-do.ts's INBOUND_QUEUE binding
// doc comment for why: DeadLetterEnvelope.payload.raw (wire.ts) is
// specified as "the original body bytes", which is only meaningful if the
// wire body really is text, not an already-deserialized object.
import {
  insertAttachment,
  insertMessage,
  getMessageByClientExternalId,
  updateContextTokenIfNewest,
  upsertContactOnObservation,
  upsertConversationOnObservation,
} from "@chat-gateway/core";
import { SafeLogger } from "@chat-gateway/core/redact";
import {
  QUEUE_NAMES,
  WIRE_VERSION,
  type DeadLetterEnvelope,
  type DeadLetterStage,
  type InboundEventEnvelope,
  type WireError,
} from "@chat-gateway/contracts/wire";
import {
  deliverWebhookEvent,
  WebhookDeliveryError,
} from "./webhook-delivery.js";
import { disableFailedWebhookSubscriptionsAndSync } from "./webhook-subscriptions.js";

/** Matches wire.queue-sufficiency.test.ts's reference consumer — a
 * transient failure gets this many total attempts (including the first)
 * before this consumer gives up and routes it to the DLQ itself, rather
 * than exhausting the platform's own `max_retries` (wrangler.jsonc) with no
 * record beyond the platform's bare automatic forwarding.
 *
 * Must stay `<=` every environment's `queues.consumers[].max_retries` in
 * wrangler.jsonc (currently 3 for dev/staging/prod, T3.4). If this consumer
 * gave up later than the platform does, the platform's own bare forwarding
 * would win the race and the message would reach the DLQ without this
 * consumer's structured DeadLetterEnvelope. No shared constant exists across
 * the TS/JSONC boundary — wrangler.jsonc isn't importable from Worker code —
 * so this is a manually-kept invariant; change both together. */
const MAX_ATTEMPTS = 3;

/** The minimal environment this consumer needs — duck-typed rather than the
 * full generated apps/api `Env`, so a test can hand it a fake INBOUND_DLQ
 * collector without needing a real local Queue (see the test file's own
 * header for why that's not straightforward to read back from). */
export interface InboundQueueConsumerEnv {
  DB: D1Database;
  INBOUND_DLQ: Pick<Queue<string>, "send">;
  CLIENT_SESSION: DurableObjectNamespace<import("./client-session-do.js").ClientSessionDO>;
  fetchImpl?: typeof fetch;
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function isUniqueViolation(err: unknown, columns: readonly string[]): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("UNIQUE constraint failed") && columns.every((c) => message.includes(c));
}

/** Runtime validation of a decoded queue body against InboundEventEnvelope's
 * required shape — TypeScript's `Message<string>.body` type says nothing
 * about what actually arrived on the wire (design-spec §10: Queues carries
 * arbitrary producer traffic, and even a same-repo producer bug should DLQ,
 * not throw). Deliberately checks only the fields this consumer actually
 * dereferences, not every optional field. */
function isInboundEventEnvelope(value: unknown): value is InboundEventEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.kind !== "inbound_message") return false;
  if (typeof v.clientId !== "string" || typeof v.userId !== "string") return false;
  if (typeof v.fromContactExternalId !== "string") return false;
  if (typeof v.receivedAt !== "number") return false;
  const conversation = v.conversation;
  if (typeof conversation !== "object" || conversation === null) return false;
  if (typeof (conversation as Record<string, unknown>).externalId !== "string") return false;
  if (typeof (conversation as Record<string, unknown>).type !== "string") return false;
  const message = v.message;
  if (typeof message !== "object" || message === null) return false;
  if (typeof (message as Record<string, unknown>).sentAt !== "number") return false;
  if (typeof (message as Record<string, unknown>).contentType !== "string") return false;
  return true;
}

async function sendToDlq(
  env: InboundQueueConsumerEnv,
  raw: string,
  decoded: InboundEventEnvelope | undefined,
  stage: DeadLetterStage,
  failure: WireError,
  attempts: number,
  firstAttemptAt: number,
): Promise<void> {
  const envelope: DeadLetterEnvelope<InboundEventEnvelope> = {
    v: WIRE_VERSION,
    kind: "dead_letter",
    envelopeId: crypto.randomUUID(),
    sourceQueue: QUEUE_NAMES.inbound,
    dlqQueue: QUEUE_NAMES.inboundDlq,
    deadLetteredAt: Date.now(),
    attempts,
    firstAttemptAt,
    lastAttemptAt: Date.now(),
    stage,
    failure,
    payload: {
      decoded,
      raw: toBase64(raw),
      originalEnvelopeId: decoded?.envelopeId,
      clientId: decoded?.clientId,
    },
  };
  await env.INBOUND_DLQ.send(JSON.stringify(envelope), { contentType: "text" });
}

async function consumeOne(message: Message<string>, env: InboundQueueConsumerEnv): Promise<void> {
  const firstAttemptAt = message.timestamp.getTime();

  // 1. Decode.
  let parsed: unknown;
  try {
    parsed = JSON.parse(message.body);
  } catch {
    await sendToDlq(
      env,
      message.body,
      undefined,
      "decode",
      { code: "malformed", retryable: false, detail: "body is not JSON" },
      message.attempts,
      firstAttemptAt,
    );
    message.ack();
    return;
  }

  // 2. Version gate (WIRE_FORWARD_COMPAT).
  const v = (parsed as { v?: unknown }).v;
  if (typeof v === "number" && v > WIRE_VERSION) {
    await sendToDlq(
      env,
      message.body,
      undefined,
      "validate",
      { code: "unsupported_version", retryable: false },
      message.attempts,
      firstAttemptAt,
    );
    message.ack();
    return;
  }

  // 3. Validate. A message without a platform message id cannot be
  //    deduplicated by C1.1's partial index (idx_messages_client_external),
  //    so it must be rejected here, not inserted with a NULL external_id.
  const validated = isInboundEventEnvelope(parsed) ? parsed : undefined;
  const externalId = validated?.message.externalId;
  if (!validated || !externalId) {
    await sendToDlq(
      env,
      message.body,
      validated,
      "validate",
      { code: "malformed", retryable: false, detail: "missing dedup key or required field" },
      message.attempts,
      firstAttemptAt,
    );
    message.ack();
    return;
  }
  const envelope = validated;

  try {
    const now = envelope.receivedAt;

    const conversation = await upsertConversationOnObservation(env.DB, {
      id: crypto.randomUUID(),
      client_id: envelope.clientId,
      type: envelope.conversation.type,
      external_id: envelope.conversation.externalId,
      reply_to_user_id: envelope.conversation.replyToUserExternalId ?? null,
      display_name: envelope.conversation.displayName ?? null,
      participants: JSON.stringify(envelope.conversation.participantExternalIds ?? []),
      created_at: now,
      updated_at: now,
    });

    await upsertContactOnObservation(env.DB, {
      id: crypto.randomUUID(),
      client_id: envelope.clientId,
      external_id: envelope.fromContactExternalId,
      created_at: now,
      updated_at: now,
    });

    const inboundAttachment = envelope.message.attachment;
    if (inboundAttachment?.attachmentId && inboundAttachment.r2Key) {
      try {
        await insertAttachment(env.DB, {
          id: inboundAttachment.attachmentId,
          client_id: envelope.clientId,
          r2_key: inboundAttachment.r2Key,
          content_type: inboundAttachment.contentType,
          file_name: null,
          size_bytes: inboundAttachment.sizeBytes,
          platform_ref_blob: null,
          key_id: null,
          created_at: now,
        });
      } catch (err) {
        // Queue redelivery repeats the already-written R2 key/attachment id.
        // The primary key is the durable dedup boundary for this side effect.
        if (!isUniqueViolation(err, ["attachments.id"])) throw err;
      }
    }

    try {
      await insertMessage(env.DB, {
        id: crypto.randomUUID(),
        conversation_id: conversation.id,
        client_id: envelope.clientId,
        direction: "inbound",
        content_type: envelope.message.contentType,
        body: envelope.message.body ?? null,
        attachment_id: inboundAttachment?.attachmentId ?? null,
        caption: null,
        external_id: externalId,
        idempotency_key: null,
        sent_at: envelope.message.sentAt,
        status: "delivered",
        created_at: now,
      });
    } catch (err) {
      if (!isUniqueViolation(err, ["client_id", "external_id"])) throw err;
      // DEDUP_IS_NOT_A_FAILURE (wire.ts) — a redelivery, not an error. Falls
      // through to the (harmless, idempotent) context_token guard below and
      // then acks, same as a fresh insert.
    }

    if (envelope.contextToken !== undefined) {
      await updateContextTokenIfNewest(
        env.DB,
        conversation.id,
        envelope.contextToken,
        envelope.conversation.replyToUserExternalId ?? null,
        now,
        envelope.message.sentAt,
      );
    }

    const persistedMessage = await getMessageByClientExternalId(env.DB, envelope.clientId, externalId);
    if (!persistedMessage) throw new Error("inbound message disappeared after persistence");
    await deliverWebhookEvent({
      // Queue envelope ids identify a producer attempt, while the persisted
      // message id survives platform duplicates/redeliveries. Subscribers
      // dedup on deliveryId, so this must use the latter.
      eventId: persistedMessage.id,
      event: "message.received",
      userId: envelope.userId,
      createdAt: envelope.receivedAt,
      data: {
        clientId: envelope.clientId,
        platform: envelope.platform,
        conversationId: conversation.id,
        conversationExternalId: envelope.conversation.externalId,
        conversationType: envelope.conversation.type,
        messageId: persistedMessage.id,
        ...(persistedMessage.external_id ? { messageExternalId: persistedMessage.external_id } : {}),
        fromContactExternalId: envelope.fromContactExternalId,
        contentType: envelope.message.contentType,
        ...(inboundAttachment?.attachmentId ? { attachmentId: inboundAttachment.attachmentId } : {}),
        sentAt: envelope.message.sentAt,
      },
    }, { DB: env.DB, fetchImpl: env.fetchImpl }, message.attempts);

    message.ack();
  } catch (err) {
    const webhookFailure = err instanceof WebhookDeliveryError ? err : undefined;
    if (message.attempts >= MAX_ATTEMPTS) {
      if (webhookFailure) await disableFailedWebhookSubscriptionsAndSync(env, webhookFailure.subscriptionIds);
      await sendToDlq(
        env,
        message.body,
        envelope,
        webhookFailure ? "webhook" : "persist",
        webhookFailure
          ? { code: "platform_unreachable", retryable: true, detail: "webhook endpoint failed after max attempts" }
          : { code: "persistence_failed", retryable: true, detail: "max attempts exhausted" },
        message.attempts,
        firstAttemptAt,
      );
      // Acked, not left for the platform's own max_retries: this consumer
      // already recorded a structured DeadLetterEnvelope, so leaving the
      // message for automatic DLQ forwarding too would just duplicate it.
      message.ack();
      return;
    }
    SafeLogger.warn("inbound-queue-consumer: persistence failed, retrying", {
      detail: err instanceof Error ? err.message : String(err),
    });
    message.retry();
  }
}

/** The exported Worker's `queue()` handler delegates here — see
 * apps/api/src/index.ts. Per-message ack/retry throughout
 * (QUEUE_CONSUMER_ACK_POLICY, wire.ts): one poisoned or slow message never
 * holds up its batch-mates. */
export async function handleInboundQueueBatch(
  batch: MessageBatch<string>,
  env: InboundQueueConsumerEnv,
): Promise<void> {
  for (const message of batch.messages) {
    await consumeOne(message, env);
  }
}
