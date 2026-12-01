// T15.6: GET /v1/attachments/{id} — attachment bytes are message content,
// so this handler follows listMessages' authorization and fail-closed audit
// pattern rather than the private browser-only UI attachment route.
import { buildApiError, getAttachment } from "@chat-gateway/core";
import { writeContentAccessAudit } from "../content-audit.js";
import { lookupAuthorizedClient, unauthenticated } from "../handler-helpers.js";
import { getRequestGrant } from "../request-auth.js";
import { jsonError, registerHandler } from "../router.js";
import { MAX_INLINE_MEDIA_BYTES } from "@chat-gateway/contracts/media";
import { notFound, badRequest, jsonOk } from "../handler-helpers.js";

async function tokenDigest(token: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))].map(b => b.toString(16).padStart(2, "0")).join("");
}

function attachmentResponse(object: R2ObjectBody, attachment: { content_type: string; size_bytes: number }): Response {
  return new Response(object.body, { headers: {
    "content-type": attachment.content_type, "content-length": String(attachment.size_bytes),
    "content-disposition": "attachment", "cache-control": "private, no-store", "x-content-type-options": "nosniff",
  } });
}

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

  const delivery = new URL(request.url).searchParams.get("delivery");
  if (delivery !== null && delivery !== "auto" && delivery !== "link") return badRequest("delivery must be auto or link.");
  const object = await env.MEDIA.head(attachment.r2_key);
  if (!object || object.size !== attachment.size_bytes) {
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

  if (delivery === "link" || (delivery === "auto" && attachment.size_bytes > MAX_INLINE_MEDIA_BYTES)) {
    if (!auth.auditIdentity) return unauthenticated();
    const id = crypto.randomUUID();
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, "0")).join("");
    const expiresAt = Date.now() + 5 * 60 * 1000;
    await env.DB.prepare("DELETE FROM media_download_sessions WHERE expires_at <= ?").bind(Date.now()).run();
    await env.DB.prepare("INSERT INTO media_download_sessions (id, attachment_id, grant_id, token_digest, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, attachment.id, auth.auditIdentity.grantId, await tokenDigest(token), expiresAt).run();
    const url = new URL(`/v1/attachments/${encodeURIComponent(attachment.id)}/downloads/${id}`, env.API_PUBLIC_ORIGIN ?? new URL(request.url).origin);
    return jsonOk(200, { id: attachment.id, content_type: attachment.content_type, size_bytes: attachment.size_bytes,
      download_url: url.toString(), download_capability: `Bearer ${token}`, expires_at: expiresAt }, { "x-attachment-delivery": "capability", "cache-control": "private, no-store" });
  }
  const body = await env.MEDIA.get(attachment.r2_key);
  if (!body) return jsonError(500, buildApiError("internal_error", {}).body);
  return attachmentResponse(body, attachment);
});

registerHandler("consumeAttachmentDownload", async (request, env, params) => {
  const token = /^Bearer ([a-f0-9]{64})$/u.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return notFound();
  // The capability never widens its original grant, and security actions take
  // effect even after issuance. No caller-selected R2 key/user is accepted.
  const session = await env.DB.prepare(`
    SELECT d.id, g.id AS grant_id, g.oauth_client_id, g.user_id
      FROM media_download_sessions d
      JOIN attachments a ON a.id = d.attachment_id
      JOIN clients c ON c.id = a.client_id
      JOIN oauth_grants g ON g.id = d.grant_id AND g.user_id = c.user_id
      JOIN users u ON u.id = g.user_id
      JOIN oauth_grant_clients gc ON gc.grant_id = g.id AND gc.client_id = c.id
     WHERE d.id = ? AND d.attachment_id = ? AND d.token_digest = ?
       AND d.expires_at > ? AND d.claimed_at IS NULL
       AND g.revoked_at IS NULL AND u.disabled = 0
       AND g.session_version = u.session_version
       AND EXISTS (SELECT 1 FROM json_each(g.scopes) WHERE value = 'messages:read')
  `).bind(params.downloadId!, params.id!, await tokenDigest(token), Date.now())
    .first<{ id: string; grant_id: string; oauth_client_id: string; user_id: string }>();
  if (!session) return notFound();
  const attachment = await getAttachment(env.DB, params.id!);
  if (!attachment || !await env.MEDIA.head(attachment.r2_key)) return notFound();
  const claim = await env.DB.prepare("UPDATE media_download_sessions SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL AND expires_at > ?")
    .bind(Date.now(), session.id, Date.now()).run();
  if (claim.meta.changes !== 1) return notFound();
  // Persist the audit before opening/returning the sensitive body. A failed
  // audit consumes the capability but never discloses the file.
  try {
    await writeContentAccessAudit(env.DB, { operationId: "consumeAttachmentDownload",
      actor: { type: "oauth_client", id: session.oauth_client_id, grantId: session.grant_id },
      targetUserId: session.user_id, targetClientId: attachment.client_id, conversationId: null, messageCount: null });
  } catch { return jsonError(500, buildApiError("internal_error", {}).body); }
  const object = await env.MEDIA.get(attachment.r2_key);
  if (!object) return notFound();
  return attachmentResponse(object, attachment);
});
