import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { insertAttachment, insertClient, insertUser } from "@chat-gateway/core";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import { testOAuthHeaders as devAuthHeaders } from "../helpers/test-oauth-headers.js";
import { iterableBody } from "@chat-gateway/core/media";

async function* generatedBytes(size: number) {
  for (let left = size; left > 0; left -= 65536) yield new Uint8Array(Math.min(left, 65536));
}

// T4.3's uploadMedia (design-spec §8, §10, §14): multipart, persisted to R2
// under `{client_id}/{id}`, routed through the owning client's DO/adapter
// (wire.ts's UploadMediaArgs doc comment).

let userId: string;
let clientId: string;

beforeEach(async () => {
  userId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.com`, is_admin: 0, created_at: now, updated_at: now });
  await insertClient(env.DB, {
    id: clientId,
    user_id: userId,
    platform: "wechat",
    status: "pairing",
    label: null,
    credential_blob: new TextEncoder().encode("fake-ciphertext").buffer as ArrayBuffer,
    key_id: "v1",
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
});

/** uploadMedia's DO RPC requires `this.clientId` established (like every
 * other RPC beyond connectClient()/beginPairing() — clientIdMismatch()'s own
 * doc comment) even though it needs no *connected* status. connectClient()
 * is the lightest way to establish it given a client row with credentials
 * already seeded. */
async function connectClient() {
  const stub = env.CLIENT_SESSION.getByName(clientId);
  await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
    instance.configureAdapterFactory(() => new MockAdapter());
  });
  const result = await stub.connectClient({ clientId, reason: "user_request" });
  if (!result.ok) throw new Error(`connectClient failed in test setup: ${result.error.code}`);
}

function multipartBody(clientIdValue: string, file: File | null): FormData {
  const form = new FormData();
  form.set("client_id", clientIdValue);
  if (file) form.set("file", file);
  return form;
}

describe("uploadMedia (POST /v1/media)", () => {
  it("persists a file-first multipart upload and removes its temporary staging object", async () => {
    await connectClient();
    const form = new FormData(); form.set("file", new File(["report"], "original.pdf", { type: "application/pdf" }));
    form.set("file_name", "renamed.pdf"); form.set("client_id", clientId);
    const before = (await env.MEDIA.list({ prefix: ".tmp/media/" })).objects.map(o => o.key);
    const result = await SELF.fetch("https://example.com/v1/media", { method: "POST", headers: devAuthHeaders(userId, [clientId]), body: form });
    expect(result.status).toBe(201); expect(await result.json()).toMatchObject({ file_name: "renamed.pdf", size_bytes: 6 });
    expect((await env.MEDIA.list({ prefix: ".tmp/media/" })).objects.map(o => o.key)).toEqual(before);
  });
  it("401 unauthenticated with no credential", async () => {
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      body: multipartBody(clientId, new File(["hi"], "a.txt", { type: "text/plain" })),
    });
    expect(response.status).toBe(401);
  });

  it("400 when client_id is missing", async () => {
    const form = new FormData();
    form.set("file", new File(["hi"], "a.txt", { type: "text/plain" }));
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      headers: devAuthHeaders(userId, [clientId]),
      body: form,
    });
    expect(response.status).toBe(400);
  });

  it("400 when file is missing", async () => {
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      headers: devAuthHeaders(userId, [clientId]),
      body: multipartBody(clientId, null),
    });
    expect(response.status).toBe(400);
  });

  it("404 for a client belonging to a different user", async () => {
    const otherUserId = crypto.randomUUID();
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      headers: devAuthHeaders(otherUserId, [clientId]),
      body: multipartBody(clientId, new File(["hi"], "a.txt", { type: "text/plain" })),
    });
    expect(response.status).toBe(404);
  });

  it("403 for a real client of this user's not covered by the grant", async () => {
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      headers: devAuthHeaders(userId, []),
      body: multipartBody(clientId, new File(["hi"], "a.txt", { type: "text/plain" })),
    });
    expect(response.status).toBe(403);
  });

  it("201s, persists to private R2 and returns filename metadata without storage or platform references", async () => {
    await connectClient();
    const bytes = "hello attachment bytes";
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      headers: devAuthHeaders(userId, [clientId]),
      body: multipartBody(clientId, new File([bytes], "a.txt", { type: "text/plain" })),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      id: string;
      client_id: string;
      content_type: string;
      file_name: string | null;
      size_bytes: number;
      [key: string]: unknown;
    };
    expect(body.client_id).toBe(clientId);
    expect(body.content_type).toBe("text/plain");
    expect(body.file_name).toBe("a.txt");
    expect(body.size_bytes).toBe(bytes.length);
    expect(body.platform_ref_blob).toBeUndefined();
    expect(body.key_id).toBeUndefined();
    expect(body.r2_key).toBeUndefined();

    const stored = await env.MEDIA.get(`${clientId}/${body.id}`);
    expect(stored).not.toBeNull();
    expect(await stored!.text()).toBe(bytes);

    const row = await env.DB.prepare("SELECT * FROM attachments WHERE id = ?").bind(body.id).first<{ size_bytes: number }>();
    expect(row?.size_bytes).toBe(bytes.length);
  });

  it("defaults content_type to application/octet-stream when the file part carries none", async () => {
    await connectClient();
    const file = new File(["x"], "a.bin");
    expect(file.type).toBe("");
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      headers: devAuthHeaders(userId, [clientId]),
      body: multipartBody(clientId, file),
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { content_type: string };
    expect(body.content_type).toBe("application/octet-stream");
  });

  it("413 payload_too_large over the 50 MiB hard maximum", async () => {
    async function* oversizedForm() {
      yield new TextEncoder().encode(`--test\r\nContent-Disposition: form-data; name="client_id"\r\n\r\n${clientId}\r\n--test\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`);
      yield* generatedBytes(50 * 1024 * 1024 + 1);
      yield new TextEncoder().encode("\r\n--test--\r\n");
    }
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "multipart/form-data; boundary=test" },
      body: iterableBody(oversizedForm()),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("payload_too_large");
  });
});

describe("two-step media upload (T15.11)", () => {
  it("keeps bytes out of the creator call, then accepts one exact raw PUT with the requested filename", async () => {
    await connectClient();
    const created = await SELF.fetch("https://chat-gateway-mcp.example/v1/media/uploads", {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, file_name: "报告.pdf", content_type: "application/pdf", size_bytes: 3 }),
    });
    expect(created.status).toBe(201);
    const capability = await created.json() as { attachment_id: string; upload_url: string; upload_capability: string };
    expect(capability.upload_url).toBe(`https://chat-gateway-api-dev.gtkrab.workers.dev/v1/media/uploads/${capability.attachment_id}`);
    expect(capability.upload_capability).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);

    const uploaded = await SELF.fetch(capability.upload_url, {
      method: "PUT",
      headers: { "upload-capability": capability.upload_capability, "content-type": "application/pdf", "content-length": "3" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(uploaded.status).toBe(201);
    expect(await uploaded.json()).toMatchObject({ id: capability.attachment_id, file_name: "报告.pdf", content_type: "application/pdf", size_bytes: 3 });
    expect(await env.MEDIA.get(`${clientId}/${capability.attachment_id}`)).not.toBeNull();

    const replay = await SELF.fetch(capability.upload_url, {
      method: "PUT",
      headers: { "upload-capability": capability.upload_capability, "content-type": "application/pdf" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(replay.status).toBe(404);
  });

  it("consumes the returned bearer capability from Authorization without invoking OAuth", async () => {
    await connectClient();
    const created = await SELF.fetch("https://chat-gateway-mcp.example/v1/media/uploads", {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, file_name: "claude.txt", content_type: "text/plain", size_bytes: 3 }),
    });
    expect(created.status).toBe(201);
    const capability = await created.json() as { attachment_id: string; upload_url: string; upload_capability: string };

    const uploaded = await SELF.fetch(capability.upload_url, {
      method: "PUT",
      headers: { authorization: capability.upload_capability, "content-type": "text/plain", "content-length": "3" },
      body: "abc",
    });
    expect(uploaded.status).toBe(201);
    expect(await uploaded.json()).toMatchObject({ id: capability.attachment_id, file_name: "claude.txt" });
  });

  it("rejects unsafe names and a raw PUT whose size differs from its capability", async () => {
    const unsafe = await SELF.fetch("https://example.com/v1/media/uploads", {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, file_name: "unsafe\u202E.txt", content_type: "text/plain", size_bytes: 1 }),
    });
    expect(unsafe.status).toBe(400);

    const created = await SELF.fetch("https://example.com/v1/media/uploads", {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, content_type: "text/plain", size_bytes: 2 }),
    });
    const capability = await created.json() as { upload_url: string; upload_capability: string };
    const wrongMime = await SELF.fetch(capability.upload_url, {
      method: "PUT",
      headers: { "upload-capability": capability.upload_capability, "content-type": "application/pdf" },
      body: new Uint8Array([1, 2]),
    });
    expect(wrongMime.status).toBe(415);
    const mismatch = await SELF.fetch(capability.upload_url, {
      method: "PUT",
      headers: { "upload-capability": capability.upload_capability, "content-type": "text/plain" },
      body: new Uint8Array([1]),
    });
    expect(mismatch.status).toBe(400);
  });

  it("accepts exactly 50 MiB raw bytes and rejects a wrong capability without creating an attachment", async () => {
    await connectClient();
    const size = 50 * 1024 * 1024;
    const created = await SELF.fetch("https://example.com/v1/media/uploads", {
      method: "POST",
      headers: { ...devAuthHeaders(userId, [clientId]), "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, file_name: "maximum.bin", content_type: "application/octet-stream", size_bytes: size }),
    });
    const capability = await created.json() as { attachment_id: string; upload_url: string; upload_capability: string };
    const wrongToken = await SELF.fetch(capability.upload_url, {
      method: "PUT",
      headers: { "upload-capability": `Bearer ${"a".repeat(43)}`, "content-type": "application/octet-stream" },
      body: new Uint8Array([1]),
    });
    expect(wrongToken.status).toBe(404);
    expect(await env.MEDIA.get(`${clientId}/${capability.attachment_id}`)).toBeNull();

    const uploaded = await SELF.fetch(capability.upload_url, {
      method: "PUT",
      headers: { "upload-capability": capability.upload_capability, "content-type": "application/octet-stream", "content-length": String(size) },
      body: iterableBody(generatedBytes(size)),
    });
    expect(uploaded.status).toBe(201);
  });
});

