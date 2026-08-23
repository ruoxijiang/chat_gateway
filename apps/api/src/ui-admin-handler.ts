// Browser-facing administration stays in the API Worker and deliberately
// reuses the public admin route handlers. The only difference is its proven
// principal: a host-only UI session instead of an externally issued bearer.
import { buildApiError } from "@chat-gateway/core";
import type { Scope } from "@chat-gateway/contracts/auth";
import { handleAuthorizedRequest, jsonError, resolveSessionOwner } from "./router.js";
import { clearRequestGrant, setRequestGrant } from "./request-auth.js";

export async function handleUiAdminRequest(
  request: Request,
  env: Env,
  path: string,
  scope: Extract<Scope, "admin:metadata" | "admin:content">,
): Promise<Response> {
  if (request.method !== "GET") return jsonError(404, buildApiError("not_found", {}).body);
  const session = await resolveSessionOwner(request, env);
  if (session instanceof Response) return session;
  if (!session) return jsonError(401, buildApiError("unauthenticated", {}).body);
  const administrator = await env.DB.prepare("SELECT is_admin, disabled FROM users WHERE id = ?")
    .bind(session.userId).first<{ is_admin: 0 | 1; disabled: 0 | 1 }>();
  if (!administrator || administrator.is_admin !== 1 || administrator.disabled !== 0) {
    return jsonError(403, buildApiError("insufficient_scope", { message: "Administrator privileges are required." }).body);
  }

  // `handleAuthorizedRequest` is intentionally used instead of duplicating
  // public-handler logic. This synthetic request never crosses a network
  // boundary; its narrow, session-verified grant is only for this request.
  const target = new URL(`https://chat-gateway-api.internal${path}`);
  target.search = new URL(request.url).search;
  const internal = new Request(target, { method: "GET" });
  setRequestGrant(internal, { userId: session.userId, clientIds: [], scopes: [scope] });
  try {
    return await handleAuthorizedRequest(internal, env);
  } finally {
    clearRequestGrant(internal);
  }
}
