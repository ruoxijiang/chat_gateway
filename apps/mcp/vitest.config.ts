import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// L1 — workerd/Miniflare (implementation-plan.md §3.1).
export default defineConfig({
  test: {
    name: "mcp:L1",
  },
  plugins: [
    cloudflareTest(() => ({
      wrangler: { configPath: "./wrangler.jsonc", environment: "dev" },
      miniflare: {
        bindings: {
          MCP_ALLOWED_HOSTNAMES: "example.com",
          MCP_ALLOWED_ORIGIN_HOSTNAMES: "console.example.test",
        },
      },
    })),
  ],
});
