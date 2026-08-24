import { buildApiError, upsertUserDisclosureAck } from "@chat-gateway/core";
import { jsonError, resolveSessionOwner } from "./router.js";
import { requireUiCsrf } from "./ui-csrf.js";
import {
  WECHAT_PAIRING_DISCLOSURE_KEY,
  WECHAT_PAIRING_DISCLOSURE_TEXT,
  WECHAT_PAIRING_DISCLOSURE_VERSION,
} from "./pairing-disclosure.js";

/** Private session endpoint: the browser can acknowledge the exact warning
 * it displays, while the API Worker remains the only writer of the durable
 * pre-pairing gate. */
export async function handleUiWechatPairingDisclosure(request: Request, env: Env): Promise<Response> {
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
  let body: { acknowledged?: unknown; text_version?: unknown };
  try { body = await request.json(); } catch {
    const err = buildApiError("invalid_request", { message: "request body must be JSON" });
    return jsonError(err.status, err.body);
  }
  if (body.acknowledged !== true || body.text_version !== WECHAT_PAIRING_DISCLOSURE_VERSION) {
    const err = buildApiError("invalid_request", { message: "the current WeChat pairing disclosure must be acknowledged" });
    return jsonError(err.status, err.body);
  }
  await upsertUserDisclosureAck(env.DB, {
    user_id: session.userId,
    disclosure_key: WECHAT_PAIRING_DISCLOSURE_KEY,
    text_version: WECHAT_PAIRING_DISCLOSURE_VERSION,
    acked_at: Date.now(),
  });
  return Response.json({ disclosure_key: WECHAT_PAIRING_DISCLOSURE_KEY, text_version: WECHAT_PAIRING_DISCLOSURE_VERSION, text: WECHAT_PAIRING_DISCLOSURE_TEXT });
}
