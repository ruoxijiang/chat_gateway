import { env } from "cloudflare:workers";
import {
  insertClient,
  insertConversation,
  insertOAuthClient,
  insertOAuthGrant,
  insertUser,
} from "@chat-gateway/core";
import { CONTENT_ROUTES_REQUIRING_AUDIT } from "@chat-gateway/contracts/auth";
import { beforeEach, describe, expect, it } from "vitest";
import { writeContentAccessAudit, type ContentAuditDetails } from "../src/content-audit.js";

// T7.6's writer coverage deliberately iterates C1.4's authoritative table,
// not a second hand-curated list of actions. The real listMessages route is
// exercised with an opaque provider token in oauth-provider.test.ts; the two
// admin entries cannot expose content until their T8.2 handlers exist.

let ownerId: string;
let adminId: string;
let clientId: string;
let conversationId: string;
let oauthClientId: string;
let grantId: string;

beforeEach(async () => {
  const now = Date.now();
  ownerId = crypto.randomUUID();
  adminId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  conversationId = crypto.randomUUID();
  oauthClientId = crypto.randomUUID();
  grantId = crypto.randomUUID();
  await insertUser(env.DB, { id: ownerId, email: `${ownerId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
  // audit_log deliberately has no actor_id FK: a bootstrap-created admin is
  // identified by its stable user id, but the append-only audit relation
  // must not couple retention to an actor row. Avoid creating a second admin
  // in the shared Miniflare database, whose DB-level one-admin invariant is
  // intentionally exercised by other suites.
  await insertClient(env.DB, { id: clientId, user_id: ownerId, platform: "wechat", status: "connected", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
  await insertConversation(env.DB, { id: conversationId, client_id: clientId, type: "direct", external_id: `audit-${conversationId}`, reply_to_user_id: `audit-${conversationId}`, context_token: "audit-context", display_name: null, participants: "[]", created_at: now, updated_at: now });
  await insertOAuthClient(env.DB, { id: oauthClientId, name: "Audit test client", redirect_uris: "[]", created_at: now });
  await insertOAuthGrant(env.DB, { id: grantId, oauth_client_id: oauthClientId, user_id: ownerId, session_version: 1, scopes: JSON.stringify(["messages:read"]), created_at: now, revoked_at: null });
});

function auditCases(): Record<keyof typeof CONTENT_ROUTES_REQUIRING_AUDIT, Omit<ContentAuditDetails, "operationId">> {
  return {
    listMessages: {
      actor: { type: "oauth_client", id: oauthClientId, grantId },
      targetUserId: ownerId,
      targetClientId: clientId,
      conversationId,
      messageCount: 2,
    },
    downloadAttachment: {
      actor: { type: "oauth_client", id: oauthClientId, grantId },
      targetUserId: ownerId,
      targetClientId: clientId,
      conversationId: null,
      messageCount: null,
    },
    consumeAttachmentDownload: {
      actor: { type: "oauth_client", id: oauthClientId, grantId },
      targetUserId: ownerId, targetClientId: clientId, conversationId: null, messageCount: null,
    },
    adminListUserMessages: {
      actor: { type: "admin", id: adminId },
      targetUserId: ownerId,
      targetClientId: clientId,
      conversationId,
      messageCount: 3,
    },
    adminListUserConversations: {
      actor: { type: "admin", id: adminId },
      targetUserId: ownerId,
      targetClientId: clientId,
      conversationId: null,
      messageCount: null,
    },
  };
}

describe("T7.6 content audit coverage", () => {
  it("has one audit-writer case for every contract-required content operation", () => {
    expect(Object.keys(auditCases()).sort()).toEqual(Object.keys(CONTENT_ROUTES_REQUIRING_AUDIT).sort());
  });

  it.each(Object.entries(CONTENT_ROUTES_REQUIRING_AUDIT) as Array<[keyof typeof CONTENT_ROUTES_REQUIRING_AUDIT, string]>)
  ("%s writes exactly one complete audit_log row", async (operationId, action) => {
    const details = auditCases()[operationId];
    const before = await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_log").first<{ count: number }>();
    await writeContentAccessAudit(env.DB, { operationId, ...details });
    const rows = await env.DB.prepare(
      "SELECT actor_type, actor_id, grant_id, action, target_user_id, target_client_id, conversation_id, message_count, occurred_at FROM audit_log ORDER BY id DESC LIMIT 1",
    ).all<{
      actor_type: string; actor_id: string; grant_id: string | null; action: string;
      target_user_id: string; target_client_id: string | null; conversation_id: string | null;
      message_count: number | null; occurred_at: number;
    }>();
    const after = await env.DB.prepare("SELECT COUNT(*) AS count FROM audit_log").first<{ count: number }>();
    expect(after?.count).toBe((before?.count ?? 0) + 1);
    expect(rows.results).toEqual([{
      actor_type: details.actor.type,
      actor_id: details.actor.id,
      grant_id: details.actor.type === "oauth_client" ? details.actor.grantId : null,
      action,
      target_user_id: details.targetUserId,
      target_client_id: details.targetClientId,
      conversation_id: details.conversationId,
      message_count: details.messageCount,
      occurred_at: expect.any(Number),
    }]);
  });
});
