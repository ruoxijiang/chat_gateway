import { SELF, env } from "cloudflare:test";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { insertClient } from "@chat-gateway/core";
import { afterEach, describe, expect, it } from "vitest";

async function userSession(admin: boolean) {
  const id = crypto.randomUUID(), email = `${id}@example.test`, password = "correct horse battery staple", now = Date.now();
  await env.DB.prepare("INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, email, admin ? 1 : 0, await hashPassword(password), now, now).run();
  const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
  const csrf = crypto.randomUUID();
  return { id, email, cookie: `cg_session=${session.sessionId}; cg_csrf=${csrf}`, csrf };
}

describe("T14.3 private management routes", () => {
  afterEach(async () => {
    await env.DB.prepare("UPDATE users SET is_admin = 0 WHERE is_admin = 1").run();
  });
  it("derives viewer role server-side and requires admin + CSRF for user lifecycle mutation", async () => {
    const admin = await userSession(true);
    const ordinary = await userSession(false);
    const viewer = await SELF.fetch("https://example.com/_internal/ui/me", { headers: { cookie: ordinary.cookie } });
    expect(await viewer.json()).toEqual({ email: ordinary.email, isAdmin: false });
    expect((await SELF.fetch("https://example.com/_internal/ui/users", { method: "POST", headers: { cookie: ordinary.cookie, "content-type": "application/json", "x-csrf-token": ordinary.csrf }, body: JSON.stringify({ email: "nope@example.test", initialPassword: "password-123" }) })).status).toBe(403);
    expect((await SELF.fetch("https://example.com/_internal/ui/users", { method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json" }, body: JSON.stringify({ email: "nope@example.test", initialPassword: "password-123" }) })).status).toBe(400);
    const created = await SELF.fetch("https://example.com/_internal/ui/users", { method: "POST", headers: { cookie: admin.cookie, "content-type": "application/json", "x-csrf-token": admin.csrf }, body: JSON.stringify({ email: "managed@example.test", initialPassword: "password-123" }) });
    expect(created.status).toBe(201);
    const user = await created.json() as { id: string; email: string };
    expect(user.email).toBe("managed@example.test");
    expect(JSON.stringify(user)).not.toContain("password");
  });

  it("deactivation disconnects durable clients and requires a new pairing after reactivation", async () => {
    const admin = await userSession(true), target = await userSession(false), now = Date.now(), clientId = crypto.randomUUID();
    await insertClient(env.DB, { id: clientId, user_id: target.id, platform: "wechat", status: "disconnected", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
    const paired = await env.CLIENT_SESSION.getByName(clientId).beginPairing({ clientId, initiatedByUserId: target.id });
    expect(paired.ok).toBe(true);
    const deactivate = await SELF.fetch(`https://example.com/_internal/ui/users/${target.id}/deactivate`, { method: "POST", headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf } });
    expect(deactivate.status).toBe(204);
    expect(await env.DB.prepare("SELECT disabled FROM users WHERE id = ?").bind(target.id).first()).toEqual({ disabled: 1 });
    expect(await env.DB.prepare("SELECT status, credential_blob FROM clients WHERE id = ?").bind(clientId).first()).toEqual({ status: "disconnected", credential_blob: null });
    expect((await SELF.fetch(`https://example.com/_internal/ui/users/${target.id}/reactivate`, { method: "POST", headers: { cookie: admin.cookie, "x-csrf-token": admin.csrf } })).status).toBe(204);
  });
});
