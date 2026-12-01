import { describe, expect, it } from "vitest";
import {
  hasHardcodedAppId,
  scanDirs as scanForHardcodedAppId,
} from "../scripts/ci-checks/hardcoded-app-id.mjs";
import {
  bindingNamesFor,
  effectiveCompatibilityDate,
  effectiveVars,
  environmentNames,
  loadWranglerConfig,
} from "./wrangler-config-checks.mjs";

// T2.2: wrangler configuration and environments. See
// test/wrangler-config-checks.mjs for what "effective" means here (top-level
// vs per-environment inheritance) and why resource bindings are checked
// differently from vars/compatibility_date.

const FLOOR_COMPATIBILITY_DATE = "2026-08-04";
const REAL_APPS = ["apps/api", "apps/mcp", "apps/ui"];

describe("wrangler bindings-check (real apps — the green)", () => {
  for (const appDir of REAL_APPS) {
    const config = loadWranglerConfig(`${appDir}/wrangler.jsonc`);
    const envs = environmentNames(config);

    it(`${appDir}: has at least one named environment`, () => {
      expect(envs.length).toBeGreaterThan(0);
    });

    it(`${appDir}: every environment clears the compatibility_date floor`, () => {
      for (const env of envs) {
        const date = effectiveCompatibilityDate(config, env);
        expect(date >= FLOOR_COMPATIBILITY_DATE).toBe(true);
      }
    });

    it(`${appDir}: binding names are identical across every environment`, () => {
      const perEnv = envs.map((env) => bindingNamesFor(config.env[env]));
      const [first, ...rest] = perEnv;
      for (const names of rest) {
        expect(names).toEqual(first);
      }
    });
  }

  it("apps/api: ILINK_APP_ID is present as per-environment config in every environment", () => {
    const config = loadWranglerConfig("apps/api/wrangler.jsonc");
    for (const env of environmentNames(config)) {
      expect(effectiveVars(config, env).ILINK_APP_ID).toBeTruthy();
    }
  });

  it("apps/api: alert email sender, recipient, and restricted binding stay aligned in every environment", () => {
    const config = loadWranglerConfig("apps/api/wrangler.jsonc");
    for (const env of environmentNames(config)) {
      const vars = effectiveVars(config, env);
      const email = config.env[env].send_email;
      expect(vars.ALERT_FROM).toMatch(/^[^@\s]+@[^@\s]+\.[^@\s]+$/);
      expect(vars.ALERT_TO).toMatch(/^[^@\s]+@[^@\s]+\.[^@\s]+$/);
      expect(email).toEqual([{
        name: "ALERT_EMAIL",
        allowed_sender_addresses: [vars.ALERT_FROM],
        allowed_destination_addresses: [vars.ALERT_TO],
      }]);
      expect(config.env[env].analytics_engine_datasets).toEqual([{
        binding: "OBSERVABILITY",
        dataset: vars.ALERT_METRICS_DATASET,
      }]);
      expect(config.env[env].triggers).toEqual({ crons: ["*/5 * * * *"] });
      expect(vars.ALERT_METRICS_ACCOUNT_ID).toMatch(/^[a-f0-9]{32}$/);
      expect(vars.ALERT_POLL_STALE_AFTER_MINUTES).toBe("15");
      expect(config.env[env].observability).toEqual({ enabled: true, head_sampling_rate: 1, logs: { invocation_logs: false } });
    }
  });

  it("apps/mcp: exposes only its API Worker service binding in every environment", () => {
    const config = loadWranglerConfig("apps/mcp/wrangler.jsonc");
    for (const env of environmentNames(config)) {
      // Service bindings are intentionally separate from the resource-binding
      // categories bindingNamesFor() audits above. MCP must have neither D1,
      // KV, R2, Queue, nor DO access.
      expect(bindingNamesFor(config.env[env])).toEqual([]);
      expect(config.env[env].services).toEqual([
        { binding: "API", service: `chat-gateway-api-${env}` },
      ]);
      expect(effectiveVars(config, env).MCP_ALLOWED_HOSTNAMES).toBe(
        `chat-gateway-mcp-${env}.gtkrab.workers.dev`,
      );
      expect(effectiveVars(config, env).OAUTH_AUTHORIZATION_SERVER).toBe(
        `https://chat-gateway-api-${env}.gtkrab.workers.dev`,
      );
      expect(effectiveVars(config, env).MCP_RESOURCE_URI).toBe(
        `https://chat-gateway-mcp-${env}.gtkrab.workers.dev`,
      );
      // Native MCP clients send no Origin header. Browser-origin support must
      // remain off until a reviewed CORS implementation exists.
      expect(effectiveVars(config, env).MCP_ALLOWED_ORIGIN_HOSTNAMES).toBeUndefined();
    }
  });
});

