import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { ALL_SCOPES, ROUTE_SCOPE_TABLE } from "@chat-gateway/contracts/auth";
import { insertClient } from "@chat-gateway/core";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { afterEach, describe, expect, it } from "vitest";
import { clearHandlersForTesting, clientSessionId, clientSessionStub, handleRequest, matchRoute, registerHandler } from "../src/router.js";
import { testOAuthHeaders as devAuthHeaders } from "./helpers/test-oauth-headers.js";

// T4.1's own "Tests first" line: a router-drift test (every C1.2 path is
// routed, no route exists outside C1.2's combined registry) and an
// architecture test (no-outbound-fetch.test.ts, at the repo root). This file
// also covers the "Implementation" line's other two deliverables — DO
// addressing and request-body validation — even though neither is named in
// "Tests first" verbatim, per CLAUDE.md's "tests come with the task."

const FAKE_ID = "11111111-1111-1111-1111-111111111111";

function concretePath(template: string): string {
  return template.replace(/\{[^}]+\}/g, FAKE_ID);
}

async function createSessionCookie(): Promise<{ cookie: string; userId: string }> {
  const userId = crypto.randomUUID();
  const password = "router scope session password";
  await env.DB.prepare(
    "INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)",
  ).bind(userId, `${userId}@example.test`, await hashPassword(password), Date.now(), Date.now()).run();
  const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email: `${userId}@example.test`, password });
  return { cookie: `cg_session=${encodeURIComponent(session.sessionId)}`, userId };
}

async function seedClientForUser(userId: string, id = crypto.randomUUID()): Promise<string> {
  const now = Date.now();
  await insertClient(env.DB, {
    id,
    user_id: userId,
    platform: "wechat",
    status: "pairing",
    label: null,
    credential_blob: null,
    key_id: null,
    ilink_bot_id: null,
    ilink_user_id: null,
    base_url: null,
    get_updates_buf: null,
    allow_from: "[]",
    last_successful_poll_at: null,
    consecutive_failures: 0,
    last_error_code: null,
    health_updated_at: null,
    created_at: now,
    updated_at: now,
  });
  return id;
}

afterEach(() => {
  clearHandlersForTesting();
});

