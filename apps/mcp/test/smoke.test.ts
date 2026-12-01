import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TOOLS } from "@chat-gateway/contracts/mcp-tools";

function mcpRequest(
  method: string,
  params: Record<string, unknown> = {},
  options: { url?: string; headers?: HeadersInit } = {},
): Request {
  return new Request(options.url ?? "https://example.com/", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      Host: "example.com",
      ...options.headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function readMcpResponse(response: Response): Promise<unknown> {
  const body = await response.text();
  if (response.headers.get("content-type")?.startsWith("application/json")) {
    return JSON.parse(body);
  }

  const data = body
    .split("\n\n")
    .flatMap((event) => event.split("\n"))
    .find((line) => line.startsWith("data: "));
  if (!data) throw new Error(`MCP SSE response did not contain data: ${body}`);
  return JSON.parse(data.slice("data: ".length));
}

describe("chat-gateway MCP server (T9.1)", () => {
  it.each(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"])("validates real MCP inline/capability results for %s", async id => {
    const response = await SELF.fetch(mcpRequest("tools/call", { name: "download_attachment", arguments: { id } }, { headers: { Authorization: "Bearer opaque-token" } }));
    const body = await readMcpResponse(response) as { result: { isError?: boolean; structuredContent: Record<string, unknown> } };
    expect(response.status).toBe(200); expect(body.result.isError).not.toBe(true);
    expect(body.result.structuredContent).toMatchObject({ id, content_type: "application/pdf" });
    if (id.endsWith("1")) expect(body.result.structuredContent.content_base64).toBe("AQID");
    else expect(body.result.structuredContent.download_capability).toBe("Bearer capability");
  });
  it("advertises the MCP hostname as the OAuth protected resource", async () => {
    const response = await SELF.fetch(new Request(
      "https://example.com/.well-known/oauth-protected-resource",
      { headers: { Host: "example.com" } },
    ));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      resource: "https://example.com",
      authorization_servers: ["https://api.example.com"],
      bearer_methods_supported: ["header"],
      scopes_supported: ["clients:read", "messages:read", "messages:send", "media:write"],
    });
  });

  it("challenges anonymous MCP protocol requests with its OAuth metadata URL and tool scopes", async () => {
    const response = await SELF.fetch(mcpRequest("tools/list"));

    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe(
      'Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource", scope="clients:read messages:read messages:send media:write"',
    );
    expect(await response.json()).toEqual({ error: "unauthenticated" });
  });

  it("rejects an unconfigured Host or browser Origin before MCP dispatch", async () => {
    const wrongHost = await SELF.fetch(
      mcpRequest("tools/list", {}, { headers: { Host: "untrusted.example" } }),
    );
    expect(wrongHost.status).toBe(403);

    const wrongOrigin = await SELF.fetch(
      mcpRequest("tools/list", {}, { headers: { Origin: "https://untrusted.example" } }),
    );
    expect(wrongOrigin.status).toBe(403);

    const allowedOrigin = await SELF.fetch(
      mcpRequest("tools/list", {}, {
        headers: { Origin: "https://console.example.test", Authorization: "Bearer opaque-token" },
      }),
    );
    expect(allowedOrigin.status, await allowedOrigin.text()).toBe(200);
  });

  it("serves the MCP initialize handshake with tools capability", async () => {
    const response = await SELF.fetch(
      mcpRequest("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t9.1-test", version: "1.0.0" },
      }, { headers: { Authorization: "Bearer opaque-token" } }),
    );

    expect(response.status).toBe(200);
    expect(await readMcpResponse(response)).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        serverInfo: { name: "chat-gateway-mcp", version: "0.0.0" },
        capabilities: { tools: {} },
      },
    });
  });

  it("serves every C1.6 tool schema verbatim without leaking proxy metadata", async () => {
    const response = await SELF.fetch(mcpRequest("tools/list", {}, { headers: { Authorization: "Bearer opaque-token" } }));

    expect(response.status).toBe(200);
    const body = (await readMcpResponse(response)) as {
      result: { tools: Array<Record<string, unknown>> };
    };
    const expectedTools = TOOLS.map(({ endpoint: _endpoint, scope: _scope, ...tool }) => tool);

    expect(body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: expectedTools },
    });
    for (const tool of body.result.tools) {
      expect(tool).not.toHaveProperty("endpoint");
      expect(tool).not.toHaveProperty("scope");
    }
  });

  it("dispatches a tool through the API service binding with the caller's bearer token", async () => {
    const response = await SELF.fetch(
      mcpRequest("tools/call", {
        name: "list_clients",
        arguments: { limit: 2 },
      }, { headers: { Authorization: "Bearer opaque-token" } }),
    );

    expect(response.status).toBe(200);
    expect(await readMcpResponse(response)).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify({ data: [], next_cursor: null, has_more: false }) }],
        structuredContent: { data: [], next_cursor: null, has_more: false },
      },
    });

    // The test service only returns this success body when the exact bearer
    // value reaches it; a dropped or replaced header returns an API 401 that
    // the tool projects as isError instead.
  });
});
