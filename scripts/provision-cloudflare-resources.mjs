#!/usr/bin/env node
// T2.3: account resource provisioning. Idempotent — running this twice
// creates nothing new the second time and exits 0 (implementation-plan.md
// T2.3's "Tests first"). Real Cloudflare account resources, not local state:
// requires `wrangler login` (or CLOUDFLARE_API_TOKEN) with d1/kv/r2/queues
// write access.
//
// D1 and KV need their real IDs patched into apps/api/wrangler.jsonc
// (R2 buckets and Queues are addressed by name, already correct from T2.2 —
// nothing to patch). Patched with jsonc-parser's modify()/applyEdits() —
// format-preserving, unlike `wrangler ... --update-config`, which rewrites
// the whole file (2-space -> tabs, drops the file's comment-per-field
// layout). Confirmed by trying it once during this task before switching.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { applyEdits, modify } from "jsonc-parser";
import {
  bucketExists,
  d1ConfigEdit,
  extractDatabaseId,
  extractKvId,
  findD1Database,
  findKvNamespace,
  kvConfigEdit,
  queueExists,
} from "../test/provision-checks.mjs";

const ENVIRONMENTS = ["dev", "staging", "prod"];
const API_WRANGLER_CONFIG = "apps/api/wrangler.jsonc";

const REPO_ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

function wrangler(args) {
  return execFileSync("pnpm", ["exec", "wrangler", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function patchWranglerConfig(edits) {
  const path = `${REPO_ROOT}/${API_WRANGLER_CONFIG}`;
  let text = readFileSync(path, "utf8");
  for (const { jsonPath, value } of edits) {
    const result = modify(text, jsonPath, value, {
      formattingOptions: { tabSize: 2, insertSpaces: true, eol: "\n" },
    });
    text = applyEdits(text, result);
  }
  writeFileSync(path, text);
}

const summary = { created: [], existing: [] };
const configEdits = [];

// --- D1 ---------------------------------------------------------------
{
  const existingDbs = JSON.parse(wrangler(["d1", "list", "--json"]));
  for (const env of ENVIRONMENTS) {
    const name = `chat-gateway-${env}`;
    const found = findD1Database(existingDbs, name);
    let databaseId;
    if (found) {
      databaseId = found.uuid;
      summary.existing.push(`D1 ${name}`);
    } else {
      const output = wrangler(["d1", "create", name]);
      databaseId = extractDatabaseId(output);
      summary.created.push(`D1 ${name}`);
    }
    configEdits.push(d1ConfigEdit(env, databaseId));
  }
}

// --- R2 (bucket_name is already the binding target — nothing to patch) --
{
  const existingBuckets = wrangler(["r2", "bucket", "list"]);
  for (const env of ENVIRONMENTS) {
    const name = `chat-gateway-media-${env}`;
    if (bucketExists(existingBuckets, name)) {
      summary.existing.push(`R2 ${name}`);
    } else {
      wrangler(["r2", "bucket", "create", name]);
      summary.created.push(`R2 ${name}`);
    }
  }
}

// --- KV (OAuth/session cache — one namespace per environment) ---------
{
  const existingNamespaces = JSON.parse(wrangler(["kv", "namespace", "list"]));
  for (const env of ENVIRONMENTS) {
    const title = `chat-gateway-sessions-${env}`;
    const found = findKvNamespace(existingNamespaces, title);
    let id;
    if (found) {
      id = found.id;
      summary.existing.push(`KV ${title}`);
    } else {
      const output = wrangler(["kv", "namespace", "create", title]);
      id = extractKvId(output);
      summary.created.push(`KV ${title}`);
    }
    configEdits.push(kvConfigEdit(env, id));
  }
}

// --- Queues (addressed by name — nothing to patch) ---------------------
{
  const existingQueues = wrangler(["queues", "list"]);
  for (const env of ENVIRONMENTS) {
    for (const kind of ["inbound", "inbound-dlq", "outbound", "outbound-dlq", "client-events", "client-events-dlq"]) {
      const name = `chat-gateway-${kind}-${env}`;
      if (queueExists(existingQueues, name)) {
        summary.existing.push(`Queue ${name}`);
      } else {
        wrangler(["queues", "create", name]);
        summary.created.push(`Queue ${name}`);
      }
    }
  }
}

patchWranglerConfig(configEdits);

console.log(`Created (${summary.created.length}):`);
for (const line of summary.created) console.log(`  + ${line}`);
console.log(`Already existed (${summary.existing.length}):`);
for (const line of summary.existing) console.log(`  = ${line}`);
