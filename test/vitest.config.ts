import { defineConfig } from "vitest/config";

// L0 — pure, plain Node (implementation-plan.md §3.1). Repo-wide checks that
// don't belong to any single workspace package.
export default defineConfig({
  test: {
    name: "root:L0",
    root: import.meta.dirname,
    environment: "node",
    include: ["*.test.ts"],
  },
});
