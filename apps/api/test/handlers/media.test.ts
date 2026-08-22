import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { insertClient, insertUser } from "@chat-gateway/core";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import { testOAuthHeaders as devAuthHeaders } from "../helpers/test-oauth-headers.js";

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

  it("201s, persists to R2 under {client_id}/{id}, and returns an Attachment with no platform_ref_blob/key_id", async () => {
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
      r2_key: string;
      content_type: string;
      size_bytes: number;
      [key: string]: unknown;
    };
    expect(body.client_id).toBe(clientId);
    expect(body.r2_key).toBe(`${clientId}/${body.id}`);
    expect(body.content_type).toBe("text/plain");
    expect(body.size_bytes).toBe(bytes.length);
    expect(body.platform_ref_blob).toBeUndefined();
    expect(body.key_id).toBeUndefined();

    const stored = await env.MEDIA.get(body.r2_key);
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

  it("413 payload_too_large over the 10 MiB hard maximum", async () => {
    const oversized = new Uint8Array(10 * 1024 * 1024 + 1);
    const response = await SELF.fetch("https://example.com/v1/media", {
      method: "POST",
      headers: devAuthHeaders(userId, [clientId]),
      body: multipartBody(clientId, new File([oversized], "big.bin", { type: "application/octet-stream" })),
    });
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("payload_too_large");
  });
});
