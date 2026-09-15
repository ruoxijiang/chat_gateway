// T4.3: GET /v1/clients/{id}/conversations, GET/POST /v1/conversations/{id}/
// messages, POST /v1/conversations/{id}/typing, GET /v1/conversations/{id}/
// contacts (design-spec §8, §5, §6).
//
// Auth follows T4.2's clients.ts pattern exactly (provider-backed request context);
// conversation-scoped routes resolve ownership/grant via the *owning
// client*, through handler-helpers.ts's `lookupAuthorizedConversation` — see
// that function's own doc comment for why an unobserved `{id}` is always
// `404`, never `422 conversation_origination_unsupported` (contracts/auth.ts's
// T4.3 correction note has the full reasoning).
//
// listConversations/listContacts are pure D1 reads (no DO wake-up) except
// when `refresh=true` — wire.ts's own header on `ClientSessionRpc`:
// "routing a plain history read through a DO wakes an object and bills
// wall-clock for it (§4.2)." sendMessage/setTyping always go through the
// DO (§4: "the API Worker never talks to a platform directly").
import {
  ACTIVE_INTERACTION_TTL_MS,
  getAttachment,
  getMessage,
  getMessageByIdempotencyKey,
  listContactsByExternalIds,
  listConversationsForClient,
  listMessagesForConversation,
  type MessageRow,
} from "@chat-gateway/core";
import { buildApiError } from "@chat-gateway/core/errors";
import { checkCapability } from "@chat-gateway/core/capability-gate";
import type { OutboundContent } from "@chat-gateway/contracts/adapter";
import type { ClientSessionRpc } from "@chat-gateway/contracts/wire";
import type { components } from "@chat-gateway/contracts/openapi-types";
import { buildContactWire, buildConversationWire, buildMessageWire } from "../conversation-view.js";
import { writeContentAccessAudit } from "../content-audit.js";
import { getRequestGrant } from "../request-auth.js";
import {
  badRequest,
  jsonOk,
  lookupAuthorizedClient,
  lookupAuthorizedConversation,
  notFound,
  unauthenticated,
  wireErrorResponse,
} from "../handler-helpers.js";
import { decodeCursor, encodeCursor } from "../pagination.js";
import { clientSessionStub, jsonError, registerHandler } from "../router.js";

/** A successful fresh inline platform send opens a bounded reply window.
 * This is deliberately best-effort: the send has already been committed by
 * the owning DO, so an interest-registration transport failure must not turn
 * a 202 receipt into an error or weaken idempotent replay semantics. */
export async function registerSuccessfulSendReplyWindow(
  session: Pick<ClientSessionRpc, "registerInterest">,
  clientId: string,
): Promise<void> {
  try {
    await session.registerInterest({ clientId, ttlMs: ACTIVE_INTERACTION_TTL_MS });
  } catch {
    // The next ordinary scheduler cycle remains correct; this only affects
    // responsiveness/cost tier, never message acceptance or durability.
  }
}

function parseLimit(url: URL): number | Response {
  let limit = 50;
  const limitParam = url.searchParams.get("limit");
  if (limitParam !== null) {
    const parsed = Number(limitParam);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      return badRequest("limit must be an integer between 1 and 100.");
    }
    limit = parsed;
  }
  return limit;
}

function parseCursor(url: URL): { createdAt: number; id: string } | undefined | Response {
  const cursorParam = url.searchParams.get("cursor");
  if (cursorParam === null) return undefined;
  const decoded = decodeCursor(cursorParam);
  if (!decoded) {
    const err = buildApiError("invalid_cursor");
    return jsonError(err.status, err.body);
  }
  return decoded;
}

