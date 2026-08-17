// S0.3 spike: separate long-poll stub Worker, deliberately deployed as a
// second Worker (not part of the DO's own script) because Cloudflare blocks
// a Worker from fetch()-ing its own zone (error 1042 -- "Worker tried to
// fetch from another Worker on the same zone") unless the
// global_fetch_strictly_public compat flag is set. Splitting into a genuinely
// separate Worker sidesteps that and is arguably more faithful to the real
// architecture anyway: the DO's alarm handler makes a real cross-origin
// subrequest to simulate WeChat's external getUpdates endpoint, exactly like
// production would.
//
// THROWAWAY code -- not part of the production build.
//
// Deterministic and stateless: given ?cursor=N, sleeps ~pollMs then returns
// {cursor: N+1, messages: [{msgId: N, ts}]}.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== "/stub/getUpdates") {
      return new Response("not found", { status: 404 });
    }
    const cursor = Number(url.searchParams.get("cursor") ?? "0");
    const pollMs = Math.min(Number(url.searchParams.get("pollMs") ?? "35000"), 120000);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const nextCursor = cursor + 1;
    return Response.json({
      cursor: nextCursor,
      messages: [{ msgId: cursor, ts: Date.now() }],
    });
  },
};
