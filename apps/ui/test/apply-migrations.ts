import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Runs once per isolated test file (vitest-pool-workers storage isolation is
// per-file) before that file's tests. TEST_MIGRATIONS comes from
// vitest.config.ts's readD1Migrations() call.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
