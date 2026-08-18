import { describe, expect, it } from "vitest";
import {
  bucketExists,
  d1ConfigEdit,
  extractDatabaseId,
  extractKvId,
  findD1Database,
  findKvNamespace,
  kvConfigEdit,
  queueExists,
} from "./provision-checks.mjs";

// T2.3 (Phase 2 drift check follow-up): scripts/provision-cloudflare-resources.mjs's
// "Tests first" requires "running provisioning twice creates no duplicate
// bucket/database/queue and exits 0." Full end-to-end idempotency against a
// real Cloudflare account is L2/manual (implementation-plan.md §3.1's tier
// table — this script requires real `wrangler login` access, unrunnable in
// CI), but the pure existence-detection and config-edit logic it's built
// from is not, and previously had zero unit coverage. This file inline-
// fixtures that logic, same shape as test/wrangler-config.test.ts's
// treatment of hasHardcodedAppId/scanDirs.

describe("D1", () => {
  const existingDbs = [
    { name: "chat-gateway-dev", uuid: "dev-uuid-1" },
    { name: "chat-gateway-staging", uuid: "staging-uuid-1" },
  ];

  it("detects an already-provisioned database as existing (idempotent — not re-created)", () => {
    expect(findD1Database(existingDbs, "chat-gateway-dev")).toEqual({
      name: "chat-gateway-dev",
      uuid: "dev-uuid-1",
    });
  });

  it("reports a not-yet-provisioned database as absent", () => {
    expect(findD1Database(existingDbs, "chat-gateway-prod")).toBeUndefined();
  });

  it("extracts database_id from `wrangler d1 create` output", () => {
    const output = '{\n  "database_id": "new-db-uuid",\n  "database_name": "chat-gateway-prod"\n}';
    expect(extractDatabaseId(output)).toBe("new-db-uuid");
  });

  it("throws if database_id is missing from create output (fail loud, not silently patch a bad id)", () => {
    expect(() => extractDatabaseId("{}")).toThrow(/could not find database_id/);
  });

  it("builds the correct per-environment jsonPath edit", () => {
    expect(d1ConfigEdit("staging", "staging-uuid-1")).toEqual({
      jsonPath: ["env", "staging", "d1_databases", 0, "database_id"],
      value: "staging-uuid-1",
    });
  });
});

describe("R2", () => {
  const existingBucketsText = [
    "name: chat-gateway-media-dev",
    "creation_date: 2026-08-18T00:00:00.000Z",
    "",
    "name: chat-gateway-media-staging",
    "creation_date: 2026-08-18T00:00:00.000Z",
  ].join("\n");

  it("detects an already-provisioned bucket as existing", () => {
    expect(bucketExists(existingBucketsText, "chat-gateway-media-dev")).toBe(true);
  });

  it("reports a not-yet-provisioned bucket as absent", () => {
    expect(bucketExists(existingBucketsText, "chat-gateway-media-prod")).toBe(false);
  });

  it("does not match a bucket name as a substring of a longer name", () => {
    const text = "name: chat-gateway-media-dev-retry";
    expect(bucketExists(text, "chat-gateway-media-dev")).toBe(false);
  });
});

describe("KV", () => {
  const existingNamespaces = [
    { title: "chat-gateway-sessions-dev", id: "kv-id-dev" },
    { title: "chat-gateway-sessions-staging", id: "kv-id-staging" },
  ];

  it("detects an already-provisioned namespace as existing", () => {
    expect(findKvNamespace(existingNamespaces, "chat-gateway-sessions-dev")).toEqual({
      title: "chat-gateway-sessions-dev",
      id: "kv-id-dev",
    });
  });

  it("reports a not-yet-provisioned namespace as absent", () => {
    expect(findKvNamespace(existingNamespaces, "chat-gateway-sessions-prod")).toBeUndefined();
  });

  it("extracts id from `wrangler kv namespace create` output", () => {
    const output = '{\n  "id": "new-kv-id"\n}';
    expect(extractKvId(output)).toBe("new-kv-id");
  });

  it("throws if id is missing from create output", () => {
    expect(() => extractKvId("{}")).toThrow(/could not find id/);
  });

  it("builds the correct per-environment jsonPath edit", () => {
    expect(kvConfigEdit("dev", "kv-id-dev")).toEqual({
      jsonPath: ["env", "dev", "kv_namespaces", 0, "id"],
      value: "kv-id-dev",
    });
  });
});

describe("Queues", () => {
  // A real `wrangler queues list` table, box-drawing-delimited.
  const existingQueuesText = [
    "┌──────────────────────────────────┬────────────┐",
    "│ Name                              │ Created On │",
    "├──────────────────────────────────┼────────────┤",
    "│ chat-gateway-inbound-dev          │ 2026-08-18 │",
    "│ chat-gateway-inbound-dlq-dev      │ 2026-08-18 │",
    "└──────────────────────────────────┴────────────┘",
  ].join("\n");

  it("detects an already-provisioned queue as existing", () => {
    expect(queueExists(existingQueuesText, "chat-gateway-inbound-dev")).toBe(true);
  });

  it("reports a not-yet-provisioned queue as absent", () => {
    expect(queueExists(existingQueuesText, "chat-gateway-outbound-dev")).toBe(false);
  });

  it("does not match a queue name as a substring of a longer row (table-cell anchored, T2.3 review round 1)", () => {
    const text = "│ chat-gateway-inbound-dev-retry     │ 2026-08-18 │";
    expect(queueExists(text, "chat-gateway-inbound-dev")).toBe(false);
  });
});
