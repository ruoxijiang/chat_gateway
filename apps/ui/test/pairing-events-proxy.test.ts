import { describe, expect, it } from "vitest";
import { proxyConsent, proxyPairingEvents, proxyUiMutation, proxyUiRead, proxyVerifyCode } from "../src/index.js";

describe("UI pairing-events session bridge", () => {
  it("forwards the UI session, pairing session ID, and resume cursor only through the API service binding", async () => {
    let forwarded: Request | undefined;
    const response = await proxyPairingEvents(
      new Request("https://chat-gateway-ui.example.test/api/pairing-events?client_id=client/a&pairing_session_id=pairing%2Fa", {
        headers: { cookie: "cg_session=opaque; other=not-forwarded", "last-event-id": "resume-42", authorization: "do-not-forward" },
      }),
      { API: { fetch: async (request: Request) => { forwarded = request; return new Response("stream", { status: 200 }); } } } as unknown as Pick<Env, "API">,
    );
    expect(response.status).toBe(200);
    expect(forwarded?.url).toBe("https://chat-gateway-api.internal/v1/clients/client%2Fa/pairing/events?pairing_session_id=pairing%2Fa");
    expect(forwarded?.headers.get("cookie")).toBe("cg_session=opaque");
    expect(forwarded?.headers.get("last-event-id")).toBe("resume-42");
    expect(forwarded?.headers.get("authorization")).toBeNull();
  });

  it("rejects a UI stream request with no client id before forwarding", async () => {
    let called = false;
    const response = await proxyPairingEvents(
      new Request("https://chat-gateway-ui.example.test/api/pairing-events"),
      { API: { fetch: async () => { called = true; return new Response(); } } } as unknown as Pick<Env, "API">,
    );
    expect(response.status).toBe(400);
    expect(called).toBe(false);
  });

  it("forwards only the UI session and CSRF proof when bridging consent", async () => {
    let forwarded: Request | undefined;
    const response = await proxyConsent(
      new Request("https://chat-gateway-ui.example.test/consent?consent_id=opaque-id", {
        method: "POST",
        headers: {
          cookie: "cg_session=opaque; cg_csrf=browser-readable; other=not-forwarded",
          "x-csrf-token": "browser-readable",
          "content-type": "application/json; charset=utf-8",
          authorization: "do-not-forward",
        },
        body: JSON.stringify({ consent_id: "opaque-id", approved: true, client_ids: ["client-a"] }),
      }),
      { API: { fetch: async (request: Request) => { forwarded = request; return Response.json({ redirect_to: "https://consumer.example/callback" }); } } } as unknown as Pick<Env, "API">,
    );
    expect(response.status).toBe(200);
    expect(forwarded?.url).toBe("https://chat-gateway-api.internal/_internal/consent?consent_id=opaque-id");
    expect(forwarded?.headers.get("cookie")).toBe("cg_session=opaque");
    expect(forwarded?.headers.get("x-csrf-token")).toBe("browser-readable");
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect(await forwarded?.json()).toEqual({ consent_id: "opaque-id", approved: true, client_ids: ["client-a"] });
  });

  it("requires CSRF and forwards only the session/verification payload to the private pairing endpoint", async () => {
    let forwarded: Request | undefined;
    const response = await proxyVerifyCode(
      new Request("https://chat-gateway-ui.example.test/api/clients/client/a/verify-code", {
        method: "POST", headers: { cookie: "cg_session=opaque; cg_csrf=proof; other=no", "x-csrf-token": "proof" },
        body: JSON.stringify({ code: "123456", pairing_session_id: "pairing-id" }),
      }),
      { API: { fetch: async (request: Request) => { forwarded = request; return new Response(null, { status: 202 }); } } } as unknown as Pick<Env, "API">,
      "client/a",
    );
    expect(response.status).toBe(202);
    expect(forwarded?.url).toBe("https://chat-gateway-api.internal/_internal/ui/clients/client%2Fa/verify-code");
    expect(forwarded?.headers.get("cookie")).toBe("cg_session=opaque; cg_csrf=proof");
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect(await forwarded?.json()).toEqual({ code: "123456", pairing_session_id: "pairing-id" });
  });

  it("rejects a verify-code bridge request with a session but no CSRF proof before forwarding", async () => {
    let called = false;
    const response = await proxyVerifyCode(new Request("https://ui.test/api/clients/a/verify-code", { method: "POST", headers: { cookie: "cg_session=opaque; cg_csrf=proof" } }), { API: { fetch: async () => { called = true; return new Response(); } } } as unknown as Pick<Env, "API">, "a");
    expect(response.status).toBe(400);
    expect(called).toBe(false);
  });

  it("requires CSRF and forwards only the session, CSRF proof, and JSON body for client mutations", async () => {
    let forwarded: Request | undefined;
    const response = await proxyUiMutation(
      new Request("https://ui.test/api/clients/client/a/re-pair", {
        method: "POST",
        headers: { cookie: "cg_session=opaque; cg_csrf=proof; other=no", "x-csrf-token": "proof", authorization: "do-not-forward" },
        body: JSON.stringify({}),
      }),
      { API: { fetch: async (request: Request) => { forwarded = request; return new Response(null, { status: 201 }); } } } as unknown as Pick<Env, "API">,
      "/_internal/ui/clients/client%2Fa/re-pair",
    );
    expect(response.status).toBe(201);
    expect(forwarded?.url).toBe("https://chat-gateway-api.internal/_internal/ui/clients/client%2Fa/re-pair");
    expect(forwarded?.headers.get("cookie")).toBe("cg_session=opaque; cg_csrf=proof");
    expect(forwarded?.headers.get("x-csrf-token")).toBe("proof");
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect(await forwarded?.json()).toEqual({});
  });

  it("forwards an MCP display-name update only through the private session bridge", async () => {
    let forwarded: Request | undefined;
    const response = await proxyUiMutation(
      new Request("https://ui.test/api/mcp-grants/grant%2Fa/display-name", {
        method: "PATCH",
        headers: { cookie: "cg_session=opaque; cg_csrf=proof; other=no", "x-csrf-token": "proof", authorization: "do-not-forward" },
        body: JSON.stringify({ displayName: "My MCP" }),
      }),
      { API: { fetch: async (request: Request) => { forwarded = request; return Response.json({ displayName: "My MCP" }); } } } as unknown as Pick<Env, "API">,
      "/_internal/ui/mcp-grants/grant%2Fa/display-name",
    );
    expect(response.status).toBe(200);
    expect(forwarded?.url).toBe("https://chat-gateway-api.internal/_internal/ui/mcp-grants/grant%2Fa/display-name");
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect(await forwarded?.json()).toEqual({ displayName: "My MCP" });
  });

  it("forwards only the session cookie for owner-only inbox reads", async () => {
    let forwarded: Request | undefined;
    const response = await proxyUiRead(
      new Request("https://ui.test/api/clients/client-a/conversations?cursor=opaque-cursor", { headers: { cookie: "cg_session=opaque; other=no", authorization: "do-not-forward" } }),
      { API: { fetch: async (request: Request) => { forwarded = request; return Response.json({ data: [] }); } } } as unknown as Pick<Env, "API">,
      "/_internal/ui/clients/client-a/conversations",
    );
    expect(response.status).toBe(200);
    expect(forwarded?.url).toBe("https://chat-gateway-api.internal/_internal/ui/clients/client-a/conversations?cursor=opaque-cursor");
    expect(forwarded?.headers.get("cookie")).toBe("cg_session=opaque");
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect(forwarded?.headers.get("x-csrf-token")).toBeNull();
  });
});
