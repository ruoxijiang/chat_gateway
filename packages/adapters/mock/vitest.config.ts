import { defineConfig } from "vitest/config";

// L0 — pure, plain Node, no bindings (implementation-plan.md §3.1). MockAdapter
// has no real network transport; it is entirely in-memory scripted state.
export default defineConfig({
  test: {
    name: "adapter-mock:L0",
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/**/*.test.ts", "src/index.ts"],
      // plan §3.5: "85% [line coverage] for packages/adapters/*" — the floor
      // root vitest.config.ts's own comment flagged as not-yet-wired-up
      // pending the first adapter package (T2.8 review). This is that
      // package. autoUpdate mirrors packages/core/vitest.config.ts's own
      // ratchet-only-upward policy; T2.8's CI runs with
      // --coverage.thresholds.autoUpdate=false so CI only ever checks the
      // floor, never rewrites it.
      thresholds: {
        lines: 100,
        autoUpdate: true,
      },
    },
  },
});
