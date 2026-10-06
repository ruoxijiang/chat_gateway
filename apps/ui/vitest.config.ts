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
          // JSON 401, rather than a router-placeholder 501. T10.1 adds the
          // session-owned C1.2-shaped client list; neither response boots a
          // second API Worker, so UI rendering tests stay fixture-driven.
          serviceBindings: {
            API: async (request: Request) => {
              if (new URL(request.url).pathname === "/_internal/ui/clients" && request.headers.get("cookie") === "cg_session=fixture-session") {
                return Response.json({
                  data: [{
                    id: "b1c1f2f1-2e3a-4a0d-a6cb-9e4ebd0d45d4", user_id: "2a61cdf7-3575-4d51-b503-a3fa1feb73a0", platform: "wechat", status: "connected", label: "Fixture WeChat",
                    ilink_bot_id: null, ilink_user_id: null, allow_from: [], last_successful_poll_at: 1_775_680_000_000, consecutive_failures: 0, last_error_code: null,
                    health_updated_at: 1_775_680_010_000, poll_tier: "idle", capabilities: { roster: false, history: false, typing: true }, pairing_session_id: null,
                    created_at: 1_775_670_000_000, updated_at: 1_775_680_010_000,
                  }], has_more: false, next_cursor: null,
                });
              }
              return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
            },
          },
        },
      };
    }),
  ],
});
