// T8.2 — cross-user administration. The router already applies the distinct
// admin:metadata/admin:content scopes; these handlers intentionally do not
// apply a normal grant's clientIds because admin routes address users outside
// the administrator's own consented client set.
import {
  getClient,
  getConversation,
  listClientsForUser,
  listConversationsForClient,
  listMessagesForConversation,
  type UserRow,
} from "@chat-gateway/core";
import { buildApiError } from "@chat-gateway/core/errors";
import type { components } from "@chat-gateway/contracts/openapi-types";
import { buildConversationWire, buildMessageWire } from "../conversation-view.js";
import { writeContentAccessAudit } from "../content-audit.js";
import { badRequest, jsonOk, notFound, unauthenticated } from "../handler-helpers.js";
import { decodeCursor, encodeCursor } from "../pagination.js";
import { getRequestGrant } from "../request-auth.js";
import { jsonError, registerHandler } from "../router.js";

function paging(request: Request): { limit: number; cursor?: { createdAt: number; id: string } } | Response {
  const url = new URL(request.url);
  const limitValue = url.searchParams.get("limit");
  const limit = limitValue === null ? 50 : Number(limitValue);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return badRequest("limit must be an integer between 1 and 100.");
  const cursorValue = url.searchParams.get("cursor");
  if (cursorValue === null) return { limit };
  const cursor = decodeCursor(cursorValue);
  if (!cursor) {
    const err = buildApiError("invalid_cursor", {});
    return jsonError(err.status, err.body);
  }
  return { limit, cursor };
}

async function targetUserExists(db: D1Database, userId: string): Promise<boolean> {
  return !!await db.prepare("SELECT 1 FROM users WHERE id = ?").bind(userId).first();
}

async function requireAdmin(request: Request, env: Env) {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();
  const actor = await env.DB.prepare("SELECT is_admin, disabled FROM users WHERE id = ?").bind(auth.userId).first<{ is_admin: 0 | 1; disabled: 0 | 1 }>();
  if (actor?.is_admin === 1 && actor.disabled === 0) return auth;
  const err = buildApiError("insufficient_scope", { message: "Administrator privileges are required." });
  return jsonError(err.status, err.body);
}

registerHandler("adminListUsers", async (request, env) => {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  const options = paging(request);
  if (options instanceof Response) return options;
  const rows = await (options.cursor
    ? env.DB.prepare("SELECT id, email, is_admin, created_at, updated_at FROM users WHERE (created_at, id) > (?, ?) ORDER BY created_at ASC, id ASC LIMIT ?").bind(options.cursor.createdAt, options.cursor.id, options.limit + 1)
    : env.DB.prepare("SELECT id, email, is_admin, created_at, updated_at FROM users ORDER BY created_at ASC, id ASC LIMIT ?").bind(options.limit + 1)
  ).all<UserRow>();
  const hasMore = rows.results.length > options.limit;
  const page = rows.results.slice(0, options.limit);
  const last = page.at(-1);
  const body: components["schemas"]["UserPage"] = {
    data: page.map((row) => ({ ...row, is_admin: row.is_admin === 1 })),
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
  };
  return jsonOk(200, body);
});

registerHandler("adminListUserClients", async (request, env, params) => {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  const userId = params.id!;
  if (!await targetUserExists(env.DB, userId)) return notFound();
  const options = paging(request);
  if (options instanceof Response) return options;
  const rows = await listClientsForUser(env.DB, userId, {
    ...(options.cursor ? { afterCreatedAt: options.cursor.createdAt, afterId: options.cursor.id } : {}), limit: options.limit + 1,
  });
  const hasMore = rows.length > options.limit;
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  const body: components["schemas"]["AdminClientPage"] = {
    data: page.map((client) => ({
      id: client.id, user_id: client.user_id, platform: client.platform as "wechat" | "whatsapp" | "telegram",
      status: client.status, label: client.label, ilink_bot_id: client.ilink_bot_id, ilink_user_id: client.ilink_user_id,
      allow_from: JSON.parse(client.allow_from) as string[], last_successful_poll_at: client.last_successful_poll_at,
      consecutive_failures: client.consecutive_failures, last_error_code: client.last_error_code,
      health_updated_at: client.health_updated_at, created_at: client.created_at, updated_at: client.updated_at,
    })),
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
  };
  return jsonOk(200, body);
});

registerHandler("adminListUserConversations", async (request, env, params) => {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  const userId = params.id!;
  const client = await getClient(env.DB, params.cid!);
  if (!client || client.user_id !== userId) return notFound();
  const options = paging(request);
  if (options instanceof Response) return options;
  const rows = await listConversationsForClient(env.DB, client.id, {
    ...(options.cursor ? { afterCreatedAt: options.cursor.createdAt, afterId: options.cursor.id } : {}), limit: options.limit + 1,
  });
  const hasMore = rows.length > options.limit;
  const page = rows.slice(0, options.limit);
  try {
    await writeContentAccessAudit(env.DB, {
      operationId: "adminListUserConversations", actor: { type: "admin", id: auth.userId }, targetUserId: userId,
      targetClientId: client.id, conversationId: null, messageCount: null,
    });
  } catch {
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }
  const last = page.at(-1);
  const body: components["schemas"]["ConversationPage"] = {
    data: page.map(buildConversationWire), has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
  };
  return jsonOk(200, body);
});

registerHandler("adminListUserMessages", async (request, env, params) => {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  const userId = params.id!;
  const client = await getClient(env.DB, params.cid!);
  const conversation = await getConversation(env.DB, params.cvid!);
  if (!client || client.user_id !== userId || !conversation || conversation.client_id !== client.id) return notFound();
  const options = paging(request);
  if (options instanceof Response) return options;
  const rows = await listMessagesForConversation(env.DB, conversation.id, {
    ...(options.cursor ? { beforeSentAt: options.cursor.createdAt, beforeId: options.cursor.id } : {}), limit: options.limit + 1,
  });
  const hasMore = rows.length > options.limit;
  const page = rows.slice(0, options.limit);
  try {
    await writeContentAccessAudit(env.DB, {
      operationId: "adminListUserMessages", actor: { type: "admin", id: auth.userId }, targetUserId: userId,
      targetClientId: client.id, conversationId: conversation.id, messageCount: page.length,
    });
  } catch {
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }
  const last = page.at(-1);
  const body: components["schemas"]["MessagePage"] = {
    data: page.map(buildMessageWire), has_more: hasMore, history_complete: false,
    next_cursor: hasMore && last ? encodeCursor({ createdAt: last.sent_at, id: last.id }) : null,
  };
  return jsonOk(200, body);
});
