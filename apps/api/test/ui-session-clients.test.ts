import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { upsertUserDisclosureAck } from "@chat-gateway/core";
import { testOAuthHeaders } from "./helpers/test-oauth-headers.js";
import { WECHAT_PAIRING_DISCLOSURE_KEY, WECHAT_PAIRING_DISCLOSURE_VERSION } from "../src/pairing-disclosure.js";

async function seedSession(email: string): Promise<{ userId: string; sessionId: string }> {
  const userId = crypto.randomUUID();
  const password = "correct horse battery staple";
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)",
  ).bind(userId, email, await hashPassword(password), now, now).run();
  await upsertUserDisclosureAck(env.DB, { user_id: userId, disclosure_key: WECHAT_PAIRING_DISCLOSURE_KEY, text_version: WECHAT_PAIRING_DISCLOSURE_VERSION, acked_at: now });
  const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
  return { userId, sessionId: session.sessionId };
}

async function seedClient(userId: string, label: string): Promise<string> {
  // Create through the C1.2 lifecycle route so its DO is initialized before
  // this endpoint asks it for live health. The dashboard endpoint itself is
  // still the subject under test, not a hand-built DO fixture.
  const response = await SELF.fetch("https://example.com/v1/clients", {
    method: "POST",
    headers: { ...testOAuthHeaders(userId), "content-type": "application/json" },
    body: JSON.stringify({ platform: "wechat", label }),
  });
  expect(response.status).toBe(201);
  return (await response.json() as { id: string }).id;
}

describe("T10.1 private UI client-list endpoint", () => {
  it("requires a browser session, not an OAuth bearer token", async () => {
    const response = await SELF.fetch("https://example.com/_internal/ui/clients", {
      headers: { authorization: "Bearer opaque-token" },
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "unauthenticated" } });
  });

  it("returns the signed-in user's C1.2 ClientPage with status and health, never another user's client", async () => {
    const owner = await seedSession(`owner-${crypto.randomUUID()}@example.test`);
    const other = await seedSession(`other-${crypto.randomUUID()}@example.test`);
    const ownId = await seedClient(owner.userId, "Owner WeChat");
    await seedClient(other.userId, "Other WeChat");

    const response = await SELF.fetch("https://example.com/_internal/ui/clients", {
      headers: { cookie: `cg_session=${owner.sessionId}` },
    });
    expect(response.status).toBe(200);
    const page = await response.json() as { data: Array<Record<string, unknown>>; has_more: boolean; next_cursor: string | null };
    expect(page).toMatchObject({ has_more: false, next_cursor: null });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      id: ownId,
      label: "Owner WeChat",
      status: "pairing",
      consecutive_failures: 0,
      poll_tier: expect.any(String),
    });
    expect(page.data[0]).not.toHaveProperty("credential_blob");
    expect(page.data[0]).not.toHaveProperty("key_id");
  });
});
