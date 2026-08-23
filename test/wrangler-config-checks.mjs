import { readFileSync } from "node:fs";
import { parse as parseJsonc } from "jsonc-parser";

// Resource-scoped binding categories: these do NOT inherit from top-level
// into named environments in Wrangler. Neither does `vars` — confirmed
// against current Cloudflare docs (developers.cloudflare.com/workers/wrangler
// /configuration/#non-inheritable-keys): "As vars is a non-inheritable key,
// they are not inherited by environments and must be specified for each
// environment." (Round-2 T2.2 review, 2026-08-18, caught this file
// previously asserting the opposite for vars — compatibility_date and
// limits genuinely are inheritable, vars is not, and effectiveVars() below
// must not merge a hypothetical top-level value in.) This asymmetry is
// exactly what the bindings-check test (implementation-plan.md T2.2) exists
// to guard: something declared for one environment and silently missing
// from another.
const BINDING_CATEGORIES = [
  { path: ["durable_objects", "bindings"], nameKey: "name" },
  { path: ["d1_databases"], nameKey: "binding" },
  { path: ["r2_buckets"], nameKey: "binding" },
  { path: ["kv_namespaces"], nameKey: "binding" },
  { path: ["queues", "producers"], nameKey: "binding" },
  { path: ["send_email"], nameKey: "name" },
  { path: ["analytics_engine_datasets"], nameKey: "binding" },
];

function get(obj, path) {
  return path.reduce((acc, key) => (acc == null ? undefined : acc[key]), obj);
}

export function loadWranglerConfig(path) {
  return parseJsonc(readFileSync(path, "utf8"));
}

export function environmentNames(config) {
  return Object.keys(config.env ?? {});
}

export function bindingNamesFor(envConfig) {
  const names = new Set();
  for (const { path, nameKey } of BINDING_CATEGORIES) {
    const list = get(envConfig, path);
    if (Array.isArray(list)) {
      for (const entry of list) names.add(`${path.join(".")}:${entry[nameKey]}`);
    }
  }
  return [...names].sort();
}

export function effectiveCompatibilityDate(config, envName) {
  return config.env?.[envName]?.compatibility_date ?? config.compatibility_date;
}

// vars is non-inheritable (see header comment) — no top-level fallback.
// A top-level `vars` entry with nothing repeating it per-environment would
// deploy with that var *absent*, not present; merging it in here would hide
// exactly that bug instead of catching it.
export function effectiveVars(config, envName) {
  return config.env?.[envName]?.vars ?? {};
}
