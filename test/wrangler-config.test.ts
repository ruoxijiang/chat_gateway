import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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

// Catches the three realistic shapes for a hardcoded header value: an
// object-literal key (`"iLink-App-Id": "bot"`), a `.set()`/tuple call
// (`.set("iLink-App-Id", "bot")`, `["iLink-App-Id", "bot"]`) — anywhere the
// header name is immediately followed by `:` or `,` and another string
// literal, rather than a read of env.ILINK_APP_ID. Widened during T2.2
// review round 2 (2026-08-18) after the colon-only form was shown to miss
// both non-colon shapes; see test/fixtures/hardcoded-app-id/ for one fixture
// per shape proving this isn't vacuous.
//
// [ \t]*, not \s*: the gap between the header name and its value is real
// code, always on one line for all three shapes above — \s* would also
// match newlines, so it could fire across two unrelated statements (e.g. a
// comment ending "...iLink-App-Id:" immediately followed by an unrelated
// string-literal statement on the next line). Same-line-only closes that off
// without narrowing which real violations get caught (round-2 review).
const HARDCODED_APP_ID_PATTERN = /iLink-App-Id["'`]?[ \t]*[:,][ \t]*["'`]/i;

function findHardcodedAppIdLiterals(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const hits: string[] = [];
  for (const entry of readdirSync(rootDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    if (HARDCODED_APP_ID_PATTERN.test(readFileSync(path, "utf8"))) hits.push(path);
  }
  return hits;
}

describe("no hardcoded iLink-App-Id literal", () => {
  it("real source has zero hits — the app-id must come from env.ILINK_APP_ID", () => {
    const hits = [
      ...findHardcodedAppIdLiterals("apps/api/src"),
      ...findHardcodedAppIdLiterals("apps/mcp/src"),
      ...findHardcodedAppIdLiterals("apps/ui/src"),
      ...findHardcodedAppIdLiterals("packages/core/src"),
    ];
    expect(hits).toEqual([]);
  });

  it("the fixture is correctly flagged, in every syntax shape the detector claims to catch", () => {
    const hits = findHardcodedAppIdLiterals("test/fixtures/hardcoded-app-id");
    const names = hits.map((h) => h.split("/").pop()).sort();
    expect(names).toEqual(["bad-set.ts", "bad-tuple.ts", "bad.ts"]);
  });
});
