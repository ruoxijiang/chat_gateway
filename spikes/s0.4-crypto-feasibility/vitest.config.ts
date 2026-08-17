import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

// NOTE (S0.4 spike): @cloudflare/vitest-pool-workers 0.21.x dropped the
// `defineWorkersConfig` helper from `@cloudflare/vitest-pool-workers/config`
// (that subpath export no longer exists) in favor of a `cloudflareTest()`
// Vite plugin, matching Vitest 4's custom-pool plugin architecture. Several
// current docs/examples (including this repo's own cloudflare:wrangler
// skill) still show the old `defineWorkersConfig` API — it no longer works
// against current published versions. Worth a heads-up for whoever builds
// the real T5.5 test harness later.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
});
