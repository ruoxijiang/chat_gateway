import { defineConfig } from "vitest/config";

// L0 — pure, plain Node, no bindings (implementation-plan.md §3.1).
export default defineConfig({
  test: {
    name: "core:L0",
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
