import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { randomUUID } from "node:crypto";
import { defineConfig } from "vitest/config";

// Generated per Vitest process. It is never committed, emitted in a Worker
// configuration, or available to a deployed Worker.
const testAuthSecret = randomUUID();

// L1 — workerd/Miniflare (implementation-plan.md §3.1).
export default defineConfig({
  define: { __CHAT_GATEWAY_TEST_AUTH_SECRET__: JSON.stringify(testAuthSecret) },
  test: {
    name: "api:L1",
    setupFiles: ["./test/apply-migrations.ts"],
  },
  plugins: [
    cloudflareTest(async () => {
      // T2.4: read migrations/0001_init.sql (real path, not just a copy of
      // wrangler.jsonc's migrations_dir — that field only matters for real
      // `wrangler d1 migrations apply` deploys, vitest-pool-workers needs its
      // own explicit read+apply per the Workers Vitest integration's D1
      // recipe) and expose them as a test-only binding a setup file applies.
      const migrations = await readD1Migrations(
        new URL("../../migrations", import.meta.url).pathname,
      );
      return {
        // No top-level bindings (every environment is named and explicit —
        // see wrangler.jsonc's header comment); tests run against dev.
        wrangler: { configPath: "./wrangler.jsonc", environment: "dev" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Same operator-provided value as production's UI_ORIGIN binding.
            // Needed by T6.1 lifecycle links and T7.3's login hand-off.
            UI_ORIGIN: "https://chat-gateway-ui.example.test",
            TEST_AUTH_MODE: "1",
            TEST_AUTH_SECRET: testAuthSecret,
          },
        },
      };
    }),
  ],
});
