import { CORE_PACKAGE_NAME } from "@chat-gateway/core";

// T2.1 skeleton. Routing (T4.1), auth, and every real endpoint land in Phase 4+.
export default {
  async fetch(): Promise<Response> {
    return new Response(`chat-gateway-api not yet implemented (${CORE_PACKAGE_NAME})`, {
      status: 501,
    });
  },
} satisfies ExportedHandler;
