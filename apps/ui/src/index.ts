// T2.1 skeleton. The real pairing SSE handler (§11) lands with T5.2/T7.x.
// run_worker_first scopes this Worker to /api/pairing-events only — every
// other request is served directly from ./public as a static asset.
export default {
  async fetch(): Promise<Response> {
    return new Response("chat-gateway-ui pairing-events not yet implemented", {
      status: 501,
    });
  },
} satisfies ExportedHandler;
