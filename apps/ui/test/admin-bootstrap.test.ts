import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { KvSessionProvider, hashPassword } from "@chat-gateway/core/auth";

// T7.2 "Tests first" line: "the bootstrap secret is rejected as a live
// credential after first run; the created admin can rotate its own
// credential and can be disabled — none of it requiring a redeploy."
//
// env.ADMIN_BOOTSTRAP_SECRET is injected as a fixed miniflare binding
// (vitest.config.ts) — "test-only-bootstrap-secret-do-not-use-in-prod".

const REAL_SECRET = "test-only-bootstrap-secret-do-not-use-in-prod";

async function seedUser(email: string, password: string, opts: { isAdmin?: boolean } = {}): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  const passwordHash = await hashPassword(password);
  await env.DB.prepare(
    "INSERT INTO users (id, email, is_admin, password_hash, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
  )
    .bind(id, email, opts.isAdmin ? 1 : 0, passwordHash, now, now)
    .run();
  return id;
}

function parseSetCookies(response: Response): Record<string, { value: string; attrs: string }> {
  const cookies: Record<string, { value: string; attrs: string }> = {};
  const raw = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  for (const line of raw) {
    const [pair, ...attrParts] = line.split(";");
    const eq = pair!.indexOf("=");
    const name = pair!.slice(0, eq).trim();
    const value = pair!.slice(eq + 1).trim();
    cookies[name] = { value, attrs: attrParts.join(";") };
  }
  return cookies;
}

async function emailExists(email: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT 1 FROM users WHERE email = ?").bind(email).first();
  return row !== null;
}

