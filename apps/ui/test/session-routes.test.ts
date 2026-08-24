import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { KvSessionProvider, hashPassword } from "@chat-gateway/core/auth";
import { OidcSessionStub } from "@chat-gateway/contracts/session-provider-stub";

// T7.1 "Tests first" line: login/logout/rotation; CSRF rejection; cookie
// flags; and a second SessionProvider implementation written in tests to
// prove the seam holds with no change outside the module.
//
// Route-level tests (/login, /logout) drive the real Worker via SELF.fetch
// against real env.SESSIONS/env.DB (Miniflare, T7.1's vitest.config.ts).
// KvSessionProvider-level tests exercise rotate()/invalidate() directly —
// there is no REST route for rotation yet (that's T7.5/decideConsent's
// job), so the provider is the only place T7.1's "rotation" acceptance
// criterion can be proven today.

async function seedUser(email: string, password: string): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  const passwordHash = await hashPassword(password);
  await env.DB.prepare(
    "INSERT INTO users (id, email, is_admin, password_hash, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)",
  )
    .bind(id, email, passwordHash, now, now)
    .run();
  return id;
}

function parseSetCookies(response: Response): Record<string, { value: string; attrs: string }> {
  const cookies: Record<string, { value: string; attrs: string }> = {};
  // Response.headers collapses multi-value Set-Cookie in most runtimes, but
  // Miniflare's fetch preserves them via getSetCookie() (Fetch spec).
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

describe("POST /login", () => {
  it("valid credentials return 204 and set cg_session (HttpOnly) + cg_csrf (not HttpOnly)", async () => {
    await seedUser("alice@example.test", "correct horse battery staple");

    const response = await SELF.fetch("https://example.com/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "alice@example.test", password: "correct horse battery staple" }),
    });

    expect(response.status).toBe(204);
    const cookies = parseSetCookies(response);
    expect(cookies.cg_session).toBeDefined();
    expect(cookies.cg_session!.attrs).toMatch(/HttpOnly/);
    expect(cookies.cg_session!.attrs).toMatch(/Secure/);
    expect(cookies.cg_session!.attrs).toMatch(/SameSite=Lax/);
    expect(cookies.cg_session!.attrs).toMatch(/Path=\//);

    expect(cookies.cg_csrf).toBeDefined();
    expect(cookies.cg_csrf!.attrs).not.toMatch(/HttpOnly/);
    expect(cookies.cg_csrf!.attrs).toMatch(/Secure/);
    expect(cookies.cg_csrf!.attrs).toMatch(/SameSite=Lax/);
  });

  it("wrong password returns 401, sets no cookies", async () => {
    await seedUser("bob@example.test", "correct horse battery staple");

    const response = await SELF.fetch("https://example.com/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "bob@example.test", password: "wrong" }),
    });

    expect(response.status).toBe(401);
    expect(parseSetCookies(response)).toEqual({});
  });

  it("unknown email returns 401 — same status as wrong password (uniform rejection)", async () => {
    const response = await SELF.fetch("https://example.com/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "nobody@example.test", password: "whatever" }),
    });

    expect(response.status).toBe(401);
  });

  it("malformed body (missing password) returns 400, not 500", async () => {
    const response = await SELF.fetch("https://example.com/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "alice@example.test" }),
    });
    expect(response.status).toBe(400);
  });
});

