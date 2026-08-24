import { buildApiError, getClient } from "@chat-gateway/core";
import { buildClientWire } from "./client-view.js";
import { deleteClientForUser } from "./handlers/clients.js";
import { wireErrorResponse } from "./handler-helpers.js";
import { hasCurrentWechatPairingDisclosure } from "./pairing-disclosure.js";
import { clientSessionStub, jsonError, resolveSessionOwner } from "./router.js";
import { requireUiCsrf } from "./ui-csrf.js";

async function ownedClient(request: Request, env: Env, clientId: string) {
  const session = await resolveSessionOwner(request, env);
  if (session instanceof Response) return session;
  if (!session) {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }
  const client = await getClient(env.DB, clientId);
  if (!client || client.user_id !== session.userId) {
    const err = buildApiError("not_found", {});
    return jsonError(err.status, err.body);
  }
  return { session, client };
}

export async function handleUiDeleteClient(request: Request, env: Env, clientId: string): Promise<Response> {
  if (request.method !== "DELETE") return jsonError(404, buildApiError("not_found", {}).body);
  const resolved = await ownedClient(request, env, clientId);
  if (resolved instanceof Response) return resolved;
  const csrf = requireUiCsrf(request);
  if (csrf) return csrf;
  return deleteClientForUser(env, resolved.client);
}

export async function handleUiRepairClient(request: Request, env: Env, clientId: string): Promise<Response> {
  if (request.method !== "POST") return jsonError(404, buildApiError("not_found", {}).body);
  const resolved = await ownedClient(request, env, clientId);
  if (resolved instanceof Response) return resolved;
  const csrf = requireUiCsrf(request);
  if (csrf) return csrf;
  if (!await hasCurrentWechatPairingDisclosure(env.DB, resolved.session.userId)) {
    const err = buildApiError("invalid_request", { message: "Acknowledge the current WeChat pairing risk disclosure before re-pairing." });
    return jsonError(err.status, err.body);
  }
  const stub = clientSessionStub(env, clientId);
  const begin = await stub.beginPairing({ clientId, initiatedByUserId: resolved.session.userId });
  if (!begin.ok) return wireErrorResponse(begin.error);
  const health = await stub.getHealth({ clientId });
  if (!health.ok) return wireErrorResponse(health.error);
  // beginPairing() persists the new lifecycle state in D1. Re-read it rather
  // than returning `resolved.client`, which is the pre-repair row and can
  // still say "connected" even though a fresh pairing session is active.
  const refreshed = await getClient(env.DB, clientId);
  if (!refreshed || refreshed.user_id !== resolved.session.userId) {
    const err = buildApiError("not_found", {});
    return jsonError(err.status, err.body);
  }
  return Response.json(buildClientWire(refreshed, health.health), {
    status: 201,
    headers: { Location: `/v1/clients/${clientId}/pairing/events?pairing_session_id=${encodeURIComponent(begin.pairingSessionId)}` },
  });
}
