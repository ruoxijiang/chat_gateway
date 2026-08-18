import { readFileSync } from "node:fs";
import { parse as parseJsonc } from "jsonc-parser";

// Resource-scoped binding categories: these do NOT inherit from top-level
// into named environments in Wrangler (confirmed against current Cloudflare
// docs during T2.2) — unlike vars/limits/compatibility_date, which do. That
// asymmetry is exactly what the bindings-check test (implementation-plan.md
// T2.2) exists to guard: a binding declared for one environment and silently
// missing from another.
const BINDING_CATEGORIES = [
  { path: ["durable_objects", "bindings"], nameKey: "name" },
  { path: ["d1_databases"], nameKey: "binding" },
  { path: ["r2_buckets"], nameKey: "binding" },
  { path: ["kv_namespaces"], nameKey: "binding" },
  { path: ["queues", "producers"], nameKey: "binding" },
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

export function effectiveVars(config, envName) {
  return { ...(config.vars ?? {}), ...(config.env?.[envName]?.vars ?? {}) };
}
