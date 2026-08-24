import { SELF, env } from "cloudflare:test";
import { hashPassword, KvSessionProvider } from "@chat-gateway/core/auth";
import { describe, expect, it } from "vitest";
import { WECHAT_PAIRING_DISCLOSURE_KEY, WECHAT_PAIRING_DISCLOSURE_VERSION } from "../src/pairing-disclosure.js";

async function sessionFor(email: string): Promise<{ userId: string; sessionId: string; csrf: string }> {
  const userId = crypto.randomUUID();
  const password = "correct horse battery staple";
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)",
  ).bind(userId, email, await hashPassword(password), now, now).run();
  const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password });
  return { userId, sessionId: session.sessionId, csrf: crypto.randomUUID() };
}

describe("T10.3 pairing risk disclosure", () => {
  it("persists the displayed version and permits pairing only after the owner acknowledges it", async () => {
    const owner = await sessionFor(`disclosure-${crypto.randomUUID()}@example.test`);
    const cookie = { cookie: `cg_session=${owner.sessionId}; cg_csrf=${owner.csrf}`, "x-csrf-token": owner.csrf, "content-type": "application/json" };

    expect((await SELF.fetch("https://example.com/_internal/ui/disclosures/wechat-pairing-risk", {
      method: "POST", headers: { cookie: `cg_session=${owner.sessionId}`, "content-type": "application/json" },
      body: JSON.stringify({ acknowledged: true, text_version: WECHAT_PAIRING_DISCLOSURE_VERSION }),
    })).status).toBe(400);

    const denied = await SELF.fetch("https://example.com/_internal/ui/clients", {
      method: "POST", headers: cookie, body: JSON.stringify({ platform: "wechat", label: "Personal WeChat" }),
    });
    expect(denied.status).toBe(400);

    const acknowledged = await SELF.fetch("https://example.com/_internal/ui/disclosures/wechat-pairing-risk", {
      method: "POST", headers: cookie,
      body: JSON.stringify({ acknowledged: true, text_version: WECHAT_PAIRING_DISCLOSURE_VERSION }),
    });
    expect(acknowledged.status).toBe(200);
    const persisted = await env.DB.prepare(
      "SELECT disclosure_key, text_version FROM user_disclosure_acks WHERE user_id = ?",
    ).bind(owner.userId).first<{ disclosure_key: string; text_version: string }>();
    expect(persisted).toEqual({ disclosure_key: WECHAT_PAIRING_DISCLOSURE_KEY, text_version: WECHAT_PAIRING_DISCLOSURE_VERSION });

    const created = await SELF.fetch("https://example.com/_internal/ui/clients", {
      method: "POST", headers: cookie, body: JSON.stringify({ platform: "wechat", label: "Personal WeChat" }),
    });
    expect(created.status).toBe(201);
    const client = await created.json() as { id: string; user_id: string; status: string; label: string; pairing_session_id: string };
    expect(client).toMatchObject({ user_id: owner.userId, status: "pairing", label: "Personal WeChat" });

    const verified = await SELF.fetch(`https://example.com/_internal/ui/clients/${client.id}/verify-code`, {
      method: "POST", headers: cookie,
      body: JSON.stringify({ code: "123456", pairing_session_id: client.pairing_session_id }),
    });
    expect(verified.status).toBe(202);

    // The mock adapter completes immediately after its verification code.
    // Yield a few event-loop turns so the DO's independent pairing consumer
    // records the terminal event before the new pairing attempt starts.
    const stub = env.CLIENT_SESSION.getByName(client.id);
    let health = await stub.getHealth({ clientId: client.id });
    for (let tries = 0; tries < 20; tries++) {
      if (health.ok && health.health.status === "connected" && health.health.pairingSessionId === null) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
      health = await stub.getHealth({ clientId: client.id });
    }
    expect(health).toMatchObject({ ok: true, health: { status: "connected", pairingSessionId: null } });

    const repaired = await SELF.fetch(`https://example.com/_internal/ui/clients/${client.id}/re-pair`, {
      method: "POST", headers: cookie, body: "{}",
    });
    expect(repaired.status).toBe(201);
    const repairedBody = await repaired.json() as { id: string; status: string; pairing_session_id: string };
    expect(repairedBody).toMatchObject({ id: client.id, status: "pairing" });
    expect(repaired.headers.get("Location")).toBe(`/v1/clients/${client.id}/pairing/events?pairing_session_id=${encodeURIComponent(repairedBody.pairing_session_id)}`);
  });
});
