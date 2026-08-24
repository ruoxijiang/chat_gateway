import { SELF, env } from "cloudflare:test";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { upsertUserDisclosureAck } from "@chat-gateway/core";
import { describe, expect, it } from "vitest";
import { testOAuthHeaders } from "./helpers/test-oauth-headers.js";
import { WECHAT_PAIRING_DISCLOSURE_KEY, WECHAT_PAIRING_DISCLOSURE_VERSION } from "../src/pairing-disclosure.js";

async function sessionFor(email: string): Promise<{ userId: string; sessionId: string; csrf: string }> {
  const userId = crypto.randomUUID(); const password = "correct horse battery staple"; const now = Date.now();
  await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)").bind(userId, email, await hashPassword(password), now, now).run();
  const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
  return { userId, sessionId: session.sessionId, csrf: crypto.randomUUID() };
}

describe("T10.2 private verify-code bridge", () => {
  it("requires the owner's session and submits its exact pairing handle to the live DO", async () => {
    const owner = await sessionFor(`owner-${crypto.randomUUID()}@example.test`);
    const other = await sessionFor(`other-${crypto.randomUUID()}@example.test`);
    await upsertUserDisclosureAck(env.DB, { user_id: owner.userId, disclosure_key: WECHAT_PAIRING_DISCLOSURE_KEY, text_version: WECHAT_PAIRING_DISCLOSURE_VERSION, acked_at: Date.now() });
    const created = await SELF.fetch("https://example.com/v1/clients", { method: "POST", headers: { ...testOAuthHeaders(owner.userId), "content-type": "application/json" }, body: JSON.stringify({ platform: "wechat" }) });
    const client = await created.json() as { id: string; pairing_session_id: string };
    const path = `https://example.com/_internal/ui/clients/${client.id}/verify-code`;
    const body = JSON.stringify({ code: "000000", pairing_session_id: client.pairing_session_id });
    expect((await SELF.fetch(path, { method: "POST", headers: { authorization: "Bearer opaque", "content-type": "application/json" }, body })).status).toBe(401);
    expect((await SELF.fetch(path, { method: "POST", headers: { cookie: `cg_session=${other.sessionId}; cg_csrf=${other.csrf}`, "x-csrf-token": other.csrf, "content-type": "application/json" }, body })).status).toBe(404);
    expect((await SELF.fetch(path, { method: "POST", headers: { cookie: `cg_session=${owner.sessionId}`, "content-type": "application/json" }, body })).status).toBe(400);
    expect((await SELF.fetch(path, { method: "POST", headers: { cookie: `cg_session=${owner.sessionId}; cg_csrf=${owner.csrf}`, "x-csrf-token": owner.csrf, "content-type": "application/json" }, body })).status).toBe(202);
  });
});
