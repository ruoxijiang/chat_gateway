// T2.3: pure existence-detection and config-edit-construction logic for
// scripts/provision-cloudflare-resources.mjs, split out so it's unit-testable
// against inline fixture input — same shape as wrangler-config-checks.mjs
// (T2.2) and the other scripts/ci-checks/*.mjs files (T2.8's convention:
// every check script ships inline good/bad-input tests, not a fixture
// branch). The script itself still owns the actual `wrangler` CLI calls;
// only the parsing/matching/edit-shape logic lives here.

// --- D1 --------------------------------------------------------------
// existingDbs: parsed JSON array from `wrangler d1 list --json`, each
// entry shaped like { name, uuid, ... }.
export function findD1Database(existingDbs, name) {
  return existingDbs.find((db) => db.name === name);
}

export function extractDatabaseId(createOutput) {
  const match = createOutput.match(/"database_id":\s*"([^"]+)"/);
  if (!match) {
    throw new Error(`could not find database_id in output:\n${createOutput}`);
  }
  return match[1];
}

export function d1ConfigEdit(env, databaseId) {
  return { jsonPath: ["env", env, "d1_databases", 0, "database_id"], value: databaseId };
}

// --- R2 ----------------------------------------------------------------
// existingBucketsText: raw stdout from `wrangler r2 bucket list` (a
// "name: <bucket>" line per bucket, not JSON).
export function bucketExists(existingBucketsText, name) {
  return new RegExp(`^name:\\s+${name}$`, "m").test(existingBucketsText);
}

// --- KV ------------------------------------------------------------------
// existingNamespaces: parsed JSON array from `wrangler kv namespace list`,
// each entry shaped like { title, id, ... }.
export function findKvNamespace(existingNamespaces, title) {
  return existingNamespaces.find((ns) => ns.title === title);
}

export function extractKvId(createOutput) {
  const match = createOutput.match(/"id":\s*"([^"]+)"/);
  if (!match) {
    throw new Error(`could not find id in output:\n${createOutput}`);
  }
  return match[1];
}

export function kvConfigEdit(env, id) {
  return { jsonPath: ["env", env, "kv_namespaces", 0, "id"], value: id };
}

// --- Queues --------------------------------------------------------------
// existingQueuesText: raw stdout from `wrangler queues list` (a box-drawing
// table). Anchored on the table's cell delimiters (U+2502, "│"), not a bare
// substring check (T2.3 review round 1) — "chat-gateway-inbound-dev" must
// not match inside a longer name like a hypothetical "...-dev-retry" row.
export function queueExists(existingQueuesText, name) {
  return new RegExp(`\\u2502\\s*${name}\\s*\\u2502`).test(existingQueuesText);
}
