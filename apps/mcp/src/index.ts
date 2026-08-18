// T2.1 skeleton. The real proxy (T9.2) is a direct, typed translation of
// every MCP tool call to an API Worker REST call — no business logic here.
export default {
  async fetch(): Promise<Response> {
    return new Response("chat-gateway-mcp not yet implemented", { status: 501 });
  },
} satisfies ExportedHandler;
