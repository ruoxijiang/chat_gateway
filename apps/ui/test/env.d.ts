import type { D1Migration } from "@cloudflare/vitest-pool-workers";

// Test-only binding (vitest.config.ts's readD1Migrations() call) — augments
// the real generated Env (apps/ui/worker-configuration.d.ts), which knows
// nothing about it. cloudflare:workers' and cloudflare:test's `env` are both
// typed as Cloudflare.Env, so that's the namespace to extend, not the bare
// global `Env` interface.
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // T7.2: ADMIN_BOOTSTRAP_SECRET is a real Wrangler secret in production
      // (src/env.d.ts augments the bare global Env for that), injected here
      // as a miniflare binding (vitest.config.ts) for L1 tests instead.
      ADMIN_BOOTSTRAP_SECRET: string;
    }
  }
}
