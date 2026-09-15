import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { insertAttachment, insertClient, insertConversation, insertUser } from "@chat-gateway/core";
import { ROUTE_SCOPE_TABLE } from "@chat-gateway/contracts/auth";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import { testOAuthHeaders as devAuthHeaders } from "../helpers/test-oauth-headers.js";

// T7.4's live counterpart to core/auth/authorization.test.ts: every current
// client-addressed OAuth operation is driven through the real Worker with a
// client listed at consent and an otherwise identical client omitted from the
// grant. The route table supplies the completeness check; the individual
// request factories retain the endpoint-specific body/form requirements.

let userId: string;
let grantedClientId: string;
let omittedClientId: string;
let grantedConversationId: string;
let omittedConversationId: string;
let grantedAttachmentId: string;

async function seedClient(id: string) {
  const now = Date.now();
  await insertClient(env.DB, {
    id,
    user_id: userId,
    platform: "wechat",
    status: "pairing",
    label: null,
    credential_blob: new TextEncoder().encode("matrix credential").buffer as ArrayBuffer,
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
  const stub = env.CLIENT_SESSION.getByName(id);
  await runInDurableObject<ClientSessionDO, void>(stub, (instance) => {
    instance.configureAdapterFactory(() => new MockAdapter());
  });
  const connected = await stub.connectClient({ clientId: id, reason: "user_request" });
  if (!connected.ok) throw new Error(`matrix seed connect failed: ${connected.error.code}`);
}

async function seedConversation(clientId: string): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  await insertConversation(env.DB, {
    id,
    client_id: clientId,
    type: "direct",
    external_id: `matrix-${id}`,
    reply_to_user_id: `matrix-${id}`,
    context_token: "matrix-context",
    display_name: null,
    participants: "[]",
    created_at: now,
    updated_at: now,
  });
  return id;
}

beforeEach(async () => {
  userId = crypto.randomUUID();
  grantedClientId = crypto.randomUUID();
  omittedClientId = crypto.randomUUID();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.test`, is_admin: 0, created_at: Date.now(), updated_at: Date.now() });
  await seedClient(grantedClientId);
  await seedClient(omittedClientId);
  grantedConversationId = await seedConversation(grantedClientId);
  omittedConversationId = await seedConversation(omittedClientId);
  grantedAttachmentId = crypto.randomUUID();
  const r2Key = `${grantedClientId}/${grantedAttachmentId}`;
  await env.MEDIA.put(r2Key, "matrix attachment", { httpMetadata: { contentType: "text/plain" } });
  await insertAttachment(env.DB, {
    id: grantedAttachmentId, client_id: grantedClientId, r2_key: r2Key, content_type: "text/plain", size_bytes: 17,
    platform_ref_blob: null, key_id: null, created_at: Date.now(),
  });
});

function multipart(clientId: string): FormData {
  const form = new FormData();
  form.set("client_id", clientId);
  form.set("file", new File(["matrix"], "matrix.txt", { type: "text/plain" }));
  return form;
}

interface ClientGrantCase {
  operationId: string;
  inGrant: () => Request;
  outGrant: () => Request;
  inStatus: number;
  /** listClients filters an omitted client instead of returning 403 (§7). */
  outStatus?: number;
  assertOut?: (response: Response) => Promise<void>;
}

function request(url: string, init: RequestInit = {}): Request {
  return new Request(`https://example.com${url}`, init);
}

const matrix: ClientGrantCase[] = [
  {
    operationId: "listClients",
    inGrant: () => request("/v1/clients", { headers: devAuthHeaders(userId, [grantedClientId]) }),
    outGrant: () => request("/v1/clients", { headers: devAuthHeaders(userId, []) }),
    inStatus: 200,
    outStatus: 200,
    assertOut: async (response) => {
      const body = await response.json() as { data: Array<{ id: string }> };
      expect(body.data.map((client) => client.id)).not.toContain(omittedClientId);
    },
  },
  ...(["getClient", "deleteClient"] as const).map((operationId) => ({
    operationId,
    inGrant: () => request(`/v1/clients/${grantedClientId}`, { method: operationId === "deleteClient" ? "DELETE" : "GET", headers: devAuthHeaders(userId, [grantedClientId]) }),
    outGrant: () => request(`/v1/clients/${omittedClientId}`, { method: operationId === "deleteClient" ? "DELETE" : "GET", headers: devAuthHeaders(userId, []) }),
    inStatus: operationId === "deleteClient" ? 204 : 200,
  })),
  {
    operationId: "submitVerifyCode",
    inGrant: () => request(`/v1/clients/${grantedClientId}/verify-code`, { method: "POST", headers: { ...devAuthHeaders(userId, [grantedClientId]), "content-type": "application/json" }, body: JSON.stringify({ pairing_session_id: crypto.randomUUID(), code: "123456" }) }),
    outGrant: () => request(`/v1/clients/${omittedClientId}/verify-code`, { method: "POST", headers: { ...devAuthHeaders(userId, []), "content-type": "application/json" }, body: JSON.stringify({ pairing_session_id: crypto.randomUUID(), code: "123456" }) }),
    inStatus: 409,
  },
  {
    operationId: "listConversations",
    inGrant: () => request(`/v1/clients/${grantedClientId}/conversations`, { headers: devAuthHeaders(userId, [grantedClientId]) }),
    outGrant: () => request(`/v1/clients/${omittedClientId}/conversations`, { headers: devAuthHeaders(userId, []) }),
    inStatus: 200,
  },
  ...(["listMessages", "sendMessage", "setTyping", "listContacts"] as const).map((operationId) => {
    const suffix = operationId === "listMessages" || operationId === "sendMessage" ? "/messages" : operationId === "setTyping" ? "/typing" : "/contacts";
    const method = operationId === "sendMessage" || operationId === "setTyping" ? "POST" : "GET";
    const init = (conversationId: string, clientIds: readonly string[]): RequestInit => ({
      method,
      headers: {
        ...devAuthHeaders(userId, clientIds),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...(operationId === "sendMessage" ? { "idempotency-key": crypto.randomUUID() } : {}),
      },
      ...(operationId === "sendMessage" ? { body: JSON.stringify({ content: { type: "text", text: "matrix" } }) } : {}),
      ...(operationId === "setTyping" ? { body: JSON.stringify({ on: true }) } : {}),
    });
    return {
      operationId,
      inGrant: () => request(`/v1/conversations/${grantedConversationId}${suffix}`, init(grantedConversationId, [grantedClientId])),
      outGrant: () => request(`/v1/conversations/${omittedConversationId}${suffix}`, init(omittedConversationId, [])),
      inStatus: operationId === "sendMessage" ? 202 : operationId === "setTyping" ? 204 : 200,
    };
  }),
  {
    operationId: "uploadMedia",
    inGrant: () => request("/v1/media", { method: "POST", headers: devAuthHeaders(userId, [grantedClientId]), body: multipart(grantedClientId) }),
    outGrant: () => request("/v1/media", { method: "POST", headers: devAuthHeaders(userId, []), body: multipart(omittedClientId) }),
    inStatus: 201,
  },
  {
    operationId: "beginMediaUpload",
    inGrant: () => request("/v1/media/uploads", {
      method: "POST", headers: { ...devAuthHeaders(userId, [grantedClientId]), "content-type": "application/json" },
      body: JSON.stringify({ client_id: grantedClientId, content_type: "text/plain", size_bytes: 1 }),
    }),
    outGrant: () => request("/v1/media/uploads", {
      method: "POST", headers: { ...devAuthHeaders(userId, []), "content-type": "application/json" },
      body: JSON.stringify({ client_id: omittedClientId, content_type: "text/plain", size_bytes: 1 }),
    }),
    inStatus: 201,
  },
  {
    operationId: "downloadAttachment",
    inGrant: () => request(`/v1/attachments/${grantedAttachmentId}`, { headers: devAuthHeaders(userId, [grantedClientId], ["messages:read"]) }),
    outGrant: () => request(`/v1/attachments/${grantedAttachmentId}`, { headers: devAuthHeaders(userId, [], ["messages:read"]) }),
    inStatus: 200,
  },
  {
    operationId: "streamPairingEvents",
    inGrant: () => request(`/v1/clients/${grantedClientId}/pairing/events`, { headers: devAuthHeaders(userId, [grantedClientId], ["clients:read"]) }),
    outGrant: () => request(`/v1/clients/${omittedClientId}/pairing/events`, { headers: devAuthHeaders(userId, [], ["clients:read"]) }),
    // The grant is valid but this fixture deliberately has no active
    // pairing attempt, so the implemented stream route reaches its normal
    // C1.2 lifecycle error rather than the old T10 placeholder.
    inStatus: 409,
  },
];

describe("T7.4 generated endpoint × enumerated-client matrix", () => {
  it("covers every client-addressed OAuth route exactly once", () => {
    const expected = ROUTE_SCOPE_TABLE
      .filter((entry) => entry.auth === "oauth2" || entry.auth === "oauth2-or-session")
      .filter((entry) => !entry.operationId.startsWith("admin") && entry.operationId !== "createClient")
      .map((entry) => entry.operationId)
      .sort();
    expect(matrix.map((entry) => entry.operationId).sort()).toEqual(expected);
  });

  it.each(matrix)("$operationId dispatches for an in-grant client and rejects an omitted client", async (entry) => {
    const inGrant = await SELF.fetch(entry.inGrant());
    expect(inGrant.status).toBe(entry.inStatus);
    const outGrant = await SELF.fetch(entry.outGrant());
    expect(outGrant.status).toBe(entry.outStatus ?? 403);
    if ((entry.outStatus ?? 403) === 403) {
      expect(await outGrant.json()).toMatchObject({ error: { code: "client_not_in_grant" } });
    }
    await entry.assertOut?.(outGrant);
  });
});
