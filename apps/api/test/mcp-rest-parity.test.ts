import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { insertAttachment, insertClient, insertConversation, insertUser } from "@chat-gateway/core";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { pollInboundOnce } from "@chat-gateway/adapter-wechat";
import { MCP_DISCOVERABLE_SCOPES } from "@chat-gateway/contracts/mcp-tools";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import type { InboundEventEnvelope } from "@chat-gateway/contracts/wire";
import mcpWorker from "../../mcp/src/index.js";
import { handleInboundQueueBatch } from "../src/inbound-queue-consumer.js";
import { testOAuthHeaders } from "./helpers/test-oauth-headers.js";

type ToolName = "list_clients" | "list_conversations" | "list_messages" | "download_attachment" | "send_message" | "upload_media" | "list_contacts";
type ToolCase = {
  name: ToolName;
  args: Record<string, unknown>;
  restRequest: (authorization: string | null) => Request;
  needsConnectedClient?: boolean;
  normalize?: (body: unknown) => unknown;
  binary?: true;
};

let userId: string;
let clientId: string;
let conversationId: string;
let attachmentId: string;
const attachmentBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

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
  attachmentId = crypto.randomUUID();
  const r2Key = `${clientId}/${attachmentId}`;
  await env.MEDIA.put(r2Key, attachmentBytes, { httpMetadata: { contentType: "image/png" } });
  await insertAttachment(env.DB, {
    id: attachmentId, client_id: clientId, r2_key: r2Key, content_type: "image/png", size_bytes: attachmentBytes.byteLength,
    platform_ref_blob: null, key_id: null, created_at: now,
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
    name: "download_attachment",
    args: { id: attachmentId },
    restRequest: (authorization) => withAuthorization(new Request(`https://example.com/v1/attachments/${attachmentId}`), authorization),
    binary: true,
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

// The API test pool owns the real C1.2 Worker and its D1/R2/DO fixtures. The
// MCP handler receives that pool's fetcher in the same API binding shape that
// Cloudflare supplies in deployment; the MCP pool separately exercises the
// configured Miniflare service binding itself (smoke.test.ts).
const mcpEnv = {
  API: { fetch: (request: Request) => SELF.fetch(request) } as Fetcher,
  MCP_ALLOWED_HOSTNAMES: "example.com",
  MCP_RESOURCE_URI: "https://example.com",
};

async function readMcpResponse(response: Response): Promise<{ result: { content: Array<{ text: string }>; structuredContent?: unknown; isError?: boolean } }> {
  const text = await response.text();
  if (response.headers.get("content-type")?.startsWith("application/json")) return JSON.parse(text);
  const data = text.split("\n\n").flatMap((event) => event.split("\n")).find((line) => line.startsWith("data: "));
  if (!data) throw new Error(`MCP response did not contain data: ${text}`);
  return JSON.parse(data.slice("data: ".length));
}

async function requestMcpTool(name: ToolName, args: Record<string, unknown>, authorization: string | null): Promise<Response> {
  const headers = new Headers({ Accept: "application/json, text/event-stream", "content-type": "application/json", Host: "example.com" });
  if (authorization !== null) headers.set("authorization", authorization);
  return mcpWorker.fetch(new Request("https://example.com/", {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }), mcpEnv);
}

async function callMcpTool(name: ToolName, args: Record<string, unknown>, authorization: string) {
  const response = await requestMcpTool(name, args, authorization);
  expect(response.status).toBe(200);
  return readMcpResponse(response);
}

describe("MCP to real REST parity (T9.2)", () => {
  it("challenges an anonymous tool call before it can proxy a REST request", async () => {
    const testCase = toolCases()[0]!;
    const rest = await SELF.fetch(testCase.restRequest(null));
    const mcp = await requestMcpTool(testCase.name, testCase.args, null);

    expect(rest.status).toBe(401);
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource", scope="${MCP_DISCOVERABLE_SCOPES.join(" ")}"`,
    );
    expect(await mcp.json()).toEqual({ error: "unauthenticated" });
  });

  it.each(["list_clients", "list_conversations", "list_messages", "download_attachment", "send_message", "upload_media", "list_contacts"] as const)("matches the real %s success body", async (name) => {
    const testCase = toolCases().find((entry) => entry.name === name)!;
    if (testCase.needsConnectedClient) await connectClient();
    const authorization = testCase.name === "list_clients"
      ? new Headers(testOAuthHeaders(userId, [])).get("authorization")!
      : toolAuthorization();
    const rest = await SELF.fetch(testCase.restRequest(authorization));
    const mcp = await callMcpTool(testCase.name, testCase.args, authorization);

    expect(rest.ok).toBe(true);
    expect(mcp.result).not.toHaveProperty("isError");
    if (testCase.binary) {
      const restBytes = new Uint8Array(await rest.arrayBuffer());
      const expected = {
        id: attachmentId,
        content_type: "image/png",
        size_bytes: attachmentBytes.byteLength,
        content_base64: btoa(String.fromCharCode(...restBytes)),
      };
      expect(JSON.parse(mcp.result.content[0]!.text)).toEqual(expected);
      expect(mcp.result.structuredContent).toEqual(expected);
      return;
    }
    const restText = await rest.text();
    const restBody = JSON.parse(restText);
    const mcpBody = JSON.parse(mcp.result.content[0]!.text);
    const normalize = testCase.normalize ?? ((body: unknown) => body);
    expect(normalize(mcpBody)).toEqual(normalize(restBody));
    expect(normalize(mcp.result.structuredContent)).toEqual(normalize(restBody));
    // Upload identifiers are generated independently by the real API on the
    // two requests, so only the deterministic routes can compare their raw
    // response bytes across the two executions.
    if (!testCase.normalize) expect(mcp.result.content[0]!.text).toBe(restText);
  });

  it("persists a recovered WeChat Chinese body and returns it unchanged through REST and MCP", async () => {
    const source = "中";
    const now = Date.now();
    const received = [] as import("@chat-gateway/contracts/adapter").InboundMessage[];
    await pollInboundOnce(null, {
      transport: { getUpdates: async () => ({ ret: 0, get_updates_buf: "next", msgs: [{
        message_id: 77, from_user_id: "wechat-owner", to_user_id: "bot", message_type: 1, message_state: 2,
        context_token: "unicode-context", item_list: [{ type: 1, text_item: { text: String.fromCharCode(...new TextEncoder().encode(source)) } }],
      }] }) } as unknown as IlinkTransport,
      allowFrom: new Set(["wechat-owner"]), onInboundMessage: (message) => { received.push(message); }, onUnauthorizedDrop: () => undefined, now: () => now,
    });
    const message = received[0]!;
    if (message.content.type !== "text") throw new Error("expected a text message");
    const envelope: InboundEventEnvelope = {
      v: 1, kind: "inbound_message", envelopeId: crypto.randomUUID(), clientId, userId, platform: "wechat",
      conversation: { externalId: message.conversationExternalId, type: message.conversationType, replyToUserExternalId: message.replyToUserExternalId, participantExternalIds: [message.fromContactExternalId] },
      fromContactExternalId: message.fromContactExternalId,
      message: { externalId: message.externalId, contentType: "text", body: message.content.text, sentAt: message.receivedAt },
      contextToken: message.contextToken, receivedAt: message.receivedAt, producer: { incarnation: 1, cycle: 0, producedAt: now },
    };
    const batch = createMessageBatch<string>("chat-gateway-inbound-dev", [{ id: "unicode", timestamp: new Date(now), attempts: 1, body: JSON.stringify(envelope) }]);
    const context = createExecutionContext();
    const deadLetters: string[] = [];
    const inboundDlq = { send: async (body: string) => {
      deadLetters.push(body);
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    } };
    await handleInboundQueueBatch(batch, { DB: env.DB, CLIENT_SESSION: env.CLIENT_SESSION, INBOUND_DLQ: inboundDlq });
    await waitOnExecutionContext(context);
    expect((await getQueueResult(batch, context)).explicitAcks).toHaveLength(1);
    expect(deadLetters).toHaveLength(0);
    const authorization = toolAuthorization();
    const persistedConversation = await env.DB.prepare("SELECT id FROM conversations WHERE client_id = ? AND external_id = ?").bind(clientId, message.conversationExternalId).first<{ id: string }>();
    const rest = await SELF.fetch(new Request(`https://example.com/v1/conversations/${persistedConversation!.id}/messages?limit=2`, { headers: { authorization } }));
    const mcp = await callMcpTool("list_messages", { id: persistedConversation!.id, limit: 2 }, authorization);
    const restBody = await rest.json() as { data: { body: string | null }[] };
    const mcpBody = JSON.parse(mcp.result.content[0]!.text) as { data: { body: string | null }[] };
    expect(restBody.data[0]!.body).toBe(source);
    expect(mcpBody.data[0]!.body).toBe(source);
  });
});