describe("GET /login", () => {
  it("returns the static app shell through the worker-first login route", async () => {
    const response = await SELF.fetch("https://example.com/login?return_to=%2Fconsent%3Fconsent_id%3Do", { redirect: "manual" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    await expect(response.text()).resolves.toContain('src="/app.js"');
  });
});

describe("GET /consent", () => {
  it("sends an unauthenticated browser through login with a fixed local continuation", async () => {
    const response = await SELF.fetch("https://example.com/consent?consent_id=opaque-consent-id", {
      redirect: "manual",
      headers: { accept: "text/html" },
    });
    expect(response.status).toBe(302);
    const login = new URL(response.headers.get("location")!);
    expect(login.origin).toBe("https://example.com");
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("return_to")).toBe("/consent?consent_id=opaque-consent-id");
  });

  it("preserves the documented JSON 401 for an unauthenticated scripted consent request", async () => {
    const response = await SELF.fetch("https://example.com/consent?consent_id=opaque-consent-id", {
      redirect: "manual",
      headers: { accept: "application/json" },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    await expect(response.json()).resolves.toMatchObject({ error: { code: "unauthenticated" } });
  });

  it("returns the consent screen shell for a live session instead of raw JSON", async () => {
    const email = `consent-${crypto.randomUUID()}@example.test`;
    await seedUser(email, "correct horse battery staple");
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password: "correct horse battery staple" });
    const response = await SELF.fetch("https://example.com/consent?consent_id=opaque-consent-id", {
      redirect: "manual",
      headers: { cookie: `cg_session=${session.sessionId}`, accept: "text/html" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.text()).resolves.toContain('src="/app.js"');
  });

  it("rejects a consent decision with a session cookie but no CSRF proof before proxying", async () => {
    const email = `consent-csrf-${crypto.randomUUID()}@example.test`;
    await seedUser(email, "correct horse battery staple");
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email, password: "correct horse battery staple" });
    const response = await SELF.fetch("https://example.com/consent", {
      method: "POST",
      headers: { cookie: `cg_session=${session.sessionId}`, "content-type": "application/json" },
      body: JSON.stringify({ consent_id: "opaque-consent-id", approved: false }),
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "invalid_request" } });
  });
});

describe("POST /logout", () => {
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

  it("valid session + matching CSRF header returns 204, invalidates the session, and expires both cookies", async () => {
    const { sessionId, csrfToken } = await loginAndGetCookies("carol@example.test", "hunter2xxxxxxxx");

    const response = await SELF.fetch("https://example.com/logout", {
      method: "POST",
      headers: {
        cookie: `cg_session=${sessionId}; cg_csrf=${csrfToken}`,
        "x-csrf-token": csrfToken,
      },
    });

    expect(response.status).toBe(204);
    const cookies = parseSetCookies(response);
    expect(cookies.cg_session!.attrs).toMatch(/Max-Age=0/);
    expect(cookies.cg_csrf!.attrs).toMatch(/Max-Age=0/);

    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    expect(await provider.validate(sessionId)).toBeNull();
  });

  it("missing X-CSRF-Token header returns 400 and does not invalidate the session", async () => {
    const { sessionId, csrfToken } = await loginAndGetCookies("dave@example.test", "hunter2xxxxxxxx");

    const response = await SELF.fetch("https://example.com/logout", {
      method: "POST",
      headers: { cookie: `cg_session=${sessionId}; cg_csrf=${csrfToken}` },
    });

    expect(response.status).toBe(400);
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    expect(await provider.validate(sessionId)).not.toBeNull();
  });

  it("mismatched X-CSRF-Token header returns 400 and does not invalidate the session", async () => {
    const { sessionId, csrfToken } = await loginAndGetCookies("erin@example.test", "hunter2xxxxxxxx");

    const response = await SELF.fetch("https://example.com/logout", {
      method: "POST",
      headers: {
        cookie: `cg_session=${sessionId}; cg_csrf=${csrfToken}`,
        "x-csrf-token": "not-the-real-token",
      },
    });

    expect(response.status).toBe(400);
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    expect(await provider.validate(sessionId)).not.toBeNull();
  });

  it("no session cookie present returns 204 (idempotent) without requiring a CSRF header", async () => {
    const response = await SELF.fetch("https://example.com/logout", { method: "POST" });
    expect(response.status).toBe(204);
  });

  it("a malformed percent-encoded cookie value does not 500 (round-3 review: decodeURIComponent can throw)", async () => {
    const response = await SELF.fetch("https://example.com/logout", {
      method: "POST",
      headers: { cookie: "cg_csrf=%zz; cg_session=%zz" },
    });
    // Undecodable cookie values are treated as absent — same as no cookie
    // at all, so this is the idempotent no-session 204, not a 500.
    expect(response.status).toBe(204);
  });
});

