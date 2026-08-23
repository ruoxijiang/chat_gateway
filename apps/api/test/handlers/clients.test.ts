import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { insertClient, insertUser, insertWebhookSubscription, listClientsForUser, upsertUserDisclosureAck } from "@chat-gateway/core";
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { beforeEach, describe, expect, it } from "vitest";
import type { ClientSessionDO } from "@chat-gateway/core";
import { testOAuthHeaders as devAuthHeaders } from "../helpers/test-oauth-headers.js";
import { WECHAT_PAIRING_DISCLOSURE_KEY, WECHAT_PAIRING_DISCLOSURE_VERSION } from "../../src/pairing-disclosure.js";

// T4.2 "Tests first": full lifecycle against MockAdapter (production wiring,
// apps/api/src/client-session-do.ts — no manual adapter injection needed,
// unlike client-session-do.test.ts's own RPC-level tests) including every
// pairing state; GET /v1/clients/{id} returns the §13 health triple; a test
// enumerating every response field of every client endpoint asserting no
// credential material is ever present (§12).

let userId: string;

beforeEach(async () => {
  userId = crypto.randomUUID();
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.com`, is_admin: 0, created_at: now, updated_at: now });
  await upsertUserDisclosureAck(env.DB, {
    user_id: userId, disclosure_key: WECHAT_PAIRING_DISCLOSURE_KEY,
    text_version: WECHAT_PAIRING_DISCLOSURE_VERSION, acked_at: now,
  });
});

interface ClientBody {
  id: string;
  user_id: string;
  platform: string;
  status: string;
  label: string | null;
  ilink_bot_id: string | null;
  ilink_user_id: string | null;
  allow_from: string[];
  last_successful_poll_at: number | null;
  consecutive_failures: number;
  last_error_code: string | null;
  health_updated_at: number | null;
  poll_tier: "hot" | "warm" | "idle";
  capabilities: { roster: boolean; history: boolean; typing: boolean };
  pairing_session_id: string | null;
  created_at: number;
  updated_at: number;
  [key: string]: unknown;
}

async function createClientRequest(headers: HeadersInit, label = "Test WeChat"): Promise<{ status: number; body: ClientBody }> {
  const response = await SELF.fetch("https://example.com/v1/clients", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ platform: "wechat", label }),
  });
  return { status: response.status, body: (await response.json()) as ClientBody };
}

async function getClientRequest(headers: HeadersInit, id: string): Promise<{ status: number; body: unknown }> {
  const response = await SELF.fetch(`https://example.com/v1/clients/${id}`, { headers });
  return { status: response.status, body: await response.json() };
}

/** `consumePairingEvents` runs fire-and-forget (client-session-do.ts's own
 * comment: deliberately not `ctx.waitUntil`) — after `submitVerifyCode`'s
 * RPC returns, the DO's transition to `connected` happens on a later
 * microtask, not synchronously with the HTTP response. Poll rather than
 * assume either timing. */
async function pollForStatus(headers: HeadersInit, id: string, wantStatus: string, maxAttempts = 50): Promise<ClientBody> {
  for (let i = 0; i < maxAttempts; i++) {
    const { body } = await getClientRequest(headers, id);
    const client = body as ClientBody;
    if (client.status === wantStatus) return client;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for client ${id} to reach status ${wantStatus}`);
}

describe("createClient (POST /v1/clients)", () => {
  it("requires the current persisted WeChat risk acknowledgement before pairing can start", async () => {
    await env.DB.prepare("DELETE FROM user_disclosure_acks WHERE user_id = ? AND disclosure_key = ?")
      .bind(userId, WECHAT_PAIRING_DISCLOSURE_KEY).run();
    const { status, body } = await createClientRequest(devAuthHeaders(userId));
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: { code: "invalid_request", message: expect.stringContaining("risk disclosure") } });
  });
  it("inherits an existing webhook subscription's hot interest", async () => {
    await insertWebhookSubscription(env.DB, { id: crypto.randomUUID(), user_id: userId, url: "https://hooks.example/interest", secret: "whsec", events: "[\"message.received\"]", active: 1, created_at: Date.now() });
    const { body } = await createClientRequest(devAuthHeaders(userId));
    expect(body.poll_tier).toBe("hot");
  });
  it("401 unauthenticated with no credential", async () => {
    const response = await SELF.fetch("https://example.com/v1/clients", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ platform: "wechat" }),
    });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("unauthenticated");
  });

  it("201s with status pairing, a Location header, and a live pairing_session_id", async () => {
    const response = await SELF.fetch("https://example.com/v1/clients", {
      method: "POST",
      headers: { ...devAuthHeaders(userId), "content-type": "application/json" },
      body: JSON.stringify({ platform: "wechat", label: "Alice's WeChat" }),
    });
    const body = await response.json() as ClientBody;
    expect(response.status).toBe(201);
    expect(body.user_id).toBe(userId);
    expect(body.platform).toBe("wechat");
    expect(body.status).toBe("pairing");
    expect(body.label).toBe("Alice's WeChat");
    expect(body.pairing_session_id).not.toBeNull();
    expect(body.capabilities).toEqual({ roster: false, history: false, typing: true });
    expect(response.headers.get("Location")).toBe(`/v1/clients/${body.id}/pairing/events?pairing_session_id=${encodeURIComponent(body.pairing_session_id!)}`);
  });

  it("label is optional — null when omitted", async () => {
    const response = await SELF.fetch("https://example.com/v1/clients", {
      method: "POST",
      headers: { ...devAuthHeaders(userId), "content-type": "application/json" },
      body: JSON.stringify({ platform: "wechat" }),
    });
    const body = (await response.json()) as ClientBody;
    expect(body.label).toBeNull();
  });

  it("rejects an unimplemented platform before creating an unusable client row", async () => {
    const response = await SELF.fetch("https://example.com/v1/clients", {
      method: "POST",
      headers: { ...devAuthHeaders(userId), "content-type": "application/json" },
      body: JSON.stringify({ platform: "telegram" }),
    });
    expect(response.status).toBe(501);
    expect((await response.json()) as { error: { code: string } }).toMatchObject({ error: { code: "capability_unsupported" } });
    await expect(listClientsForUser(env.DB, userId, { limit: 10 })).resolves.toEqual([]);
  });
});

describe("getClient (GET /v1/clients/{id})", () => {
  it("401 unauthenticated with no credential", async () => {
    const { body: created } = await createClientRequest(devAuthHeaders(userId));
    const response = await SELF.fetch(`https://example.com/v1/clients/${created.id}`);
    expect(response.status).toBe(401);
  });

  it("404 not_found for a client id that does not exist", async () => {
    const fakeId = crypto.randomUUID();
    const { status, body } = await getClientRequest(devAuthHeaders(userId, [fakeId]), fakeId);
    expect(status).toBe(404);
    expect((body as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("404 not_found for another user's client — indistinguishable from nonexistent (openapi.yaml's NotFound doc)", async () => {
    const { body: created } = await createClientRequest(devAuthHeaders(userId));
    const otherUserId = crypto.randomUUID();
    const { status, body } = await getClientRequest(devAuthHeaders(otherUserId, [created.id]), created.id);
    expect(status).toBe(404);
    expect((body as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("403 client_not_in_grant for the caller's own client when the grant doesn't enumerate it (design-spec §7)", async () => {
    const { body: created } = await createClientRequest(devAuthHeaders(userId));
    // Same user, but this request's grant covers no clients at all.
    const { status, body } = await getClientRequest(devAuthHeaders(userId, []), created.id);
    expect(status).toBe(403);
    expect((body as { error: { code: string } }).error.code).toBe("client_not_in_grant");
  });

  it("200 with the §13 health triple sourced live off the DO, freshly created (never polled)", async () => {
    const { body: created } = await createClientRequest(devAuthHeaders(userId));
    const { status, body } = await getClientRequest(devAuthHeaders(userId, [created.id]), created.id);
    expect(status).toBe(200);
    const client = body as ClientBody;
    expect(client.last_successful_poll_at).toBeNull();
    expect(client.consecutive_failures).toBe(0);
    expect(client.last_error_code).toBeNull();
  });
});

describe("listClients (GET /v1/clients)", () => {
  it("401 unauthenticated with no credential", async () => {
    const response = await SELF.fetch("https://example.com/v1/clients");
    expect(response.status).toBe(401);
  });

  it("never returns a client the grant does not name — not even one the same user owns (openapi.yaml's own listClients description)", async () => {
    const { body: inGrant } = await createClientRequest(devAuthHeaders(userId));
    const { body: outOfGrant } = await createClientRequest(devAuthHeaders(userId));

    const response = await SELF.fetch("https://example.com/v1/clients", {
      headers: devAuthHeaders(userId, [inGrant.id]),
    });
    expect(response.status).toBe(200);
    const page = (await response.json()) as { data: ClientBody[]; has_more: boolean; next_cursor: string | null };
    const ids = page.data.map((c) => c.id);
    expect(ids).toContain(inGrant.id);
    expect(ids).not.toContain(outOfGrant.id);
  });

  it("paginates: has_more true and a next_cursor when more rows exist than the page limit", async () => {
    const created = [];
    for (let i = 0; i < 3; i++) {
      created.push((await createClientRequest(devAuthHeaders(userId))).body);
    }
    const allIds = created.map((c) => c.id);

    const firstPage = await SELF.fetch("https://example.com/v1/clients?limit=2", {
      headers: devAuthHeaders(userId, allIds),
    });
    const firstBody = (await firstPage.json()) as { data: ClientBody[]; has_more: boolean; next_cursor: string | null };
    expect(firstBody.data).toHaveLength(2);
    expect(firstBody.has_more).toBe(true);
    expect(firstBody.next_cursor).not.toBeNull();

    const secondPage = await SELF.fetch(`https://example.com/v1/clients?limit=2&cursor=${encodeURIComponent(firstBody.next_cursor!)}`, {
      headers: devAuthHeaders(userId, allIds),
    });
    const secondBody = (await secondPage.json()) as { data: ClientBody[]; has_more: boolean };
    expect(secondBody.data).toHaveLength(1);
    expect(secondBody.has_more).toBe(false);

    const seenIds = [...firstBody.data, ...secondBody.data].map((c) => c.id).sort();
    expect(seenIds).toEqual([...allIds].sort());
  });

  it("400 invalid_cursor for a cursor that doesn't decode", async () => {
    const response = await SELF.fetch("https://example.com/v1/clients?cursor=not-valid-base64!!!", {
      headers: devAuthHeaders(userId),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_cursor");
  });

  it("400 invalid_request for an out-of-range limit", async () => {
    const response = await SELF.fetch("https://example.com/v1/clients?limit=0", {
      headers: devAuthHeaders(userId),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_request");
  });
});

describe("submitVerifyCode — full pairing lifecycle through every state (design-spec §11)", () => {
  it("202s, then the client eventually reaches connected via the DO's own event consumption", async () => {
    const headers = devAuthHeaders(userId);
    const { body: created } = await createClientRequest(headers);
    expect(created.status).toBe("pairing");
    expect(created.pairing_session_id).not.toBeNull();

    const authForThisClient = devAuthHeaders(userId, [created.id]);
    const verifyResponse = await SELF.fetch(`https://example.com/v1/clients/${created.id}/verify-code`, {
      method: "POST",
      headers: { ...authForThisClient, "content-type": "application/json" },
      body: JSON.stringify({ code: "123456", pairing_session_id: created.pairing_session_id }),
    });
    expect(verifyResponse.status).toBe(202);

    const connected = await pollForStatus(authForThisClient, created.id, "connected");
    // MockPairingSession's success script (mock-pairing-session.ts): a fresh
    // pairing attempt has completed, so there is nothing left to submit into.
    expect(connected.pairing_session_id).toBeNull();
  });

  it("409 no_pairing_in_progress for a stale/wrong pairing_session_id", async () => {
    const headers = devAuthHeaders(userId);
    const { body: created } = await createClientRequest(headers);
    const authForThisClient = devAuthHeaders(userId, [created.id]);

    const response = await SELF.fetch(`https://example.com/v1/clients/${created.id}/verify-code`, {
      method: "POST",
      headers: { ...authForThisClient, "content-type": "application/json" },
      body: JSON.stringify({ code: "123456", pairing_session_id: crypto.randomUUID() }),
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("no_pairing_in_progress");
  });

  it("404/403 ownership and grant checks apply the same as getClient", async () => {
    const { body: created } = await createClientRequest(devAuthHeaders(userId));

    const noGrantResponse = await SELF.fetch(`https://example.com/v1/clients/${created.id}/verify-code`, {
      method: "POST",
      headers: { ...devAuthHeaders(userId, []), "content-type": "application/json" },
      body: JSON.stringify({ code: "123456", pairing_session_id: created.pairing_session_id }),
    });
    expect(noGrantResponse.status).toBe(403);

    const otherUserId = crypto.randomUUID();
    const wrongUserResponse = await SELF.fetch(`https://example.com/v1/clients/${created.id}/verify-code`, {
      method: "POST",
      headers: { ...devAuthHeaders(otherUserId, [created.id]), "content-type": "application/json" },
      body: JSON.stringify({ code: "123456", pairing_session_id: created.pairing_session_id }),
    });
    expect(wrongUserResponse.status).toBe(404);
  });
});

describe("pairing failure terminal state, surfaced through the REST read/write surface (T4.2 review, blocking finding)", () => {
  it("submitVerifyCode 202s, then the client reaches disconnected via the DO's own failure-outcome event consumption", async () => {
    // Which script a pairing attempt drives (MockAdapter's pairingOutcome)
    // is fixed the moment its adapter is created, inside beginPairing() —
    // and the production wiring (client-session-do.ts) always constructs
    // MockAdapter with no options (pairingOutcome defaults to "success"),
    // with no REST-level seam to choose otherwise. That is not a gap to
    // route around with a test-only backdoor in production code: WeChat's
    // real adapter has no "outcome" concept at all — the platform's own
    // response IS the outcome, not something a caller selects. This test
    // reaches into the DO directly for the ONE step that has no REST
    // equivalent (which script this pairing attempt uses), the same
    // configureAdapterFactory() technique client-session-do.test.ts uses —
    // then drives everything after that (submitVerifyCode, the resulting
    // status, pairing_session_id clearing) through the real REST endpoints,
    // proving the wire layer surfaces a failure outcome as correctly as it
    // already does a success one.
    const clientId = crypto.randomUUID();
    const now = Date.now();
    await insertClient(env.DB, {
      id: clientId,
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

    const stub = env.CLIENT_SESSION.getByName(clientId);
    let pairingSessionId!: string;
    await runInDurableObject<ClientSessionDO, void>(stub, async (instance) => {
      instance.configureAdapterFactory(() => new MockAdapter({ pairingOutcome: "failure" }));
      const result = await instance.beginPairing({ clientId, initiatedByUserId: userId });
      if (!result.ok) throw new Error("unreachable — fresh DO, no conflicting pairing attempt");
      pairingSessionId = result.pairingSessionId;
    });

    const authForThisClient = devAuthHeaders(userId, [clientId]);
    const verifyResponse = await SELF.fetch(`https://example.com/v1/clients/${clientId}/verify-code`, {
      method: "POST",
      headers: { ...authForThisClient, "content-type": "application/json" },
      body: JSON.stringify({ code: "000000", pairing_session_id: pairingSessionId }),
    });
    expect(verifyResponse.status).toBe(202);

    // mock-pairing-session.ts's failure script: verify_code_required ->
    // [blocking wait] -> failed(verify_code_blocked), which
    // consumePairingEvents maps to setStatus("disconnected").
    const disconnected = await pollForStatus(authForThisClient, clientId, "disconnected");
    expect(disconnected.pairing_session_id).toBeNull();
  });
});

describe("deleteClient (DELETE /v1/clients/{id})", () => {
  it("204s, and the row survives (§2: persisted history survives client removal) with credentials cleared", async () => {
    const { body: created } = await createClientRequest(devAuthHeaders(userId));
    const authForThisClient = devAuthHeaders(userId, [created.id]);

    const deleteResponse = await SELF.fetch(`https://example.com/v1/clients/${created.id}`, {
      method: "DELETE",
      headers: authForThisClient,
    });
    expect(deleteResponse.status).toBe(204);

    const row = await env.DB.prepare("SELECT credential_blob, key_id FROM clients WHERE id = ?").bind(created.id).first<{
      credential_blob: unknown;
      key_id: unknown;
    }>();
    expect(row).not.toBeNull();
    expect(row!.credential_blob).toBeNull();
    expect(row!.key_id).toBeNull();

    // Still visible afterward — the row was not deleted, only disconnected.
    const { status, body } = await getClientRequest(authForThisClient, created.id);
    expect(status).toBe(200);
    expect((body as ClientBody).status).toBe("disconnected");
  });

  it("404/403 ownership and grant checks apply the same as getClient", async () => {
    const { body: created } = await createClientRequest(devAuthHeaders(userId));

    const noGrantResponse = await SELF.fetch(`https://example.com/v1/clients/${created.id}`, {
      method: "DELETE",
      headers: devAuthHeaders(userId, []),
    });
    expect(noGrantResponse.status).toBe(403);

    const otherUserId = crypto.randomUUID();
    const wrongUserResponse = await SELF.fetch(`https://example.com/v1/clients/${created.id}`, {
      method: "DELETE",
      headers: devAuthHeaders(otherUserId, [created.id]),
    });
    expect(wrongUserResponse.status).toBe(404);
  });
});

describe("§12: no credential material in any response field, across every client endpoint", () => {
  const FORBIDDEN_KEYS = ["credential_blob", "key_id", "get_updates_buf", "base_url"];

  function assertNoCredentialMaterial(value: unknown, path = "$"): void {
    if (value === null || typeof value !== "object") return;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      expect(FORBIDDEN_KEYS, `found forbidden key "${key}" at ${path}`).not.toContain(key);
      assertNoCredentialMaterial(nested, `${path}.${key}`);
    }
  }

  // T4.2 review (non-blocking): the recursive scan above proves no
  // forbidden key ever appears, but the plan's own wording ("enumerating
  // every response field") is a stronger claim — this is the literal
  // enumeration, an explicit allowlist rather than an absence check.
  const ALLOWED_CLIENT_FIELDS = [
    "id",
    "user_id",
    "platform",
    "status",
    "label",
    "ilink_bot_id",
    "ilink_user_id",
    "allow_from",
    "last_successful_poll_at",
    "consecutive_failures",
    "last_error_code",
    "health_updated_at",
    "poll_tier",
    "capabilities",
    "pairing_session_id",
    "created_at",
    "updated_at",
  ].sort();

  it("createClient / getClient / listClients response bodies", async () => {
    const { body: created } = await createClientRequest(devAuthHeaders(userId));
    assertNoCredentialMaterial(created);
    expect(Object.keys(created).sort()).toEqual(ALLOWED_CLIENT_FIELDS);

    const authForThisClient = devAuthHeaders(userId, [created.id]);
    const { body: fetched } = await getClientRequest(authForThisClient, created.id);
    assertNoCredentialMaterial(fetched);
    expect(Object.keys(fetched as object).sort()).toEqual(ALLOWED_CLIENT_FIELDS);

    const listResponse = await SELF.fetch("https://example.com/v1/clients", { headers: authForThisClient });
    assertNoCredentialMaterial(await listResponse.json());
  });
});