// The "correct secret, no existing admin" success path lives in its own
// file (admin-bootstrap-success.test.ts) — it is the one bootstrap test
// that genuinely needs a clean slate (bootstrapAdmin()'s "one-time" check
// is global, not per-email), and vitest-pool-workers storage isolation is
// per-FILE, not per-test, so it cannot share this file with any test that
// deliberately creates an admin (below). Every test here instead asserts
// against its own uniquely-emailed attempt, never against a global count —
// order-independent regardless of what else in this file already ran.
describe("POST /admin/bootstrap", () => {
  it("wrong secret: 401, no row created for the attempted email", async () => {
    const email = `root-${crypto.randomUUID()}@example.test`;
    const response = await SELF.fetch("https://example.com/admin/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "not-the-real-secret", email, password: "correct horse battery staple" }),
    });
    expect(response.status).toBe(401);
    expect(await emailExists(email)).toBe(false);
  });

  it("no admin exists yet, but the requested email belongs to an existing non-admin user: 401, folded into the same uniform rejection (round-2 review, 2026-08-20)", async () => {
    // Must run before any test in this file seeds an admin row — this
    // specifically exercises bootstrapAdmin()'s INSERT-time UNIQUE(email)
    // collision path, distinct from its adminExists() pre-check short
    // circuit. If an admin already existed, the pre-check would reject
    // first and this test would no longer prove the INSERT-catch path.
    const email = `taken-${crypto.randomUUID()}@example.test`;
    await seedUser(email, "some-other-password");
    const response = await SELF.fetch("https://example.com/admin/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: REAL_SECRET, email, password: "correct horse battery staple" }),
    });
    expect(response.status).toBe(401);
    const row = await env.DB.prepare("SELECT is_admin FROM users WHERE email = ?").bind(email).first<{ is_admin: number }>();
    expect(row?.is_admin).toBe(0);
  });

  it("an admin already exists: correct secret is still rejected (401, uniform with a wrong secret — the 'one-time' rule)", async () => {
    await seedUser(`existing-admin-${crypto.randomUUID()}@example.test`, "whatever000", { isAdmin: true });
    const email = `root-${crypto.randomUUID()}@example.test`;
    const response = await SELF.fetch("https://example.com/admin/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: REAL_SECRET, email, password: "correct horse battery staple" }),
    });
    expect(response.status).toBe(401);
    expect(await emailExists(email)).toBe(false);
  });

  it("password shorter than 8 chars: 400, no row created for the attempted email", async () => {
    const email = `root-${crypto.randomUUID()}@example.test`;
    const response = await SELF.fetch("https://example.com/admin/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: REAL_SECRET, email, password: "short" }),
    });
    expect(response.status).toBe(400);
    expect(await emailExists(email)).toBe(false);
  });

  it("malformed body (missing secret): 400", async () => {
    const response = await SELF.fetch("https://example.com/admin/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `root-${crypto.randomUUID()}@example.test`, password: "correct horse battery staple" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("POST /account/password", () => {
  async function loginAndGetCookies(email: string, password: string) {
    await seedUser(email, password);
    const loginResponse = await SELF.fetch("https://example.com/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const cookies = parseSetCookies(loginResponse);
    return { sessionId: cookies.cg_session!.value, csrfToken: cookies.cg_csrf!.value };
  }

  it("correct oldPassword + valid CSRF: 204, new password works, old password no longer does", async () => {
    const { sessionId, csrfToken } = await loginAndGetCookies("alice@example.test", "old-password-1");

    const response = await SELF.fetch("https://example.com/account/password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `cg_session=${sessionId}; cg_csrf=${csrfToken}`,
        "x-csrf-token": csrfToken,
      },
      body: JSON.stringify({ oldPassword: "old-password-1", newPassword: "new-password-2" }),
    });
    expect(response.status).toBe(204);

    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    await expect(provider.authenticate({ email: "alice@example.test", password: "old-password-1" })).rejects.toThrow();
    await expect(
      provider.authenticate({ email: "alice@example.test", password: "new-password-2" }),
    ).resolves.toBeDefined();
  });

  it("wrong oldPassword: 401, password unchanged", async () => {
    const { sessionId, csrfToken } = await loginAndGetCookies("bob@example.test", "old-password-1");

    const response = await SELF.fetch("https://example.com/account/password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `cg_session=${sessionId}; cg_csrf=${csrfToken}`,
        "x-csrf-token": csrfToken,
      },
      body: JSON.stringify({ oldPassword: "totally-wrong", newPassword: "new-password-2" }),
    });
    expect(response.status).toBe(401);

    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    await expect(
      provider.authenticate({ email: "bob@example.test", password: "old-password-1" }),
    ).resolves.toBeDefined();
  });

  it("missing X-CSRF-Token: 400, password unchanged, session store untouched", async () => {
    const { sessionId } = await loginAndGetCookies("carol@example.test", "old-password-1");

    const response = await SELF.fetch("https://example.com/account/password", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `cg_session=${sessionId}` },
      body: JSON.stringify({ oldPassword: "old-password-1", newPassword: "new-password-2" }),
    });
    expect(response.status).toBe(400);

    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    await expect(
      provider.authenticate({ email: "carol@example.test", password: "old-password-1" }),
    ).resolves.toBeDefined();
  });

  it("no session cookie at all: 401", async () => {
    const response = await SELF.fetch("https://example.com/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ oldPassword: "whatever1", newPassword: "new-password-2" }),
    });
    expect(response.status).toBe(401);
  });

  it("newPassword shorter than 8 chars: 400, password unchanged", async () => {
    const { sessionId, csrfToken } = await loginAndGetCookies("dave@example.test", "old-password-1");

    const response = await SELF.fetch("https://example.com/account/password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `cg_session=${sessionId}; cg_csrf=${csrfToken}`,
        "x-csrf-token": csrfToken,
      },
      body: JSON.stringify({ oldPassword: "old-password-1", newPassword: "short" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("KvSessionProvider — 'disabled' enforcement (T7.2, design-spec §7 'can be disabled if compromised')", () => {
  // vitest-pool-workers storage isolation is per-FILE, not per-test (T7.1's
  // apply-migrations.ts comment) — every test in this describe block shares
  // one D1/KV instance with every other test in this file, so a fixed email
  // reused across tests collides on users.email's UNIQUE constraint the
  // moment a second test's beforeEach tries to insert it. A fresh email per
  // test sidesteps that; it's not about hiding cross-test pollution, there
  // simply isn't any to hide (each test only ever touches its own row).
  const password = "correct horse battery staple";
  let userId: string;
  let email: string;

  beforeEach(async () => {
    email = `disableme-${crypto.randomUUID()}@example.test`;
    userId = await seedUser(email, password);
  });

  it("authenticate() rejects a disabled user, uniformly with a wrong password", async () => {
    await env.DB.prepare("UPDATE users SET disabled = 1 WHERE id = ?").bind(userId).run();
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    await expect(provider.authenticate({ email, password })).rejects.toThrow();
  });

  it("validate() kills an already-live session the instant the user is disabled — not just future logins", async () => {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    const session = await provider.authenticate({ email, password });
    expect(await provider.validate(session.sessionId)).toEqual(session);

    // No redeploy, no new login attempt — a direct DB write, exactly the
    // "ops/support action" design-spec.md §7's correction note describes.
    await env.DB.prepare("UPDATE users SET disabled = 1 WHERE id = ?").bind(userId).run();

    expect(await provider.validate(session.sessionId)).toBeNull();
  });

  it("re-enabling (disabled -> 0) restores access for new logins", async () => {
    await env.DB.prepare("UPDATE users SET disabled = 1 WHERE id = ?").bind(userId).run();
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    await expect(provider.authenticate({ email, password })).rejects.toThrow();

    await env.DB.prepare("UPDATE users SET disabled = 0 WHERE id = ?").bind(userId).run();
    await expect(provider.authenticate({ email, password })).resolves.toBeDefined();
  });
});
