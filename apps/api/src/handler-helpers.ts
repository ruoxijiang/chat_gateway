// Shared across every T4.2/T4.3 REST handler (clients.ts, conversations.ts,
// media.ts) — extracted out of clients.ts (T4.2) when T4.3 needed the exact
// same error-envelope/lookup helpers for conversation- and message-scoped
// routes, rather than duplicating them a second time.
import {
  buildApiError,
  getClient as getClientRow,
  getConversation as getConversationRow,
  type ClientRow,
  type ConversationRow,
} from "@chat-gateway/core";
import { WIRE_TO_API_ERROR_CODE, type WireError } from "@chat-gateway/contracts/wire";
import { jsonError } from "./router.js";
import { grantIncludesClient, type AuthorizationGrant } from "@chat-gateway/core/auth";

export function unauthenticated(): Response {
  const err = buildApiError("unauthenticated", {});
  return jsonError(err.status, err.body);
}

export function notFound(): Response {
  const err = buildApiError("not_found", {});
  return jsonError(err.status, err.body);
}

export function clientNotInGrant(): Response {
  const err = buildApiError("client_not_in_grant", {});
  return jsonError(err.status, err.body);
}

export function badRequest(message: string): Response {
  const err = buildApiError("invalid_request", { message });
  return jsonError(err.status, err.body);
}

/** The DO/adapter half of the error taxonomy (`ERROR_CODE_OWNERSHIP`'s
 * `"wire"` layer) — every RPC's `ok: false` branch renders through this,
 * never a bespoke per-handler mapping. */
export function wireErrorResponse(error: WireError): Response {
  const code = WIRE_TO_API_ERROR_CODE[error.code];
  const options = {
    ...(error.detail !== undefined ? { message: error.detail } : {}),
    ...(error.retryAfterMs !== undefined ? { details: { retry_after_ms: error.retryAfterMs } } : {}),
  };
  const err = buildApiError(code, options);
  const headers = error.retryAfterMs === undefined
    ? undefined
    : { "Retry-After": String(Math.max(1, Math.ceil(error.retryAfterMs / 1_000))) };
  return jsonError(err.status, err.body, headers);
}

export function jsonOk(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Ownership (`row.user_id === grant.userId`) and grant-enumeration
 * (`clientId ∈ grant.clientIds`) are independent checks — a real client of
 * this user's that the grant simply doesn't name is `403`, not `404` (§7:
 * the two are deliberately distinguishable codes, unlike ownership itself).
 * Returns the row on success, or the `Response` to return immediately
 * otherwise. */
export async function lookupAuthorizedClient(
  env: Env,
  auth: AuthorizationGrant,
  clientId: string,
): Promise<ClientRow | Response> {
  const row = await getClientRow(env.DB, clientId);
  if (!row || row.user_id !== auth.userId) return notFound();
  if (!grantIncludesClient(auth, clientId)) return clientNotInGrant();
  return row;
}

/** T4.3's equivalent for the four conversation-scoped routes
 * (listMessages/sendMessage/setTyping/listContacts). A conversation has no
 * `user_id` of its own — ownership/grant is always the *owning client's*,
 * resolved via `conversation.client_id` — so this returns both rows: the
 * handler needs the client row anyway (for `clientSessionStub`/health/R2
 * keys), and re-fetching it a second time would be wasted work.
 *
 * `docs/contracts/README.md`'s C1.4 T4.3 correction note (2026-08-19)
 * settles what an unknown `{id}` means here: always `404 not_found`, never
 * `422 conversation_origination_unsupported` — a `conversations` row is only
 * ever created by inbound observation (T3.4), and the path segment is
 * always an internal UUID, never a platform identity, so there is no
 * "unobserved identity" case for this lookup to distinguish from "unknown
 * row" at all. */
export async function lookupAuthorizedConversation(
  env: Env,
  auth: AuthorizationGrant,
  conversationId: string,
): Promise<{ conversation: ConversationRow; client: ClientRow } | Response> {
  const conversation = await getConversationRow(env.DB, conversationId);
  if (!conversation) return notFound();
  const clientOrError = await lookupAuthorizedClient(env, auth, conversation.client_id);
  if (clientOrError instanceof Response) return clientOrError;
  return { conversation, client: clientOrError };
}
