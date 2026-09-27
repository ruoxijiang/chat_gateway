// T4.4 — the outbound queue consumer half of design-spec §10's "outbound-
// send retry/backoff, decoupling 'API accepted the send' from 'platform
// actually delivered it'". packages/core/src/do/client-session-do.ts's
// enqueueOutboundRetry() (executeSend()'s fallback) is the producer half:
// an inline adapter.sendMessage() failure inserts the message row as
// `status: 'queued'` and pushes an OutboundSendEnvelope here rather than
// surfacing platform_rejected to the caller immediately.
//
// Every actual platform call happens inside the owning client's DO
// (design-spec §4: "the API Worker never talks to a platform directly; it
// always routes through the owning client's DO by ID") via the
// retryOutboundSend RPC (C1.5) — this consumer's own job is decode,
// validate, call that RPC once, and translate the RpcResult into
// ack/retry/give-up. It never touches D1 or the adapter directly, unlike
// inbound-queue-consumer.ts (which owns persistence itself): the DO already
// owns every D1 write on this path (the guarded `queued -> sent`/`failed`
// transitions), so there is nothing left for this file to write.
//
// Body is a JSON-stringified string (contentType: "text"), not the default
// "json" content type — same reasoning as INBOUND_QUEUE (see
// client-session-do.ts's OUTBOUND_QUEUE binding doc comment):
// DeadLetterEnvelope.payload.raw (wire.ts) is "the original body bytes",
// only meaningful if the wire body really is text.
import { SafeLogger } from "@chat-gateway/core/redact";
import {
  QUEUE_NAMES,
  WIRE_VERSION,
  type DeadLetterEnvelope,
  type DeadLetterStage,
  type OutboundSendEnvelope,
  type WireError,
} from "@chat-gateway/contracts/wire";
import { clientSessionStub } from "./router.js";

/** Matches inbound-queue-consumer.ts's identical constant and rationale —
 * this consumer gives up (and dead-letters itself) at this many total
 * queue-level deliveries, rather than exhausting the platform's own
 * `max_retries` (wrangler.jsonc) with no structured record beyond bare
 * automatic forwarding. Must stay `<=` every environment's
 * `queues.consumers[].max_retries` for `chat-gateway-outbound-{env}`
 * (currently 3, T4.4) — no shared constant crosses the TS/JSONC boundary,
 * so this is a manually-kept invariant; change both together.
 *
 * Counts queue-level deliveries only — the inline attempt inside
 * `executeSend()` that produced the original `queued` row is a separate,
 * earlier attempt this counter does not see. "An adapter failing its first
 * two attempts yields exactly one delivered message" (T4.4's own "Tests
 * first") is satisfiable well within this cap: inline attempt fails, first
 * queue delivery fails, second queue delivery succeeds — two queue-level
 * attempts, one of which is a retry. */
const MAX_ATTEMPTS = 3;

/** The minimal environment this consumer needs — duck-typed rather than the
 * full generated apps/api `Env`, matching `InboundQueueConsumerEnv`'s own
 * reasoning: a test can hand it a fake `OUTBOUND_DLQ` collector without
 * needing a real local Queue. `CLIENT_SESSION` is `Env`'s own binding type
 * verbatim (not further narrowed): its `.get()` return type is specific to
 * `ClientSessionDO`'s real RPC surface (`retryOutboundSend`,
 * `markOutboundSendFailed`), which a generic `DurableObjectNamespace` Pick
 * cannot express — this is exactly why `clientSessionStub()` (router.ts)
 * accepts `Pick<Env, "CLIENT_SESSION">` rather than a hand-rolled shape. */
