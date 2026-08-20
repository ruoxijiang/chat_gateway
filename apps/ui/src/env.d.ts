// ADMIN_BOOTSTRAP_SECRET (T7.2) is a Wrangler secret (`wrangler secret put`),
// deliberately absent from wrangler.jsonc's committed config (CLAUDE.md §6:
// never commit secrets) — so `wrangler types` never generates a binding for
// it in worker-configuration.d.ts. Augmented by hand here instead, mirroring
// test/env.d.ts's TEST_MIGRATIONS pattern but for the production Env type
// index.ts's `satisfies ExportedHandler<Env>` actually uses (the bare global
// `Env`, not `Cloudflare.Env` — that one's for cloudflare:test/
// cloudflare:workers callers, augmented separately in test/env.d.ts).
export {};

declare global {
  interface Env {
    ADMIN_BOOTSTRAP_SECRET: string;
  }
}
