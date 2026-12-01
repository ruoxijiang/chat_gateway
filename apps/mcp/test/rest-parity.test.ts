import { describe, expect, it } from "vitest";
import { restRequestForTool } from "../src/index.js";

type ToolCase = {
  name: "list_clients" | "list_conversations" | "list_messages" | "download_attachment" | "send_message" | "begin_media_upload" | "list_contacts";
  args: Record<string, unknown>;
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
};

const CASES: readonly ToolCase[] = [
  { name: "list_clients", args: { cursor: "client-cursor", limit: 7 }, method: "GET", path: "/v1/clients", query: { cursor: "client-cursor", limit: "7" } },
  { name: "list_conversations", args: { id: "client/a", cursor: "conversation-cursor", limit: 8, refresh: true }, method: "GET", path: "/v1/clients/client%2Fa/conversations", query: { cursor: "conversation-cursor", limit: "8", refresh: "true" } },
  { name: "list_messages", args: { id: "conversation/a", cursor: "message-cursor", limit: 9 }, method: "GET", path: "/v1/conversations/conversation%2Fa/messages", query: { cursor: "message-cursor", limit: "9" } },
  { name: "download_attachment", args: { id: "attachment/a" }, method: "GET", path: "/v1/attachments/attachment%2Fa", query: { delivery: "auto" } },
  { name: "send_message", args: { id: "conversation/a", idempotency_key: "send-1", content: { type: "text", text: "hello" } }, method: "POST", path: "/v1/conversations/conversation%2Fa/messages", body: { content: { type: "text", text: "hello" } } },
  { name: "begin_media_upload", args: { client_id: "client/a", file_name: "photo.png", content_type: "image/png", size_bytes: 3 }, method: "POST", path: "/v1/media/uploads", body: { client_id: "client/a", file_name: "photo.png", content_type: "image/png", size_bytes: 3 } },
  { name: "list_contacts", args: { id: "conversation/a", cursor: "contact-cursor", limit: 10 }, method: "GET", path: "/v1/conversations/conversation%2Fa/contacts", query: { cursor: "contact-cursor", limit: "10" } },
];

async function requestShape(request: Request) {
  const url = new URL(request.url);
  const form = request.headers.get("content-type")?.startsWith("multipart/form-data") ? await request.formData() : undefined;
  return {
    method: request.method,
    origin: url.origin,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    authorization: request.headers.get("authorization"),
    idempotencyKey: request.headers.get("idempotency-key"),
    contentType: request.headers.get("content-type"),
    body: form ? undefined : request.method === "POST" ? await request.json() : undefined,
    form: form ? {
      client_id: form.get("client_id"),
      file: form.get("file") instanceof File
        ? { bytes: Array.from(new Uint8Array(await (form.get("file") as File).arrayBuffer())), type: (form.get("file") as File).type }
        : form.get("file"),
    } : undefined,
  };
}

describe("MCP REST parity (T9.2)", () => {
  it.each(CASES)("translates $name to its C1.2 REST request without inspecting its bearer token", async (testCase) => {
    const request = restRequestForTool(
      testCase.name,
      testCase.args,
      "Bearer opaque-token",
      "https://mcp.example.test",
    );
    const actual = await requestShape(request);
    expect(actual).toMatchObject({
      method: testCase.method,
      origin: "https://mcp.example.test",
      path: testCase.path,
      query: testCase.query ?? {},
      authorization: "Bearer opaque-token",
      body: testCase.body,
    });
    if (testCase.name === "send_message") expect(actual.idempotencyKey).toBe("send-1");
  });
});
