import { defineConfig } from "vitest/config";

// L0 — pure, plain Node, no bindings (implementation-plan.md §3.1). Every
// IlinkTransport method takes an injected fetchImpl (never a real `fetch`
// call in tests) — see src/ilink-transport.test.ts's fixture-replay suite,
// which drives it against S0.2's recorded corpus. The "survives a
// simulated DO restart" requirement (T5.1's Tests-first line) is modeled
// by loading an owning-DO credential store into a fresh transport instance.
// The concrete encrypted D1 implementation lands with the pairing driver in
// T5.2; this transport only knows the deliberately narrow store seam.
export default defineConfig({
  test: {
    name: "adapter-wechat:L0",
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**"],
      exclude: ["src/**/*.test.ts", "src/index.ts", "src/test-fixtures.ts"],
      // plan §3.5: 85% line-coverage floor for packages/adapters/*,
      // ratcheting upward only (matches adapter-mock's own threshold
      // convention).
      thresholds: {
        lines: 100,
        autoUpdate: true,
      },
    },
  },
});
