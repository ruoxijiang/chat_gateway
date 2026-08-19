// T4.2: the production adapter-selection seam. packages/core's
// `ClientSessionDO` cannot default to a concrete adapter itself —
// `@chat-gateway/adapter-mock` already depends on `@chat-gateway/core` (its
// own package.json), so the reverse edge would be a circular workspace
// dependency (see `configureAdapterFactory()`'s own doc comment in
// client-session-do.ts). This subclass is the composition root: apps/api can
// depend on both packages, and Cloudflare instantiates whatever class
// wrangler.jsonc's `durable_objects` binding names — which is this one, not
// core's directly (see index.ts's re-export).
//
// MockAdapter is the production default because it is the only adapter that
// exists pre-Phase-5 — WeChat's real adapter is unbuilt. Once Phase 5 adds a
// real per-platform dispatch (keyed on `clients.platform`, per
// client-session-do.ts's original constructor comment), this file is where
// that dispatch table replaces the unconditional MockAdapter() call below.
import { MockAdapter } from "@chat-gateway/adapter-mock";
import { ClientSessionDO as CoreClientSessionDO } from "@chat-gateway/core";

export class ClientSessionDO extends CoreClientSessionDO {
  // `Cloudflare.Env`, not this Worker's own generated `Env` — matching the
  // base class's own constructor signature exactly. The two are the same
  // runtime bindings shape; `Cloudflare.Env` is the wider ambient type
  // because apps/api/test/env.d.ts augments it with `TEST_MIGRATIONS` for
  // vitest-pool-workers, and this file's tsconfig.json compiles src/ and
  // test/ as one program, so that augmentation is visible here too (same
  // class of Workers ambient-global-type interaction as router.test.ts's
  // URL/fileURLToPath issue, T4.1).
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.configureAdapterFactory(() => new MockAdapter());
  }
}