registerHandler("listConversations", async (request, env, params) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  const clientId = params.id!;
  const rowOrError = await lookupAuthorizedClient(env, auth, clientId);
  if (rowOrError instanceof Response) return rowOrError;

  const url = new URL(request.url);
  const limit = parseLimit(url);
  if (limit instanceof Response) return limit;
  const cursor = parseCursor(url);
  if (cursor instanceof Response) return cursor;

  const refresh = url.searchParams.get("refresh") === "true";
  if (refresh) {
    // capabilities.roster is false for every adapter this codebase has
    // (WeChat, MockAdapter's default — mock-adapter.ts's WECHAT_CAPABILITIES)
    // — a live upstream roster query is genuinely unbuildable without a
    // platform that has one, and no DO RPC exists to serve it (deliberately:
    // wire.ts's own header keeps plain reads off ClientSessionRpc). This
    // branch is therefore only ever reachable as capability_unsupported
    // today; a future roster:true adapter would need a live-query RPC
    // (analogous to listContactsLive) that does not exist yet — disclosed
    // here, not silently left as a TODO.
    const healthResult = await clientSessionStub(env, clientId).getHealth({ clientId });
    if (!healthResult.ok) return wireErrorResponse(healthResult.error);
    const capabilityError = checkCapability(healthResult.health.capabilities, "roster");
    if (capabilityError) return jsonError(capabilityError.status, capabilityError.body);
  }

  const fetched = await listConversationsForClient(env.DB, clientId, {
    ...(cursor ? { afterCreatedAt: cursor.createdAt, afterId: cursor.id } : {}),
    limit: limit + 1,
  });
  const hasMore = fetched.length > limit;
  const page = fetched.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null;

  const body: components["schemas"]["ConversationPage"] = {
    data: page.map(buildConversationWire),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
  return jsonOk(200, body);
});

registerHandler("listMessages", async (request, env, params) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  const conversationId = params.id!;
  const authorizedConversation = await lookupAuthorizedConversation(env, auth, conversationId);
  if (authorizedConversation instanceof Response) return authorizedConversation;

  const url = new URL(request.url);
  const limit = parseLimit(url);
  if (limit instanceof Response) return limit;
  const cursor = parseCursor(url);
  if (cursor instanceof Response) return cursor;

  const fetched = await listMessagesForConversation(env.DB, conversationId, {
    ...(cursor ? { beforeSentAt: cursor.createdAt, beforeId: cursor.id } : {}),
    limit: limit + 1,
  });
  const hasMore = fetched.length > limit;
  const page = fetched.slice(0, limit);
  const last = page[page.length - 1];
  // Cursor walks strictly older (sent_at DESC) — see listMessagesForConversation's
  // own comment for why pagination.ts's Cursor{createdAt, id} carries sent_at
  // here under that field name.
  const nextCursor = hasMore && last ? encodeCursor({ createdAt: last.sent_at, id: last.id }) : null;

  // Correction (T4.3, 2026-08-19, implementation-plan.md): unconditionally
  // false. This route never calls the adapter's fetchHistory (no DO RPC
  // wires it — same "served from D1 instead" reasoning as listConversations)
  // so nothing here can ever confirm reaching the true start of the
  // conversation, even for a hypothetical capabilities.history:true adapter.
  // A future backfill task earns `true` only after actually wiring that
  // query; claiming it now would be exactly the "empty list implying no
  // messages" false confidence §6/MessagePage.history_complete exists to
  // prevent.
  const body: components["schemas"]["MessagePage"] = {
    data: page.map(buildMessageWire),
    next_cursor: nextCursor,
    has_more: hasMore,
    history_complete: false,
  };
  // Every real OAuth content read writes its forensic row before any message
  // body is returned. The suite's provider-only fixture credentials cannot
  // exist in deployment and deliberately skip persistence.
  if (!auth.testOnly) {
    if (!auth.auditIdentity) {
      const err = buildApiError("internal_error", {});
      return jsonError(err.status, err.body);
    }
    try {
      await writeContentAccessAudit(env.DB, {
        operationId: "listMessages",
        actor: { type: "oauth_client", id: auth.auditIdentity.oauthClientId, grantId: auth.auditIdentity.grantId },
        targetUserId: authorizedConversation.client.user_id,
        targetClientId: authorizedConversation.client.id,
        conversationId,
        messageCount: page.length,
      });
    } catch {
      // Fail closed: returning message bodies without the required forensic
      // record would defeat the point of the audit trail.
      const err = buildApiError("internal_error", {});
      return jsonError(err.status, err.body);
    }
  }
  return jsonOk(200, body);
});

/** A replay must match on *both* content and the conversation it targets —
 * `messages.idempotency_key` is unique per client only (schema.sql), not per
 * (client, conversation), so a caller reusing a key against a different
 * conversation is a real conflict, not a valid replay, even if the content
 * happens to be byte-identical.
 *
 * Round-1 review (T4.3, 2026-08-19): the attachment branch originally
 * compared only `type`/`attachment_id`, silently treating a caption-only
 * difference as a matching replay — a caller retrying the same attachment
 * with a *different* caption got the original receipt back with no
 * indication their new caption was never sent. Fixed by persisting
 * `caption` (`messages.caption`, schema.sql's own "Correction" comment) and
 * comparing it here too. */
