// T7.6 — the one application boundary that turns a successful sensitive
// content access into the append-only C1.4 audit row. Handlers name their
// C1.2 operation rather than copying action strings, so the contract table
// remains the sole source of which accesses require logging and how they are
// labelled.
import { insertAuditLogEntry } from "@chat-gateway/core";
import { CONTENT_ROUTES_REQUIRING_AUDIT } from "@chat-gateway/contracts/auth";

export type AuditedContentOperation = keyof typeof CONTENT_ROUTES_REQUIRING_AUDIT;

export type ContentAuditActor =
  | { type: "oauth_client"; id: string; grantId: string }
  | { type: "admin"; id: string };

export interface ContentAuditDetails {
  operationId: AuditedContentOperation;
  actor: ContentAuditActor;
  targetUserId: string;
  targetClientId: string | null;
  conversationId: string | null;
  messageCount: number | null;
}

/** Write exactly one audit row after an audited read has successfully formed
 * its response, but before that response is returned. An audit-store failure
 * is deliberately observable to the caller: returning sensitive content
 * without the mandatory forensic record would be worse than a failed read. */
export async function writeContentAccessAudit(db: D1Database, details: ContentAuditDetails): Promise<void> {
  await insertAuditLogEntry(db, {
    actor_type: details.actor.type,
    actor_id: details.actor.id,
    grant_id: details.actor.type === "oauth_client" ? details.actor.grantId : null,
    action: CONTENT_ROUTES_REQUIRING_AUDIT[details.operationId],
    target_user_id: details.targetUserId,
    target_client_id: details.targetClientId,
    conversation_id: details.conversationId,
    message_count: details.messageCount,
    occurred_at: Date.now(),
  });
}
