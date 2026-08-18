import { ClientSessionDO, CORE_PACKAGE_NAME } from "@chat-gateway/core";
import { handleInboundQueueBatch } from "./inbound-queue-consumer.js";

// Re-exported so wrangler's durable_objects binding (apps/api/wrangler.jsonc)
// can resolve the class from this Worker's main script. Real behaviour is
// T3.2's job — see packages/core/src/do/client-session-do.ts.
export { ClientSessionDO };

// T2.1 skeleton. Routing (T4.1), auth, and every real endpoint land in Phase 4+.
export default {
  async fetch(): Promise<Response> {
    return new Response(`chat-gateway-api not yet implemented (${CORE_PACKAGE_NAME})`, {
      status: 501,
    });
  },
  // T3.4: the inbound queue consumer (design-spec §10). `batch`'s real
  // runtime Body is always a string here — this Worker's own producer
  // (client-session-do.ts's enqueueInboundEvent) is the only thing that
  // ever writes to chat-gateway-inbound-{env} (wrangler.jsonc), always with
  // contentType: "text" — but ExportedHandler's ambient `queue()` signature
  // types `batch` as MessageBatch<unknown>, which Message<unknown>.body's
  // `unknown` (not assignable to `string`) makes impossible to pass to
  // handleInboundQueueBatch without a cast. One explicit cast at this exact
  // trust boundary, not a broader `any`.
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    await handleInboundQueueBatch(batch as MessageBatch<string>, env);
  },
} satisfies ExportedHandler<Env>;
