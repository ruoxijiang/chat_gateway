// CLI/IDE entry point for the same rules test/architecture.test.ts enforces
// in CI (T2.1). Run manually with `pnpm dlx depcruise apps packages contracts`
// (omit `migrations` until T2.4 creates that directory — an argument the CLI
// is given directly, so unlike the test's existsSync filter, this config
// can't paper over a missing path).
//
// doNotFollow/exclude on node_modules is required, not optional: without it,
// cruise() recurses into every transitive dependency of every package here
// (contracts/, each spike) and never returns. Verified during T2.1 review.
import { architectureRuleSet } from "./test/architecture-rules.mjs";

export default {
  ...architectureRuleSet,
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "node_modules" },
  },
};