describe("router-drift: every C1.2 path is routed", () => {
  it.each(ROUTE_SCOPE_TABLE.map((e) => [e.operationId, e] as const))("%s matches its own C1.2 method+path", (_id, entry) => {
    const match = matchRoute(entry.method, concretePath(entry.path));
    expect(match).toBeDefined();
    expect(match?.operationId).toBe(entry.operationId);
    expect(match?.registry).toBe(entry.registry);
  });

  it("extracts every path param by name", () => {
    const match = matchRoute(
      "GET",
      "/v1/admin/users/aaaaaaaa-0000-0000-0000-000000000000/clients/bbbbbbbb-0000-0000-0000-000000000000/conversations",
    );
    expect(match?.operationId).toBe("adminListUserConversations");
    expect(match?.params).toEqual({
      id: "aaaaaaaa-0000-0000-0000-000000000000",
      cid: "bbbbbbbb-0000-0000-0000-000000000000",
    });
  });

  it("adminListUserMessages extracts all three path params (id, cid, cvid)", () => {
    const match = matchRoute(
      "GET",
      "/v1/admin/users/u-1/clients/c-1/conversations/cv-1/messages",
    );
    expect(match?.params).toEqual({ id: "u-1", cid: "c-1", cvid: "cv-1" });
  });

  it("ROUTE_SCOPE_TABLE itself has no duplicate operationId (round-1 review: the preceding it.each block proves every entry matches ITSELF correctly, which can't detect two entries accidentally sharing one operationId — this checks the data, not the router)", () => {
    const ids = ROUTE_SCOPE_TABLE.map((e) => e.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // No two of the templates can ambiguously match the same concrete path:
  // each `{param}` segment compiles to `[^/]+`, which can never cross a
  // literal `/`, so two templates only collide if they have the identical
  // segment *count* and *shape* end to end — verified by hand across all 23
  // entries (round-1 review), and again by hand for the two T7.2 additions
  // (`/admin/bootstrap`, `/account/password` — both param-free, and no
  // other entry shares either literal prefix), rather than asserted here,
  // since building a synthetic colliding route table just to exercise this
  // would test a
  // fixture, not the real one.
});

describe("router-drift: no route exists outside C1.2's registry (§2 non-goals, mechanically)", () => {
  const forbidden: Array<[string, string]> = [
    ["POST", "/v1/conversations"], // no conversation origination
    ["DELETE", `/v1/messages/${FAKE_ID}`], // no message deletion
    ["POST", `/v1/conversations/${FAKE_ID}/contacts`], // no contacts write verb
    ["PUT", `/v1/conversations/${FAKE_ID}/contacts`],
    ["PATCH", `/v1/clients/${FAKE_ID}`],
    ["GET", "/v1/nonexistent"],
  ];
  it.each(forbidden)("%s %s is not routed", (method, path) => {
    expect(matchRoute(method, path)).toBeUndefined();
  });
});

describe("handleRequest — dispatch", () => {
  it("an unrouted path is 404 not_found, as a proper C1.2 Error envelope", async () => {
    const response = await handleRequest(new Request("https://example.com/nope"), env);
    expect(response.status).toBe(404);
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: "not_found" } });
  });

  it("round-1 review regression: malformed percent-encoding in a path param is a clean 404, not an uncaught URIError", async () => {
    // `URL` does not reject a lone trailing `%` — it survives into
    // `.pathname` verbatim, and `decodeURIComponent` throws on it. Before
    // the fix this call threw all the way out of handleRequest instead of
    // producing any Response at all.
    const response = await handleRequest(new Request("https://example.com/v1/clients/%"), env);
    expect(response.status).toBe(404);
  });

  it("a matched operation with no registered handler is 501, naming the operation", async () => {
    const response = await handleRequest(new Request("https://example.com/v1/clients"), env);
    expect(response.status).toBe(501);
    expect(await response.text()).toContain("listClients");
  });

  it("a registered handler receives the matched params and parsed+validated body", async () => {
    let received: unknown;
    registerHandler("createClient", async (_req, _env, params, body) => {
      received = { params, body };
      return new Response(null, { status: 201 });
    });
    const response = await handleRequest(
      new Request("https://example.com/v1/clients", {
        method: "POST",
        body: JSON.stringify({ platform: "wechat" }),
      }),
      env,
    );
    expect(response.status).toBe(201);
    expect(received).toEqual({ params: {}, body: { platform: "wechat" } });
  });

  it("a schema-less operation's body is never parsed as JSON — even a genuinely non-JSON (multipart) body reaches the handler", async () => {
    // uploadMedia is multipart/form-data, deliberately absent from
    // REQUEST_SCHEMAS (request-validation.ts's file header). If the router
    // tried to JSON-parse this body it would 400 with "not valid JSON";
    // instead it must skip straight to dispatch.
    let received: unknown;
    registerHandler("uploadMedia", async (_req, _env, params, body) => {
      received = { params, body };
      return new Response(null, { status: 201 });
    });
    const response = await handleRequest(
      new Request("https://example.com/v1/media", {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x" },
        body: "--x\r\nnot json at all\r\n--x--",
      }),
      env,
    );
    expect(response.status).toBe(201);
    expect(received).toEqual({ params: {}, body: undefined });
  });

  it("registerHandler throws on a duplicate registration", () => {
    registerHandler("logout", async () => new Response(null, { status: 204 }));
    expect(() => registerHandler("logout", async () => new Response(null, { status: 204 }))).toThrow(/already registered/);
  });

  it("the real fetch() entry point reaches the router (index.ts wiring)", async () => {
    // listConversations is real as of T4.3 — this file's own afterEach
    // clears every registration (real or fake) after each test, so by the
    // time this assertion runs there is nothing registered regardless of
    // what apps/api's own handler modules wire in; the 501 here is proof
    // requests reach handleRequest() through the real fetch() entry point,
    // not a claim that this specific operation is unimplemented.
    const response = await SELF.fetch("https://example.com/v1/clients/does-not-matter/conversations", {
      headers: devAuthHeaders("router-test-user", ["does-not-matter"]),
    });
    expect(response.status).toBe(501);
  });
});

