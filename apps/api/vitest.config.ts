import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// L1 — workerd/Miniflare (implementation-plan.md §3.1).
export default defineConfig({
  test: {
    name: "api:L1",
  },
  plugins: [
    cloudflareTest({
      // No top-level bindings (every environment is named and explicit —
      // see wrangler.jsonc's header comment); tests run against dev.
      wrangler: { configPath: "./wrangler.jsonc", environment: "dev" },
    }),
  ],
});
