import { ClientSessionDO, CORE_PACKAGE_NAME } from "@chat-gateway/core";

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
} satisfies ExportedHandler;