describe("T7.4 production scope boundary", () => {
  const scopedRoutes = ROUTE_SCOPE_TABLE.filter((entry) => entry.auth === "oauth2" || entry.auth === "oauth2-or-session");

  it.each(scopedRoutes)("$operationId rejects a bearer grant missing its declared scope", async (entry) => {
    const requiredScopes: readonly string[] = entry.scopes;
    const wrongScope = ALL_SCOPES.find((scope) => !requiredScopes.includes(scope));
    expect(wrongScope).toBeDefined();
    const response = await SELF.fetch(`https://example.com${concretePath(entry.path)}`, {
      method: entry.method,
      headers: devAuthHeaders("router-matrix-user", [FAKE_ID], [wrongScope!]),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "insufficient_scope", details: { missing_scopes: entry.scopes } } });
  });

  it("rejects a public API request with no bearer grant", async () => {
    const response = await SELF.fetch("https://example.com/v1/clients");
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: "unauthenticated" } });
  });

  it("does not let messages:read send a message", async () => {
    const response = await SELF.fetch(`https://example.com/v1/conversations/${FAKE_ID}/messages`, {
      method: "POST",
      headers: { ...devAuthHeaders("router-test-user", [FAKE_ID], ["messages:read"]), "content-type": "application/json" },
      body: JSON.stringify({ content: { type: "text", text: "must not send" } }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "insufficient_scope", details: { missing_scopes: ["messages:send"] } } });
  });

  it("does not let admin:metadata read message bodies", async () => {
    const response = await SELF.fetch(`https://example.com/v1/admin/users/${FAKE_ID}/clients/${FAKE_ID}/conversations/${FAKE_ID}/messages`, {
      headers: devAuthHeaders("router-test-admin", [], ["admin:metadata"]),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "insufficient_scope", details: { missing_scopes: ["admin:content"] } } });
  });

  it("accepts a valid UI session for the OAuth-or-session pairing stream", async () => {
    const session = await createSessionCookie();
    const clientId = await seedClientForUser(session.userId);
    const response = await SELF.fetch(`https://example.com/v1/clients/${clientId}/pairing/events`, {
      headers: { cookie: session.cookie },
    });
    // This file intentionally clears all handler registrations between its
    // router-unit cases, so the placeholder is proof auth/ownership reached
    // dispatch; T10.2's dedicated route test covers the registered stream.
    expect(response.status).toBe(501);
  });

  it("does not let a valid UI session stream another user's client", async () => {
    const owner = await createSessionCookie();
    const clientId = await seedClientForUser(owner.userId);
    const other = await createSessionCookie();
    const response = await SELF.fetch(`https://example.com/v1/clients/${clientId}/pairing/events`, {
      headers: { cookie: other.cookie },
    });
    expect(response.status).toBe(404);
  });

  it("does not let an OAuth grant stream a client added after consent", async () => {
    const response = await SELF.fetch(`https://example.com/v1/clients/${FAKE_ID}/pairing/events`, {
      headers: devAuthHeaders("router-test-user", ["client-present-at-consent"], ["clients:read"]),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "client_not_in_grant" } });
  });
});

