import { buildApiError, getAttachment, getClient, getConversation, listConversationsForClient, listMessagesForConversation } from "@chat-gateway/core";
import { INLINE_ATTACHMENT_CONTENT_TYPES } from "@chat-gateway/contracts/ui-management";
import { buildConversationWire } from "./conversation-view.js";
import { decodeCursor, encodeCursor } from "./pagination.js";
import { jsonError, resolveSessionOwner } from "./router.js";
import type { MessageRow } from "@chat-gateway/core";

/** This is intentionally a private projection rather than a change to the
 * public Message wire. `messages.body` holds inbound attachment captions in
 * legacy/inbound rows while `caption` is used on outbound rows. */
function inlineMediaKind(contentType: string): "image" | "audio" | "video" | null {
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("audio/")) return "audio";
  if (contentType.startsWith("video/")) return "video";
  return null;
}

async function buildPrivateInboxMessage(env: Env, row: MessageRow) {
  const attachment = row.content_type !== "text";
  const storedAttachment = attachment && row.attachment_id ? await getAttachment(env.DB, row.attachment_id) : null;
  const inline = storedAttachment && (INLINE_ATTACHMENT_CONTENT_TYPES as readonly string[]).includes(storedAttachment.content_type);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    clientId: row.client_id,
    direction: row.direction,
    contentType: row.content_type,
    body: attachment ? null : row.body,
    attachmentId: row.attachment_id,
    attachmentDisposition: storedAttachment ? inline ? "inline" : "attachment" : null,
    inlineMediaKind: inline ? inlineMediaKind(storedAttachment!.content_type) : null,
    caption: attachment ? row.caption ?? row.body : null,
    sentAt: row.sent_at,
    status: row.status,
  };
}

async function owner(request: Request, env: Env) {
  const session = await resolveSessionOwner(request, env);
  if (session instanceof Response) return session;
  if (!session) return jsonError(401, buildApiError("unauthenticated", {}).body);
  return session;
}

function pageRequest(request: Request): { limit: number; cursor?: { createdAt: number; id: string } } | Response {
  const url = new URL(request.url);
  const value = url.searchParams.get("limit");
  const limit = value === null ? 50 : Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return jsonError(400, buildApiError("invalid_request", { message: "limit must be an integer between 1 and 100." }).body);
  }
  const cursorValue = url.searchParams.get("cursor");
  if (cursorValue === null) return { limit };
  const cursor = decodeCursor(cursorValue);
  if (!cursor) return jsonError(400, buildApiError("invalid_cursor", {}).body);
  return { limit, cursor };
}

export async function handleUiClientConversations(request: Request, env: Env, clientId: string): Promise<Response> {
  if (request.method !== "GET") return jsonError(404, buildApiError("not_found", {}).body);
  const session = await owner(request, env);
  if (session instanceof Response) return session;
  const client = await getClient(env.DB, clientId);
  if (!client || client.user_id !== session.userId) return jsonError(404, buildApiError("not_found", {}).body);
  const page = pageRequest(request);
  if (page instanceof Response) return page;
  const fetched = await listConversationsForClient(env.DB, clientId, {
    ...(page.cursor ? { afterCreatedAt: page.cursor.createdAt, afterId: page.cursor.id } : {}),
    limit: page.limit + 1,
  });
  const hasMore = fetched.length > page.limit;
  const rows = fetched.slice(0, page.limit);
  const last = rows.at(-1);
  return Response.json({
    data: rows.map(buildConversationWire),
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
  });
}

export async function handleUiConversationMessages(request: Request, env: Env, conversationId: string): Promise<Response> {
  if (request.method !== "GET") return jsonError(404, buildApiError("not_found", {}).body);
  const session = await owner(request, env);
  if (session instanceof Response) return session;
  const conversation = await getConversation(env.DB, conversationId);
  if (!conversation) return jsonError(404, buildApiError("not_found", {}).body);
  const client = await getClient(env.DB, conversation.client_id);
  if (!client || client.user_id !== session.userId) return jsonError(404, buildApiError("not_found", {}).body);
  const page = pageRequest(request);
  if (page instanceof Response) return page;
  const fetched = await listMessagesForConversation(env.DB, conversationId, {
    ...(page.cursor ? { beforeSentAt: page.cursor.createdAt, beforeId: page.cursor.id } : {}),
    limit: page.limit + 1,
  });
  const hasMore = fetched.length > page.limit;
  const rows = fetched.slice(0, page.limit);
  const last = rows.at(-1);
  return Response.json({
    data: await Promise.all(rows.map((row) => buildPrivateInboxMessage(env, row))),
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor({ createdAt: last.sent_at, id: last.id }) : null,
    history_complete: false,
  });
}
