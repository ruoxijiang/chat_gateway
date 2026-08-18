/**
 * Chat Gateway — C1.4 AuditLogRow insertability proof (design-spec §12, T7.6)
 *
 * `AuditLogRow` (auth.ts) claims to be field-for-field with `schema.sql`'s
 * `audit_log` table. A structural type match is not the same claim as "a
 * real row of this shape actually inserts" — `schema.sql` has CHECK
 * constraints and foreign keys a TypeScript interface cannot see. This test
 * proves the stronger claim: build `AuditLogRow` values and insert them into
 * a real `schema.sql`-backed `node:sqlite` database (same technique
 * `wire.queue-sufficiency.test.ts` already uses for the same reason), for
 * both `actor_type` values design-spec §12 requires the audit log to cover
 * — admin `admin:content` access AND third-party OAuth-client reads — using
 * the exact `action` strings `CONTENT_ROUTES_REQUIRING_AUDIT` names.
 */

import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CONTENT_ROUTES_REQUIRING_AUDIT,
  type AuditLogRow,
} from "./auth.js";

const SCHEMA_PATH = fileURLToPath(new URL("./schema.sql", import.meta.url));

function openDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(SCHEMA_PATH, "utf8"));
  const now = 1_760_000_000_000;

  // Minimal fixture graph audit_log's foreign keys point at: a user, an
  // oauth_client + grant (for the third-party-read row), a client, a
  // conversation.
  db.prepare(
    "INSERT INTO users(id,email,is_admin,created_at,updated_at) VALUES(?,?,?,?,?)",
  ).run("user-1", "owner@example.test", 0, now, now);
  db.prepare(
    "INSERT INTO users(id,email,is_admin,created_at,updated_at) VALUES(?,?,?,?,?)",
  ).run("admin-1", "admin@example.test", 1, now, now);
  db.prepare(
    "INSERT INTO clients(id,user_id,platform,status,created_at,updated_at) VALUES(?,?,?,?,?,?)",
  ).run("client-1", "user-1", "wechat", "connected", now, now);
  db.prepare(
    "INSERT INTO conversations(id,client_id,type,external_id,created_at,updated_at) VALUES(?,?,?,?,?,?)",
  ).run("conv-1", "client-1", "direct", "external-1", now, now);
  db.prepare(
    "INSERT INTO oauth_clients(id,name,redirect_uris,created_at) VALUES(?,?,?,?)",
  ).run("oauth-client-1", "Third-party app", "[]", now);
  db.prepare(
    "INSERT INTO oauth_grants(id,oauth_client_id,user_id,scopes,created_at) VALUES(?,?,?,?,?)",
  ).run("grant-1", "oauth-client-1", "user-1", JSON.stringify(["messages:read"]), now);

  return db;
}

function insertAuditRow(db: DatabaseSync, row: AuditLogRow): void {
  db.prepare(
    `INSERT INTO audit_log
      (actor_type, actor_id, grant_id, action, target_user_id, target_client_id, conversation_id, message_count, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.actor_type,
    row.actor_id,
    row.grant_id,
    row.action,
    row.target_user_id,
    row.target_client_id,
    row.conversation_id,
    row.message_count,
    row.occurred_at,
  );
}

describe("C1.4 AuditLogRow — field-for-field insertable against the real audit_log DDL", () => {
  it("a third-party oauth_client read of message content inserts cleanly, grant_id populated (T7.6: 'which token', not just 'which app')", () => {
    const db = openDatabase();
    const row: AuditLogRow = {
      actor_type: "oauth_client",
      actor_id: "oauth-client-1",
      grant_id: "grant-1",
      action: CONTENT_ROUTES_REQUIRING_AUDIT.listMessages,
      target_user_id: "user-1",
      target_client_id: "client-1",
      conversation_id: "conv-1",
      message_count: 12,
      occurred_at: 1_760_000_001_000,
    };
    insertAuditRow(db, row);

    const stored = db
      .prepare("SELECT * FROM audit_log WHERE actor_id = ?")
      .get("oauth-client-1") as Record<string, unknown>;
    expect(stored.actor_type).toBe("oauth_client");
    expect(stored.grant_id).toBe("grant-1");
    expect(stored.action).toBe("messages:read.list_messages");
    expect(stored.message_count).toBe(12);
  });

  it("an admin admin:content read inserts cleanly, grant_id NULL (the bootstrap-derived admin auth path has no grant row)", () => {
    const db = openDatabase();
    const row: AuditLogRow = {
      actor_type: "admin",
      actor_id: "admin-1",
      grant_id: null,
      action: CONTENT_ROUTES_REQUIRING_AUDIT.adminListUserMessages,
      target_user_id: "user-1",
      target_client_id: "client-1",
      conversation_id: "conv-1",
      message_count: 3,
      occurred_at: 1_760_000_002_000,
    };
    insertAuditRow(db, row);

    const stored = db
      .prepare("SELECT * FROM audit_log WHERE actor_id = ?")
      .get("admin-1") as Record<string, unknown>;
    expect(stored.actor_type).toBe("admin");
    expect(stored.grant_id).toBeNull();
    expect(stored.action).toBe("admin:content.list_user_messages");
  });

  it("an admin admin:content read of conversation metadata (not message bodies) inserts cleanly with message_count NULL (drift check, 2026-08-18: adminListUserConversations requires an audit write per openapi.yaml's own route description and design-spec §12's admin:content rule, even though it returns no message bodies to count)", () => {
    const db = openDatabase();
    const row: AuditLogRow = {
      actor_type: "admin",
      actor_id: "admin-1",
      grant_id: null,
      action: CONTENT_ROUTES_REQUIRING_AUDIT.adminListUserConversations,
      target_user_id: "user-1",
      target_client_id: "client-1",
      conversation_id: null,
      message_count: null,
      occurred_at: 1_760_000_001_500,
    };
    insertAuditRow(db, row);

    const stored = db
      .prepare("SELECT * FROM audit_log WHERE action = ?")
      .get("admin:content.list_user_conversations") as Record<string, unknown>;
    expect(stored.actor_type).toBe("admin");
    expect(stored.message_count).toBeNull();
    expect(stored.conversation_id).toBeNull();
  });

  it("an invalid actor_type is rejected by the DDL's own CHECK constraint, not silently accepted (proves the CHECK is real, not just AuditLogRow's TS type doing the work)", () => {
    const db = openDatabase();
    expect(() =>
      db
        .prepare(
          `INSERT INTO audit_log
            (actor_type, actor_id, grant_id, action, target_user_id, target_client_id, conversation_id, message_count, occurred_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run("system", "x", null, "y", "user-1", null, null, null, 1_760_000_003_000),
    ).toThrow();
  });

  it("target_client_id / conversation_id / message_count are independently nullable (non-content admin:metadata actions have no client/conversation/count)", () => {
    const db = openDatabase();
    const row: AuditLogRow = {
      actor_type: "admin",
      actor_id: "admin-1",
      grant_id: null,
      action: "admin:metadata.list_users",
      target_user_id: "user-1",
      target_client_id: null,
      conversation_id: null,
      message_count: null,
      occurred_at: 1_760_000_004_000,
    };
    insertAuditRow(db, row);

    const stored = db
      .prepare("SELECT * FROM audit_log WHERE action = ?")
      .get("admin:metadata.list_users") as Record<string, unknown>;
    expect(stored.target_client_id).toBeNull();
    expect(stored.conversation_id).toBeNull();
    expect(stored.message_count).toBeNull();
  });
});
