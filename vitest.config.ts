import { defineConfig } from "vitest/config";

// Aggregates every workspace project's own vitest config so `pnpm test`
// runs L0 + L1 in one command (T2.1 "Done when").
export default defineConfig({
  test: {
    projects: [
      "test",
      "packages/core",
      "packages/adapters/mock",
      "apps/api",
      "apps/mcp",
      "apps/ui",
      "contracts",
    ],
  },
});
