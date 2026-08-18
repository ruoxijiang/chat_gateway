import { defineConfig } from "vitest/config";

// L0 — pure, plain Node, no bindings (implementation-plan.md §3.1).
export default defineConfig({
  test: {
    name: "core:L0",
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**"],
      // src/index.ts: a pure re-export barrel, nothing to cover.
      // src/db, src/do: exercised for real, but only via apps/api's L1
      // (workerd) tests — @vitest/coverage-v8 cannot instrument inside
      // workerd (Node's inspector Session API isn't implemented there;
      // confirmed empirically during T2.8, not assumed). Their correctness
      // is verified by apps/api's own passing test count
      // (db-constraints.test.ts, db-foreign-keys.test.ts), not this metric.
      exclude: ["src/**/*.test.ts", "src/index.ts", "src/db/**", "src/do/**"],
      // plan §3.5: "line coverage below 90% in packages/core... ratcheting
      // upward only." autoUpdate is Vitest's own native mechanism for
      // exactly that — bumps this number up in this file when real coverage
      // exceeds it, never down; T2.8's CI pipeline runs with
      // --coverage.thresholds.autoUpdate=false so CI only ever *checks*
      // the floor, never silently rewrites this file — ratcheting the
      // number up is a deliberate local/reviewed action, not a side effect
      // of a CI run.
      thresholds: {
        lines: 98.95,
        autoUpdate: true,
      },
    },
  },
});

// plan §3.5's 85% floor for packages/adapters/* is wired up in
// packages/adapters/mock/vitest.config.ts (T3.1 — the first adapter
// package), following this file's own coverage.thresholds shape.