export interface OutboundQueueConsumerEnv extends Pick<Env, "CLIENT_SESSION"> {
  /** Used only to re-enqueue capacity-waiting envelopes with a fresh Queue
   * attempt budget. Sending succeeds before the current delivery is acked. */
  OUTBOUND_QUEUE: Pick<Queue<string>, "send">;
  OUTBOUND_DLQ: Pick<Queue<string>, "send">;
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Runtime validation of a decoded queue body against OutboundSendEnvelope's
 * required shape — mirrors `isInboundEventEnvelope`'s reasoning exactly
 * (inbound-queue-consumer.ts): only the fields this consumer actually
 * dereferences, not every optional field. */
function isOutboundSendEnvelope(value: unknown): value is OutboundSendEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.kind !== "outbound_send") return false;
  if (typeof v.clientId !== "string" || typeof v.conversationId !== "string") return false;
  if (typeof v.idempotencyKey !== "string") return false;
  if (typeof v.content !== "object" || v.content === null) return false;
  return true;
}

async function sendToDlq(
  env: OutboundQueueConsumerEnv,
  raw: string,
  decoded: OutboundSendEnvelope | undefined,
  stage: DeadLetterStage,
  failure: WireError,
  attempts: number,
  firstAttemptAt: number,
): Promise<void> {
  const envelope: DeadLetterEnvelope<OutboundSendEnvelope> = {
    v: WIRE_VERSION,
    kind: "dead_letter",
    envelopeId: crypto.randomUUID(),
    sourceQueue: QUEUE_NAMES.outbound,
    dlqQueue: QUEUE_NAMES.outboundDlq,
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
  await env.OUTBOUND_DLQ.send(JSON.stringify(envelope), { contentType: "text" });
}

/** The consumer's one "give up" path — reached either because
 * `retryOutboundSend` reported a non-retryable `WireError`
 * (`client_needs_reauth`, §11's fail-fast rule; `malformed`, an unknown
 * `conversationId`) or because `MAX_ATTEMPTS` is exhausted on a retryable
 * one. Writes the structured DLQ record — the "surfaced reason" T4.4's own
 * "Tests first" asks for — BEFORE the guarded `'failed'` transition, not
 * after.
 *
 * **Round-1 review fix (T4.4, 2026-08-19):** the original order was DB
 * transition first, DLQ write second. If the DLQ write then threw (a real
 * Queues-producer failure — quota, transient error, oversized payload), the
 * throw propagated out through `consumeOne`'s catch-all into
 * `message.retry()`, but by then the row was already `'failed'` — a
 * redelivery's pre-check in `attemptRetryOutboundSend`
 * (client-session-do.ts) sees a non-`'queued'` row and returns
 * `{ delivered: false }` without ever calling `retryOutboundSend`'s adapter
 * path again, so `consumeOne` acks immediately and no DLQ entry is ever
 * written — the failure reason silently vanishes, forever. Writing the DLQ
 * record first closes this: if the record write fails, this function
 * throws before the status transition, the message is retried, and the
 * *next* delivery (with the row still `'queued'`, or already resolved by a
 * concurrent success — either way handled by `retryOutboundSend`'s own
 * guards) reaches this function again. The only cost is a possible
 * duplicate DLQ record if `markOutboundSendFailed` itself is what fails
 * after a successful DLQ write on a later attempt — harmless, and far
 * better than silently losing the one record that exists to answer "why
 * did this fail" at all. `markOutboundSendFailed`'s own guarded UPDATE
 * (`markOutboundFailedIfQueued`) is idempotent regardless of how many times
 * this function reaches it. */
async function giveUp(
  env: OutboundQueueConsumerEnv,
  message: Message<string>,
  envelope: OutboundSendEnvelope,
  failure: WireError,
  firstAttemptAt: number,
): Promise<void> {
  await sendToDlq(env, message.body, envelope, "adapter", failure, message.attempts, firstAttemptAt);
  const stub = clientSessionStub(env, envelope.clientId);
  await stub.markOutboundSendFailed({ clientId: envelope.clientId, idempotencyKey: envelope.idempotencyKey, failure });
  message.ack();
}

async function consumeOne(message: Message<string>, env: OutboundQueueConsumerEnv): Promise<void> {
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

  // 3. Validate.
  const envelope = isOutboundSendEnvelope(parsed) ? parsed : undefined;
  if (!envelope) {
    await sendToDlq(
      env,
      message.body,
      undefined,
      "validate",
      { code: "malformed", retryable: false, detail: "missing required field" },
      message.attempts,
      firstAttemptAt,
    );
    message.ack();
    return;
  }

  // 4. Attempt delivery through the owning client's DO — the only path to
  //    the adapter (design-spec §4). Everything from here on is wrapped: an
  //    RPC that *throws* (infrastructure failure, not an `ok: false`
  //    result) must still resolve to a per-message retry, never escape this
  //    function — an uncaught throw here would propagate out of
  //    `handleOutboundQueueBatch`'s loop and fail the whole batch, exactly
  //    the head-of-line block QUEUE_CONSUMER_ACK_POLICY exists to prevent
  //    (mirrors inbound-queue-consumer.ts's own persist-step try/catch).
  try {
    const stub = clientSessionStub(env, envelope.clientId);
    const result = await stub.retryOutboundSend({
      clientId: envelope.clientId,
      conversationId: envelope.conversationId,
      idempotencyKey: envelope.idempotencyKey,
      content: envelope.content,
    });

    if (result.ok) {
      // `delivered: false` means a concurrent/earlier delivery already won
      // the guarded transition — dedup, not a failure (the outbound-side
      // counterpart of DEDUP_IS_NOT_A_FAILURE). Either way, ack.
      message.ack();
      return;
    }

    // A rate limit is capacity waiting, not a failed delivery attempt: its
    // precise reset time can outlast this queue's generic platform-failure
    // budget. Re-enqueue a fresh delivery (not Message.retry()) after the
    // DO's authoritative permit time: Queue retry attempts are capped, while
    // a busy client can legitimately need several permit windows.
    const rateLimited = result.error.code === "rate_limited";
    if (!result.error.retryable || (!rateLimited && message.attempts >= MAX_ATTEMPTS)) {
      await giveUp(env, message, envelope, result.error, firstAttemptAt);
      return;
    }

    SafeLogger.warn("outbound-queue-consumer: send failed, retrying", {
      detail: result.error.detail,
    });
    if (rateLimited && result.error.retryAfterMs !== undefined) {
      await env.OUTBOUND_QUEUE.send(message.body, {
        contentType: "text",
        delaySeconds: Math.max(1, Math.ceil(result.error.retryAfterMs / 1_000)),
      });
      message.ack();
      return;
    }
    message.retry();
  } catch (e) {
    SafeLogger.warn("outbound-queue-consumer: RPC threw, retrying", {
      detail: e instanceof Error ? e.message : String(e),
    });
    message.retry();
  }
}

/** The exported Worker's `queue()` handler delegates here for
 * `chat-gateway-outbound-{env}` batches — see apps/api/src/index.ts, which
 * dispatches on `batch.queue` between this and `handleInboundQueueBatch`.
 * Per-message ack/retry throughout (QUEUE_CONSUMER_ACK_POLICY, wire.ts):
 * one poisoned or slow message never holds up its batch-mates. */
export async function handleOutboundQueueBatch(
  batch: MessageBatch<string>,
  env: OutboundQueueConsumerEnv,
): Promise<void> {
  for (const message of batch.messages) {
    await consumeOne(message, env);
  }
}

/** apps/api/src/index.ts's single `queue()` handler is invoked for both
 * `chat-gateway-inbound-{env}` and `chat-gateway-outbound-{env}` batches
 * (wrangler.jsonc's `queues.consumers` array) — `batch.queue` (the real
 * bound queue's resource name) is the only way to tell them apart, since
 * Cloudflare does not route to a different exported function per queue.
 * Matches wrangler.jsonc's naming convention exactly
 * (`chat-gateway-outbound-{dev,staging,prod}`); a mismatch here would
 * silently route outbound traffic through the inbound consumer instead of
 * failing loudly, so this is covered by wrangler-config tests asserting the
 * naming convention holds. */
export function isOutboundQueueBatch(batch: Pick<MessageBatch<unknown>, "queue">): boolean {
  return batch.queue.startsWith("chat-gateway-outbound-");
}
