import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// L1 — workerd/Miniflare (implementation-plan.md §3.1).
export default defineConfig({
  test: {
    name: "ui:L1",
    setupFiles: ["./test/apply-migrations.ts"],
  },
  plugins: [
    cloudflareTest(async () => {
      // T7.1: same real-migrations-directory recipe as apps/api/vitest.config.ts
      // — needed now that this Worker binds DB too (SessionProvider reads
      // users.password_hash, C1.1).
      const migrations = await readD1Migrations(new URL("../../migrations", import.meta.url).pathname);
      return {
        wrangler: { configPath: "./wrangler.jsonc", environment: "dev" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // T7.2: real deployments get this from `wrangler secret put`
            // (never committed, CLAUDE.md §6); tests get a fixed value so
            // apps/ui/test/*.test.ts can construct valid bootstrap requests
            // without reading a real secret.
            ADMIN_BOOTSTRAP_SECRET: "test-only-bootstrap-secret-do-not-use-in-prod",
          },
          // Local tests do not boot a second API Worker. Model the one
          // browser-visible contract the UI route depends on: forwarding a
          // missing session to the API consent boundary returns its normal
          // JSON 401, rather than a router-placeholder 501. Exact forwarded
          // request shape is exercised separately with an explicit fake.
          serviceBindings: {
            API: async () => Response.json({ error: { code: "unauthenticated" } }, { status: 401 }),
          },
        },
      };
    }),
  ],
});
