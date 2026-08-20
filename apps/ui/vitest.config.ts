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
        miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
      };
    }),
  ],
});
