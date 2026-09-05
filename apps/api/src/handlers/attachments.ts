// T15.6: GET /v1/attachments/{id} — attachment bytes are message content,
// so this handler follows listMessages' authorization and fail-closed audit
// pattern rather than the private browser-only UI attachment route.
import { buildApiError, getAttachment } from "@chat-gateway/core";
import { writeContentAccessAudit } from "../content-audit.js";
import { lookupAuthorizedClient, unauthenticated } from "../handler-helpers.js";
import { getRequestGrant } from "../request-auth.js";
import { jsonError, registerHandler } from "../router.js";

registerHandler("downloadAttachment", async (request, env, params) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  const attachment = await getAttachment(env.DB, params.id!);
  if (!attachment) {
    const err = buildApiError("not_found", {});
    return jsonError(err.status, err.body);
  }

  // `lookupAuthorizedClient` deliberately distinguishes an unknown/other-user
  // attachment (404) from one the same owner has not included in this grant
  // (403 client_not_in_grant). The R2 key is never accepted from the caller.
  const clientOrError = await lookupAuthorizedClient(env, auth, attachment.client_id);
  if (clientOrError instanceof Response) return clientOrError;
  const client = clientOrError;

  const object = await env.MEDIA.get(attachment.r2_key);
  if (!object) {
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }

  // The storage object has been found, but no sensitive bytes leave this
  // Worker until their forensic audit entry has persisted. Test-only grants
  // exist solely in the L1 fixture and never carry a real audit identity.
  if (!auth.testOnly) {
    if (!auth.auditIdentity) {
      const err = buildApiError("internal_error", {});
      return jsonError(err.status, err.body);
    }
    try {
      await writeContentAccessAudit(env.DB, {
        operationId: "downloadAttachment",
        actor: { type: "oauth_client", id: auth.auditIdentity.oauthClientId, grantId: auth.auditIdentity.grantId },
        targetUserId: client.user_id,
        targetClientId: client.id,
        conversationId: null,
        messageCount: null,
      });
    } catch {
      const err = buildApiError("internal_error", {});
      return jsonError(err.status, err.body);
    }
  }

  return new Response(object.body, {
    headers: {
      "content-type": attachment.content_type,
      "content-length": String(attachment.size_bytes),
      "content-disposition": "attachment",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
});