describe("downloadAttachment (GET /v1/attachments/{id})", () => {
  async function storeInboundAttachment(bytes = "received image bytes") {
    const id = crypto.randomUUID();
    const r2Key = `${clientId}/${id}`;
    await env.MEDIA.put(r2Key, bytes, { httpMetadata: { contentType: "image/png" } });
    await insertAttachment(env.DB, {
      id, client_id: clientId, r2_key: r2Key, content_type: "image/png", size_bytes: bytes.length,
      platform_ref_blob: new Uint8Array([1, 2, 3]).buffer, key_id: "v1", created_at: Date.now(),
    });
    return { id, bytes };
  }

  it("streams an authorized attachment without exposing storage or platform references", async () => {
    const { id, bytes } = await storeInboundAttachment();
    const response = await SELF.fetch(`https://example.com/v1/attachments/${id}`, {
      headers: devAuthHeaders(userId, [clientId], ["messages:read"]),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    expect(response.headers.get("content-disposition")).toBe("attachment");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(bytes);
    expect(response.headers.get("r2-key")).toBeNull();
    expect(response.headers.get("platform-ref")).toBeNull();
  });

  it("404s an attachment that does not belong to the caller", async () => {
    const { id } = await storeInboundAttachment();
    const response = await SELF.fetch(`https://example.com/v1/attachments/${id}`, {
      headers: devAuthHeaders(crypto.randomUUID(), [clientId], ["messages:read"]),
    });
    expect(response.status).toBe(404);
  });

  it("403s an owned attachment whose client is absent from the grant", async () => {
    const { id } = await storeInboundAttachment();
    const response = await SELF.fetch(`https://example.com/v1/attachments/${id}`, {
      headers: devAuthHeaders(userId, [], ["messages:read"]),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "client_not_in_grant" } });
  });

  it("requires messages:read before the attachment handler can run", async () => {
    const { id } = await storeInboundAttachment();
    const response = await SELF.fetch(`https://example.com/v1/attachments/${id}`, {
      headers: devAuthHeaders(userId, [clientId], ["clients:read"]),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "insufficient_scope" } });
  });
});
