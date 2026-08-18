// CLI/IDE entry point for the same rules test/architecture.test.ts enforces
// in CI (T2.1). Run manually with `pnpm dlx depcruise apps packages contracts migrations`.
import { architectureRuleSet } from "./test/architecture-rules.mjs";

export default architectureRuleSet;