describe("wrangler bindings-check (fixtures — the red)", () => {
  it("flags an environment missing a binding another environment has", () => {
    const config = loadWranglerConfig(
      "test/fixtures/wrangler-config/missing-binding/wrangler.jsonc",
    );
    const envs = environmentNames(config);
    const perEnv = envs.map((env) => bindingNamesFor(config.env[env]));
    const allIdentical = perEnv.every((names) => JSON.stringify(names) === JSON.stringify(perEnv[0]));
    expect(allIdentical).toBe(false);
  });

  it("flags a compatibility_date below the floor", () => {
    const config = loadWranglerConfig(
      "test/fixtures/wrangler-config/stale-compat-date/wrangler.jsonc",
    );
    const anyBelowFloor = environmentNames(config).some(
      (env) => effectiveCompatibilityDate(config, env) < FLOOR_COMPATIBILITY_DATE,
    );
    expect(anyBelowFloor).toBe(true);
  });
});

// The detector itself (regex) now lives at scripts/ci-checks/hardcoded-app-id.mjs
// (T2.8) — the CI pipeline and this integration test share one implementation
// instead of two copies that could silently drift apart. See that file for
// the pattern's own history (widened in T2.2 review round 2 after the
// colon-only form missed two real shapes).
describe("hasHardcodedAppId (T2.8 review: inline good/bad inputs, not just a fixture branch)", () => {
  const bad = [
    ['"iLink-App-Id": "bot"', "object-literal key, double-quoted"],
    ["'iLink-App-Id': 'bot'", "object-literal key, single-quoted"],
    [".set(\"iLink-App-Id\", \"bot\")", ".set() call"],
    ['["iLink-App-Id", "bot"]', "tuple/array literal"],
  ];
  it.each(bad)("flags: %s (%s)", (snippet) => {
    expect(hasHardcodedAppId(snippet)).toBe(true);
  });

  const good = [
    ["env.ILINK_APP_ID", "the sanctioned source — a binding read, not a literal"],
    [
      'headers.set("iLink-App-Id", env.ILINK_APP_ID)',
      "real usage: header set from env, not a string literal — no quote follows the comma",
    ],
    ["", "empty file"],
  ];
  it.each(good)("does not flag: %s (%s)", (snippet) => {
    expect(hasHardcodedAppId(snippet)).toBe(false);
  });
});

describe("no hardcoded iLink-App-Id literal", () => {
  it("real source has zero hits — the app-id must come from env.ILINK_APP_ID", () => {
    const hits = scanForHardcodedAppId([
      "apps/api/src",
      "apps/mcp/src",
      "apps/ui/src",
      "packages/core/src",
      // T5.1: packages/adapters/wechat is the first (only) place that
      // actually constructs the iLink-App-Id header — added here in the
      // same change, not left as a silent gap in a check plan §3.5
      // documents as enforced.
      "packages/adapters/wechat/src",
    ]);
    expect(hits).toEqual([]);
  });

  it("the fixture is correctly flagged, in every syntax shape the detector claims to catch", () => {
    const hits = scanForHardcodedAppId(["test/fixtures/hardcoded-app-id"]);
    const names = hits.map((h: string) => h.split("/").pop()).sort();
    expect(names).toEqual(["bad-set.ts", "bad-tuple.ts", "bad.ts"]);
  });
});
