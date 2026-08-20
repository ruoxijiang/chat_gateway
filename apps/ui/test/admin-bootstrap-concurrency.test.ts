import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// T7.2 round-1 review: bootstrapAdmin()'s adminExists()-then-INSERT check
// is TOCTOU-racy on its own — two concurrent correct-secret calls can both
// observe "no admin yet" before either INSERT commits. The actual
// enforcement is contracts/schema.sql's idx_users_single_admin (a partial
// unique index on is_admin=1); this test proves it holds under real
// concurrency, not just that the code reads correctly. Own file: needs a
// clean slate, same reason admin-bootstrap-success.test.ts does.

const REAL_SECRET = "test-only-bootstrap-secret-do-not-use-in-prod";

describe("POST /admin/bootstrap concurrency", () => {
  it("two concurrent correct-secret bootstrap attempts: exactly one succeeds, exactly one admin row exists", async () => {
    const bootstrap = (email: string) =>
      SELF.fetch("https://example.com/admin/bootstrap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: REAL_SECRET, email, password: "correct horse battery staple" }),
      });

    const [a, b] = await Promise.all([bootstrap("racer-a@example.test"), bootstrap("racer-b@example.test")]);
    const statuses = [a.status, b.status].sort();
    // One wins (204), one loses — either to the adminExists() pre-check or
    // to the unique index, both folded into the same uniform 401.
    expect(statuses).toEqual([204, 401]);

    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE is_admin = 1").first<{ n: number }>();
    expect(row!.n).toBe(1);
  });
});
