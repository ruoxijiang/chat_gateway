// T4.3's wire-shape builders (openapi.yaml's Conversation/Message/Contact/
// Attachment schemas) — same one-function-per-shape convention as T4.2's
// client-view.ts, so field mapping lives in exactly one place per entity.
import type { components } from "@chat-gateway/contracts/openapi-types";
import type { AttachmentRow, ContactRow, ConversationRow, MessageRow } from "@chat-gateway/core";

export type ConversationWire = components["schemas"]["Conversation"];
export type MessageWire = components["schemas"]["Message"];
export type ContactWire = components["schemas"]["Contact"];
export type AttachmentWire = components["schemas"]["Attachment"];

export function buildConversationWire(row: ConversationRow): ConversationWire {
  return {
    id: row.id,
    client_id: row.client_id,
    type: row.type,
    external_id: row.external_id,
    display_name: row.display_name,
    participants: JSON.parse(row.participants) as string[],
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Round-2 review (T4.3, 2026-08-19): `row.body` is NOT unconditionally
 * safe to serve verbatim. `messages.body` (schema.sql) doubles as inbound
 * caption storage for non-text rows (wire.ts's `InboundEventEnvelope.
 * message.body` doc comment — a pre-existing T3.4-era choice this function
 * is the first code to ever expose over the wire), but the wire `Message.
 * body` field is contractually "null for attachment messages" (openapi.yaml)
 * — a real conflict, resolved in the wire contract's favor here. */
export function buildMessageWire(row: MessageRow): MessageWire {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    client_id: row.client_id,
    direction: row.direction,
    content_type: row.content_type as MessageWire["content_type"],
    body: row.content_type === "text" ? row.body : null,
    attachment_id: row.attachment_id,
    external_id: row.external_id,
    idempotency_key: row.idempotency_key,
    sent_at: row.sent_at,
    status: row.status,
    created_at: row.created_at,
  };
}

export function buildContactWire(row: ContactRow): ContactWire {
  return {
    id: row.id,
    client_id: row.client_id,
    external_id: row.external_id,
    display_name: row.display_name,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** `platform_ref_blob`/`key_id` are deliberately absent from `AttachmentWire`
 * (openapi.yaml's own schema comment: "the platform CDN reference is
 * encrypted at rest and never returned in plaintext, §12") — enforced the
 * same way `buildClientWire` enforces no credential material: those fields
 * simply have no slot in this function's return type. */
export function buildAttachmentWire(row: AttachmentRow): AttachmentWire {
  return {
    id: row.id,
    client_id: row.client_id,
    r2_key: row.r2_key,
    content_type: row.content_type,
    size_bytes: row.size_bytes,
    created_at: row.created_at,
  };
}