describe("KvSessionProvider — direct provider tests (rotation, no REST route yet)", () => {
  let userId: string;

  beforeEach(async () => {
    userId = await seedUser(`user-${crypto.randomUUID()}@example.test`, "correct horse battery staple");
  });

  it("authenticate() with valid credentials mints a Session for the right user", async () => {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    const row = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
    const session = await provider.authenticate({ email: row!.email, password: "correct horse battery staple" });
    expect(session.userId).toBe(userId);
  });

  it("validate() round-trips a freshly minted session, returns null for unknown ids", async () => {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    const row = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
    const session = await provider.authenticate({ email: row!.email, password: "correct horse battery staple" });

    expect(await provider.validate(session.sessionId)).toEqual(session);
    expect(await provider.validate("never-issued-session-id")).toBeNull();
  });

  it("invalidates every existing session when its persisted session version changes", async () => {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    const row = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
    const first = await provider.authenticate({ email: row!.email, password: "correct horse battery staple" });
    const second = await provider.authenticate({ email: row!.email, password: "correct horse battery staple" });

    await env.DB.prepare("UPDATE users SET session_version = session_version + 1 WHERE id = ?").bind(userId).run();

    expect(await provider.validate(first.sessionId)).toBeNull();
    expect(await provider.validate(second.sessionId)).toBeNull();
  });

  it("rotate() issues a fresh sessionId for the same user and invalidates the old one", async () => {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    const row = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
    const original = await provider.authenticate({ email: row!.email, password: "correct horse battery staple" });

    const rotated = await provider.rotate(original.sessionId);
    expect(rotated.userId).toBe(original.userId);
    expect(rotated.sessionId).not.toBe(original.sessionId);
    expect(await provider.validate(original.sessionId)).toBeNull();
    expect(await provider.validate(rotated.sessionId)).toEqual(rotated);
  });

  it("rotate() rejects for a sessionId that does not resolve to a live session", async () => {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    await expect(provider.rotate("never-issued-session-id")).rejects.toThrow();
  });

  it("invalidate() is idempotent", async () => {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    const row = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(userId).first<{ email: string }>();
    const session = await provider.authenticate({ email: row!.email, password: "correct horse battery staple" });

    await expect(provider.invalidate(session.sessionId)).resolves.toBeUndefined();
    await expect(provider.invalidate(session.sessionId)).resolves.toBeUndefined();
    await expect(provider.invalidate("never-issued-session-id")).resolves.toBeUndefined();
  });
});

describe("C1.4 seam proof — KvSessionProvider (real) vs. OidcSessionStub (second implementation)", () => {
  // Mirrors contracts/auth.session-provider.test.ts's shared-body pattern,
  // but this time proves it against the REAL implementation (KV+D1+scrypt),
  // not two stubs — T7.1's own "Tests first" obligation, closed here.
  it("both implementations' Session objects share the exact same field set", async () => {
    const kvProvider = new KvSessionProvider(env.SESSIONS, env.DB);
    const email = `frank-${crypto.randomUUID()}@example.test`;
    await seedUser(email, "correct horse battery staple");
    const kvSession = await kvProvider.authenticate({ email, password: "correct horse battery staple" });

    const oidcProvider = new OidcSessionStub();
    const code = oidcProvider.issueAuthorizationCode("user-grace");
    const oidcSession = await oidcProvider.authenticate({ authorizationCode: code });

    expect(Object.keys(kvSession).sort()).toEqual(Object.keys(oidcSession).sort());
  });

  it("validate()/rotate()/invalidate() behave identically downstream of authenticate(), for both", async () => {
    const kvProvider = new KvSessionProvider(env.SESSIONS, env.DB);
    const email = `grace-${crypto.randomUUID()}@example.test`;
    await seedUser(email, "correct horse battery staple");

    const oidcProvider = new OidcSessionStub();
    const code = oidcProvider.issueAuthorizationCode("user-henry");

    for (const [provider, session] of [
      [kvProvider, await kvProvider.authenticate({ email, password: "correct horse battery staple" })],
      [oidcProvider, await oidcProvider.authenticate({ authorizationCode: code })],
    ] as const) {
      const rotated = await provider.rotate(session.sessionId);
      expect(await provider.validate(session.sessionId)).toBeNull();
      expect(await provider.validate(rotated.sessionId)).toEqual(rotated);
      await provider.invalidate(rotated.sessionId);
      expect(await provider.validate(rotated.sessionId)).toBeNull();
    }
  });
});
