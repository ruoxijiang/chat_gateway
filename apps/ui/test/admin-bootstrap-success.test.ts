import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// The one bootstrap test that needs a genuinely clean slate: bootstrapAdmin()'s
// "one-time" check (adminExists()) is global, not scoped per-email, so this
// test cannot share a file (vitest-pool-workers storage isolation is
// per-FILE, not per-test) with anything in admin-bootstrap.test.ts that
// deliberately creates an admin row to test the "already exists" rejection
// path. Kept to a single test on purpose — everything else about
// /admin/bootstrap lives in admin-bootstrap.test.ts.

const REAL_SECRET = "test-only-bootstrap-secret-do-not-use-in-prod";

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

describe("POST /admin/bootstrap (clean-slate success path)", () => {
  it("correct secret, no existing admin: creates the admin, returns 204 with session+csrf cookies", async () => {
    const response = await SELF.fetch("https://example.com/admin/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: REAL_SECRET, email: "root@example.test", password: "correct horse battery staple" }),
    });

    expect(response.status).toBe(204);
    const cookies = parseSetCookies(response);
    expect(cookies.cg_session).toBeDefined();
    expect(cookies.cg_csrf).toBeDefined();

    const row = await env.DB.prepare("SELECT is_admin, disabled FROM users WHERE email = ?")
      .bind("root@example.test")
      .first<{ is_admin: number; disabled: number }>();
    expect(row).toEqual({ is_admin: 1, disabled: 0 });
  });
});
