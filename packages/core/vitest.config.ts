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
      // src/db/**: every function takes a D1Database and is a thin SQL
      // wrapper, exercised for real only via apps/api's L1 (workerd) tests
      // — @vitest/coverage-v8 cannot instrument inside workerd (Node's
      // inspector Session API isn't implemented there; confirmed
      // empirically during T2.8, not assumed). Verified by apps/api's own
      // passing test count (db-constraints.test.ts, db-foreign-keys.test.ts),
      // not this metric.
      // src/do/client-session-do.ts specifically (not the whole src/do/**
      // directory, narrowed in T3.2 once that directory grew beyond the
      // placeholder DO class): imports cloudflare:workers' DurableObject
      // and D1Database-typed env, so it has the same workerd-only
      // instrumentation gap — verified by apps/api/test/client-session-do.test.ts's
      // own passing count instead. health-throttle.ts and
      // pairing-registry.ts, also under src/do/, need neither and are
      // genuinely L0-covered here.
      // src/auth/kv-session-provider.ts (T7.1) and src/auth/admin-bootstrap.ts
      // (T7.2): same workerd-only instrumentation gap as src/db/**/src/do/
      // client-session-do.ts above — both are thin D1Database/KVNamespace
      // wrappers, exercised for real via apps/ui's L1 (workerd) tests
      // instead. src/auth/scrypt.ts has no binding dependency and stays
      // L0-covered here.
      exclude: [
        "src/**/*.test.ts",
        "src/index.ts",
        "src/db/**",
        "src/do/client-session-do.ts",
        "src/auth/kv-session-provider.ts",
        "src/auth/admin-bootstrap.ts",
        // D1-only modules, exercised by apps/api/test/oauth-revocation.test.ts;
        // same workerd instrumentation boundary as the database wrappers above.
        "src/auth/user-lifecycle.ts",
        "src/auth/oauth-grant-revocation.ts",
      ],
      // plan §3.5: "line coverage below 90% in packages/core... ratcheting
      // upward only." autoUpdate is Vitest's own native mechanism for
      // exactly that — bumps this number up in this file when real coverage
      // exceeds it, never down; T2.8's CI pipeline runs with
      // --coverage.thresholds.autoUpdate=false so CI only ever *checks*
      // the floor, never silently rewrites this file — ratcheting the
      // number up is a deliberate local/reviewed action, not a side effect
      // of a CI run.
      thresholds: {
        // T7.1 round-2 review (2026-08-20): the 99.39 this file previously
        // carried was scrypt.ts's PRE-dedup line count (163/164) — e066d10
        // removed its two duplicated base64 helpers (previously
        // 100%-covered) without recomputing this number, so npm run
        // test:coverage:check / CI's gate failed at 159/160 = 99.37% even
        // though `npm test` stayed green (that command doesn't run this
        // check). autoUpdate only ratchets upward, so it could not
        // self-heal a downward move. Set to the real current value.
        lines: 99.37,
        autoUpdate: true,
      },
    },
  },
});

// plan §3.5's 85% floor for packages/adapters/* is wired up in
// packages/adapters/mock/vitest.config.ts (T3.1 — the first adapter
// package), following this file's own coverage.thresholds shape.