describe("handleRequest — request-body validation (invalid_request, router layer per ERROR_CODE_OWNERSHIP)", () => {
  it("malformed JSON is 400 invalid_request", async () => {
    const response = await handleRequest(
      new Request("https://example.com/v1/clients", { method: "POST", body: "{not json" }),
      env,
    );
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: "invalid_request" } });
  });

  it("createClient missing required 'platform' is 400 with a field-level error", async () => {
    const response = await handleRequest(
      new Request("https://example.com/v1/clients", { method: "POST", body: JSON.stringify({}) }),
      env,
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { details: { errors: string[] } } };
    expect(body.error.details.errors).toContain("body.platform is required");
  });

  it("createClient with an out-of-enum platform is 400", async () => {
    const response = await handleRequest(
      new Request("https://example.com/v1/clients", { method: "POST", body: JSON.stringify({ platform: "myspace" }) }),
      env,
    );
    expect(response.status).toBe(400);
  });

  it("createClient with an unrecognized property is 400 (additionalProperties: false)", async () => {
    const response = await handleRequest(
      new Request("https://example.com/v1/clients", {
        method: "POST",
        body: JSON.stringify({ platform: "wechat", extra_field: true }),
      }),
      env,
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { details: { errors: string[] } } };
    expect(body.error.details.errors).toContain("body.extra_field is not a recognized property");
  });

  it("createClient with a valid body passes validation (reaches the 501 stub, not a 400)", async () => {
    const response = await handleRequest(
      new Request("https://example.com/v1/clients", {
        method: "POST",
        body: JSON.stringify({ platform: "wechat", label: "Alice's WeChat" }),
      }),
      env,
    );
    expect(response.status).toBe(501);
  });

  it("sendMessage accepts a valid text-content body (discriminated union, text branch)", async () => {
    const response = await handleRequest(
      new Request(`https://example.com/v1/conversations/${FAKE_ID}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: { type: "text", text: "hi" } }),
      }),
      env,
    );
    expect(response.status).toBe(501);
  });

  it("sendMessage accepts a valid attachment-content body (discriminated union, attachment branch)", async () => {
    const response = await handleRequest(
      new Request(`https://example.com/v1/conversations/${FAKE_ID}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: { type: "image", attachment_id: FAKE_ID, caption: "a photo" } }),
      }),
      env,
    );
    expect(response.status).toBe(501);
  });

  it("sendMessage rejects a content.type with no matching variant", async () => {
    const response = await handleRequest(
      new Request(`https://example.com/v1/conversations/${FAKE_ID}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: { type: "sticker", text: "hi" } }),
      }),
      env,
    );
    expect(response.status).toBe(400);
  });

  it("sendMessage rejects an attachment_id that is not a UUID", async () => {
    const response = await handleRequest(
      new Request(`https://example.com/v1/conversations/${FAKE_ID}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: { type: "file", attachment_id: "not-a-uuid" } }),
      }),
      env,
    );
    expect(response.status).toBe(400);
  });

  it("setTyping requires 'on' to be a boolean", async () => {
    const response = await handleRequest(
      new Request(`https://example.com/v1/conversations/${FAKE_ID}/typing`, {
        method: "POST",
        body: JSON.stringify({ on: "yes" }),
      }),
      env,
    );
    expect(response.status).toBe(400);
  });

  it("a GET route with query params but no REQUEST_SCHEMAS entry is never body-validated", async () => {
    // listConversations has query params (cursor/limit/refresh) but no JSON
    // body — GET requests never reach the body-parsing branch at all.
    const response = await handleRequest(
      new Request(`https://example.com/v1/clients/${FAKE_ID}/conversations?refresh=not-a-boolean`, { method: "GET" }),
      env,
    );
    expect(response.status).toBe(501); // reaches dispatch, not a 400 — query validation is route-handler layer, not T4.1's.
  });
});

describe("DO addressing (design-spec §4: the API Worker always routes through the owning client's DO by ID)", () => {
  it("the same clientId always resolves to the same Durable Object id", () => {
    const a = clientSessionId(env, "client-a");
    const b = clientSessionId(env, "client-a");
    expect(a.equals(b)).toBe(true);
  });

  it("different clientIds resolve to different Durable Object ids", () => {
    const a = clientSessionId(env, "client-a");
    const b = clientSessionId(env, "client-b");
    expect(a.equals(b)).toBe(false);
  });

  it("clientSessionStub() addresses a real, reachable Durable Object", async () => {
    const clientId = `router-test-${crypto.randomUUID()}`;
    const stub = clientSessionStub(env, clientId);
    const result = await stub.getHealth({ clientId });
    // A freshly-addressed DO has never had connectClient()/beginPairing()
    // establish an identity, so this correctly comes back `client_not_found`
    // (client-session-do.ts's clientIdMismatch guard) rather than throwing —
    // proof the stub is live and genuinely RPC-reachable, not merely a type
    // that compiles.
    expect(result).toMatchObject({ ok: false, error: { code: "client_not_found" } });
  });
});
