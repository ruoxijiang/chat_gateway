// T10.2 — private browser-session counterpart to the OAuth-only public
// verify-code route. It preserves C1.2's bearer boundary while allowing the
// session-authenticated pairing UI to unblock its own live DO session.
import { buildApiError, getClient } from "@chat-gateway/core";
import { wireErrorResponse } from "./handler-helpers.js";
import { clientSessionStub, jsonError, resolveSessionOwner } from "./router.js";
import { requireUiCsrf } from "./ui-csrf.js";

export async function handleUiVerifyCode(request: Request, env: Env, clientId: string): Promise<Response> {
  if (request.method !== "POST") {
    const err = buildApiError("not_found", { message: "No such route." });
    return jsonError(err.status, err.body);
  }
  const session = await resolveSessionOwner(request, env);
  if (session instanceof Response) return session;
  if (!session) {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }
  const csrf = requireUiCsrf(request);
  if (csrf) return csrf;
  const client = await getClient(env.DB, clientId);
  if (!client || client.user_id !== session.userId) {
    const err = buildApiError("not_found", {});
    return jsonError(err.status, err.body);
  }
  let body: { code?: unknown; pairing_session_id?: unknown };
  try { body = await request.json(); } catch {
    const err = buildApiError("invalid_request", { message: "request body must be JSON" });
    return jsonError(err.status, err.body);
  }
  if (typeof body.code !== "string" || body.code.length < 1 || body.code.length > 32 || typeof body.pairing_session_id !== "string") {
    const err = buildApiError("invalid_request", { message: "code and pairing_session_id are required" });
    return jsonError(err.status, err.body);
  }
  const result = await clientSessionStub(env, clientId).submitVerifyCode({ clientId, pairingSessionId: body.pairing_session_id, code: body.code });
  if (!result.ok) return wireErrorResponse(result.error);
  return new Response(null, { status: 202 });
}
