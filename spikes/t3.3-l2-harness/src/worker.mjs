// T3.3 L2 spike harness. THROWAWAY code — not part of the production
// build; excluded from any future build path. See
// docs/implementation-plan.md (search "### T3.3") for the task this exists
// to satisfy, and spikes/s0.3-do-eviction/README.md for the methodology
// this mirrors (real forced/natural eviction, real cadence measurement).
//
// This Worker owns no Durable Object class of its own — CLIENT_SESSION is a
// cross-script binding (wrangler.jsonc: script_name: "chat-gateway-api-dev")
// that reaches the SAME live ClientSessionDO instances the real deployed
// dev API already created and connected via its normal REST surface
// (POST /v1/clients, /verify-code). DO identity is scoped to
// (owning script, class, id) — not to which Worker holds the binding — so
// idFromName(clientId) here resolves to the exact same object production
// addresses, with its real, already-accumulated storage (incarnation,
// health, poll cursor).
//
// Deliberately read-mostly: `status` relays getHealth() verbatim (includes
// `incarnation`, the field T3.3's L2 needs and the public REST surface
// intentionally does not expose — see docs/decisions/0004 for why keeping
// internal fields off the public Client schema is a deliberate choice, not
// an oversight this harness should "fix" there). `register-interest` calls
// the one write RPC needed to drive the hot/warm/idle cadence ladder for
// real, since nothing on the real public REST surface calls it either
// (T3.3 leaves it deliberately unwired until T6.2).

function stubFor(env, clientId) {
  const id = env.CLIENT_SESSION.idFromName(clientId);
  return env.CLIENT_SESSION.get(id);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/do\/([^/]+)\/(status|register-interest)$/);
    if (!m) {
      return Response.json({ error: "not found", path: url.pathname }, { status: 404 });
    }
    const [, clientId, action] = m;
    const stub = stubFor(env, clientId);
    try {
      if (action === "status") {
        const result = await stub.getHealth({ clientId });
        return Response.json({ at: Date.now(), result });
      }
      if (action === "register-interest" && request.method === "POST") {
        const body = await request.json();
        const ttlMs = Number(body.ttlMs ?? 0);
        if (!(ttlMs > 0)) {
          return Response.json({ error: "ttlMs must be a positive number" }, { status: 400 });
        }
        const result = await stub.registerInterest({ clientId, ttlMs });
        return Response.json({ at: Date.now(), result });
      }
      return Response.json({ error: "method not allowed" }, { status: 405 });
    } catch (err) {
      return Response.json({ error: String((err && err.stack) || err) }, { status: 500 });
    }
  },
};
