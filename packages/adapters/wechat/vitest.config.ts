import { defineConfig } from "vitest/config";

// L0 — pure, plain Node, no bindings (implementation-plan.md §3.1). Every
// IlinkTransport method takes an injected fetchImpl (never a real `fetch`
// call in tests) — see src/ilink-transport.test.ts's fixture-replay suite,
// which drives it against S0.2's recorded corpus. The "survives a
// simulated DO restart" requirement (T5.1's Tests-first line) is satisfied
// at this same L0 tier: IlinkTransport is deliberately constructible from
// nothing but plain config (see its own file header for why), so
// "restart" is legitimately just "construct a fresh instance from
// whatever the caller last persisted" — no real DurableObjectStorage is
// needed to prove that seam works. Real DO-storage wiring (persisting
// clients.base_url) is a later task's concern (whichever task plugs this
// transport into ClientSessionDO), not this package's.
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