function sendMatchesReplay(
  row: MessageRow,
  conversationId: string,
  content: components["schemas"]["SendMessageRequest"]["content"],
): boolean {
  if (row.conversation_id !== conversationId) return false;
  if (content.type === "text") return row.content_type === "text" && row.body === content.text;
  return (
    row.content_type === content.type &&
    row.attachment_id === content.attachment_id &&
    row.caption === (content.caption ?? null)
  );
}

registerHandler("sendMessage", async (request, env, params, body) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  const idempotencyKey = request.headers.get("Idempotency-Key");
  if (!idempotencyKey) {
    const err = buildApiError("idempotency_key_required");
    return jsonError(err.status, err.body);
  }

  const conversationId = params.id!;
  const rowOrError = await lookupAuthorizedConversation(env, auth, conversationId);
  if (rowOrError instanceof Response) return rowOrError;
  const { client } = rowOrError;

  const req = body as components["schemas"]["SendMessageRequest"];

  // Both idempotency_key_required and idempotency_key_conflict are decided
  // at this edge, before any RPC (wire.ts's SendArgs doc comment) — a
  // matching replay short-circuits entirely (no DO wake-up, no second
  // adapter.sendMessage call; T4.3's own "Tests first").
  const existing = await getMessageByIdempotencyKey(env.DB, client.id, idempotencyKey);
  if (existing) {
    if (!sendMatchesReplay(existing, conversationId, req.content)) {
      const err = buildApiError("idempotency_key_conflict");
      return jsonError(err.status, err.body);
    }
    return jsonOk(202, buildMessageWire(existing));
  }

  let outboundContent: OutboundContent;
  if (req.content.type === "text") {
    outboundContent = { type: "text", text: req.content.text };
  } else {
    const attachment = await getAttachment(env.DB, req.content.attachment_id);
    if (!attachment || attachment.client_id !== client.id) return notFound();
    outboundContent = {
      type: req.content.type,
      attachment: {
        id: attachment.id,
        contentType: attachment.content_type,
        sizeBytes: attachment.size_bytes,
        ...(attachment.file_name ? { fileName: attachment.file_name } : {}),
        r2Key: attachment.r2_key,
      },
      ...(req.content.caption !== undefined ? { caption: req.content.caption } : {}),
    };
  }

  const session = clientSessionStub(env, client.id);
  const result = await session.send({
    clientId: client.id,
    conversationId,
    content: outboundContent,
    idempotencyKey,
  });
  if (!result.ok) return wireErrorResponse(result.error);

  const row = await getMessage(env.DB, result.messageId);
  if (!row) throw new Error("sendMessage: DO reported success but the message row is missing");
  // A queued fallback has not reached the platform yet. Its successful retry
  // renews interaction inside ClientSessionDO; do not make this early API
  // receipt look like a delivered gateway message.
  if (!result.deduplicated && !result.queued) {
    await registerSuccessfulSendReplyWindow(session, client.id);
  }
  return jsonOk(202, buildMessageWire(row));
});

registerHandler("setTyping", async (request, env, params, body) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  const conversationId = params.id!;
  const rowOrError = await lookupAuthorizedConversation(env, auth, conversationId);
  if (rowOrError instanceof Response) return rowOrError;
  const { client } = rowOrError;

  const req = body as components["schemas"]["TypingRequest"];
  const result = await clientSessionStub(env, client.id).setTyping({
    clientId: client.id,
    conversationId,
    on: req.on,
  });
  if (!result.ok) return wireErrorResponse(result.error);

  return new Response(null, { status: 204 });
});

registerHandler("listContacts", async (request, env, params) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  const conversationId = params.id!;
  const rowOrError = await lookupAuthorizedConversation(env, auth, conversationId);
  if (rowOrError instanceof Response) return rowOrError;
  const { conversation, client } = rowOrError;

  const url = new URL(request.url);
  const limit = parseLimit(url);
  if (limit instanceof Response) return limit;
  const cursor = parseCursor(url);
  if (cursor instanceof Response) return cursor;

  const externalIds = JSON.parse(conversation.participants) as string[];
  const fetched = await listContactsByExternalIds(env.DB, client.id, externalIds, {
    ...(cursor ? { afterCreatedAt: cursor.createdAt, afterId: cursor.id } : {}),
    limit: limit + 1,
  });
  const hasMore = fetched.length > limit;
  const page = fetched.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null;

  const responseBody: components["schemas"]["ContactPage"] = {
    data: page.map(buildContactWire),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
  return jsonOk(200, responseBody);
});
