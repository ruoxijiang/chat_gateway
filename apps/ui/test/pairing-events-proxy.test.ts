import { describe, expect, it } from "vitest";
import { proxyPairingEvents } from "../src/index.js";

describe("UI pairing-events session bridge", () => {
  it("forwards the UI session and resume cursor only through the API service binding", async () => {
    let forwarded: Request | undefined;
    const response = await proxyPairingEvents(
      new Request("https://chat-gateway-ui.example.test/api/pairing-events?client_id=client/a", {
        headers: { cookie: "cg_session=opaque; other=not-forwarded", "last-event-id": "resume-42", authorization: "do-not-forward" },
      }),
      { API: { fetch: async (request: Request) => { forwarded = request; return new Response("stream", { status: 200 }); } } } as unknown as Pick<Env, "API">,
    );
    expect(response.status).toBe(200);
    expect(forwarded?.url).toBe("https://chat-gateway-api.internal/v1/clients/client%2Fa/pairing/events");
    expect(forwarded?.headers.get("cookie")).toBe("cg_session=opaque; other=not-forwarded");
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
});
