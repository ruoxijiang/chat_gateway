import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { insertClient, insertConversation, insertUser } from "@chat-gateway/core";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import { executeTool } from "../../mcp/src/index.js";
import { testOAuthHeaders } from "./helpers/test-oauth-headers.js";

type ToolName = "list_clients" | "list_conversations" | "list_messages" | "send_message" | "upload_media" | "list_contacts";
type ToolCase = {
  name: ToolName;
  args: Record<string, unknown>;
  restRequest: (authorization: string | null) => Request;
  needsConnectedClient?: boolean;
  normalize?: (body: unknown) => unknown;
};

let userId: string;
let clientId: string;
let conversationId: string;

beforeEach(async () => {
  userId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  conversationId = crypto.randomUUID();
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
  await insertClient(env.DB, {
    id: clientId, user_id: userId, platform: "wechat", status: "pairing", label: null,
    credential_blob: new TextEncoder().encode("fake-ciphertext").buffer as ArrayBuffer, key_id: "v1",
    ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]",
    last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null,
    created_at: now, updated_at: now,
  });
  await insertConversation(env.DB, {
    id: conversationId, client_id: clientId, type: "direct", external_id: `wechat-${conversationId}`,
    reply_to_user_id: `wechat-${conversationId}`, context_token: "context", display_name: null, participants: "[]",
    created_at: now, updated_at: now,
  });
});

async function connectClient(): Promise<void> {
  const stub = env.CLIENT_SESSION.getByName(clientId);
  await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
    instance.configureAdapterFactory(() => new MockAdapter());
  });
  const result = await stub.connectClient({ clientId, reason: "user_request" });
  if (!result.ok) throw new Error(`connectClient failed: ${result.error.code}`);
}

function withAuthorization(request: Request, authorization: string | null): Request {
  const headers = new Headers(request.headers);
  if (authorization !== null) headers.set("authorization", authorization);
  return new Request(request, { headers });
}

function toolAuthorization(): string {
  return new Headers(testOAuthHeaders(userId, [clientId])).get("authorization")!;
}

const toolCases = (): readonly ToolCase[] => [
  {
    name: "list_clients",
    // An empty grant keeps this real success independent of a DO health read.
    args: { limit: 2 },
    restRequest: (authorization) => withAuthorization(new Request("https://example.com/v1/clients?limit=2"), authorization),
  },
  {
    name: "list_conversations",
    args: { id: clientId, limit: 2, refresh: false },
    restRequest: (authorization) => withAuthorization(new Request(`https://example.com/v1/clients/${clientId}/conversations?limit=2&refresh=false`), authorization),
  },
  {
    name: "list_messages",
    args: { id: conversationId, limit: 2 },
    restRequest: (authorization) => withAuthorization(new Request(`https://example.com/v1/conversations/${conversationId}/messages?limit=2`), authorization),
  },
  {
    name: "send_message",
    args: { id: conversationId, idempotency_key: "mcp-parity-send", content: { type: "text", text: "MCP parity" } },
    restRequest: (authorization) => withAuthorization(new Request(`https://example.com/v1/conversations/${conversationId}/messages`, {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": "mcp-parity-send" },
      body: JSON.stringify({ content: { type: "text", text: "MCP parity" } }),
    }), authorization),
    needsConnectedClient: true,
  },
  {
    name: "upload_media",
    args: { client_id: clientId, file: "bWNwIHBhcml0eQ==", content_type: "text/plain" },
    restRequest: (authorization) => {
      const form = new FormData();
      form.set("client_id", clientId);
      form.set("file", new File(["mcp parity"], "parity.txt", { type: "text/plain" }));
      return withAuthorization(new Request("https://example.com/v1/media", { method: "POST", body: form }), authorization);
    },
    needsConnectedClient: true,
    // Upload ids are allocated by the API, so compare all deterministic wire
    // fields while still driving both sides through the real endpoint.
    normalize: (body) => {
      const attachment = body as Record<string, unknown>;
      return { client_id: attachment.client_id, content_type: attachment.content_type, size_bytes: attachment.size_bytes };
    },
  },
  {
    name: "list_contacts",
    args: { id: conversationId, limit: 2 },
    restRequest: (authorization) => withAuthorization(new Request(`https://example.com/v1/conversations/${conversationId}/contacts?limit=2`), authorization),
  },
];

const apiService = { fetch: (request: Request) => SELF.fetch(request) } as Fetcher;

async function jsonBody(response: Response): Promise<unknown> {
  return JSON.parse(await response.text());
}

describe("MCP to real REST parity (T9.2)", () => {
  it.each(["list_clients", "list_conversations", "list_messages", "send_message", "upload_media", "list_contacts"] as const)("preserves the real %s unauthenticated error body", async (name) => {
    const testCase = toolCases().find((entry) => entry.name === name)!;
    const rest = await SELF.fetch(testCase.restRequest(null));
    const mcp = await executeTool({ API: apiService }, testCase.name, testCase.args, null);

    expect(rest.status).toBe(401);
    expect(mcp).toEqual({
      isError: true,
      content: [{ type: "text", text: JSON.stringify(await jsonBody(rest)) }],
    });
  });

  it.each(["list_clients", "list_conversations", "list_messages", "send_message", "upload_media", "list_contacts"] as const)("matches the real %s success body", async (name) => {
    const testCase = toolCases().find((entry) => entry.name === name)!;
    if (testCase.needsConnectedClient) await connectClient();
    const authorization = testCase.name === "list_clients"
      ? new Headers(testOAuthHeaders(userId, [])).get("authorization")!
      : toolAuthorization();
    const rest = await SELF.fetch(testCase.restRequest(authorization));
    const mcp = await executeTool({ API: apiService }, testCase.name, testCase.args, authorization);

    expect(rest.ok).toBe(true);
    expect(mcp).not.toHaveProperty("isError");
    const restBody = await jsonBody(rest);
    const mcpBody = JSON.parse((mcp.content[0] as { text: string }).text);
    const normalize = testCase.normalize ?? ((body: unknown) => body);
    expect(normalize(mcpBody)).toEqual(normalize(restBody));
    expect(normalize(mcp.structuredContent)).toEqual(normalize(restBody));
  });
});
