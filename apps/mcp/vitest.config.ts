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
          OAUTH_AUTHORIZATION_SERVER: "https://api.example.com",
          MCP_RESOURCE_URI: "https://example.com",
        },
        // Deployment uses the real API Worker service binding from
        // wrangler.jsonc. Miniflare cannot resolve that deployed Worker by
        // name, so this local service seam provides the same Fetcher shape.
        serviceBindings: {
          API: async (request: Request) => {
            const url = new URL(request.url);
            if (request.headers.get("authorization") === "Bearer opaque-token" && request.method === "GET" && url.pathname === "/v1/clients") {
              return Response.json({ data: [], next_cursor: null, has_more: false });
            }
            return Response.json({ error: { code: "unauthenticated" } }, { status: 401 });
          },
        },
      },
    })),
  ],
});
