// T4.3: POST /v1/media (design-spec §8, §10, §14).
//
// Multipart, not JSON — router.ts's handleRequest() only parses/validates a
// body for operations listed in request-validation.ts's REQUEST_SCHEMAS,
// and uploadMedia is deliberately absent from that list (T4.1's file
// header) — `body` arrives as `undefined` here and this handler reads the
// request itself via `request.formData()`.
//
// Reaches the adapter via the DO's `uploadMedia` RPC (wire.ts's
// `UploadMediaArgs` doc comment has the full "why a DO RPC at all" reasoning
// — this is not optional plumbing, it is what "the API Worker never talks
// to a platform directly" (§4) requires even for MockAdapter, which itself
// needs no credential). R2 persistence and the `attachments` D1 row are this
// handler's own job, not the DO's — `env.MEDIA` is a Worker-level binding.
import { buildApiError, insertAttachment, type AttachmentRow } from "@chat-gateway/core";
import { buildAttachmentWire } from "../conversation-view.js";
import { getRequestGrant } from "../request-auth.js";
import { badRequest, jsonOk, lookupAuthorizedClient, unauthenticated, wireErrorResponse } from "../handler-helpers.js";
import { clientSessionStub, jsonError, registerHandler } from "../router.js";

/** S0.4's recommendation (schema.sql's own `Attachment.size_bytes` comment):
 * 10 MiB hard maximum, well under the DO memory ceiling.
 *
 * Round-1 review (T4.3): this check runs *after* `request.formData()` has
 * already fully buffered the upload — `formData()` has to parse the whole
 * multipart body before `file.size` exists, so an oversized upload from any
 * authenticated caller pays that parse/allocation cost before getting a
 * clean `413`. Not an open-ended DoS (Cloudflare's own platform-level
 * request-size ceiling bounds the real worst case), but this comment is the
 * disclosure that this cap is not the first line of defense the code
 * layout might suggest — a streaming multipart parser that could reject
 * mid-stream would be, and isn't worth building for phase 4. */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

registerHandler("uploadMedia", async (request, env) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return badRequest("Request body is not valid multipart/form-data.");
  }

  const clientId = form.get("client_id");
  if (typeof clientId !== "string" || clientId.length === 0) {
    return badRequest("client_id is required.");
  }
  const file = form.get("file");
  if (!(file instanceof File)) {
    return badRequest("file is required.");
  }

  const rowOrError = await lookupAuthorizedClient(env, auth, clientId);
  if (rowOrError instanceof Response) return rowOrError;
  const client = rowOrError;

  if (file.size > MAX_UPLOAD_BYTES) {
    const err = buildApiError("payload_too_large");
    return jsonError(err.status, err.body);
  }

  const bytes = await file.arrayBuffer();
  // MediaUploadRequest's own description: "The part's own Content-Type
  // becomes the adapter's mime... defaulting to application/octet-stream."
  const mime = file.type.length > 0 ? file.type : "application/octet-stream";

  // No compensation across this DO call -> R2 put -> D1 insert sequence
  // (round-1 review, T4.3, disclosed rather than silently accepted): if the
  // adapter call succeeds but the R2 put or D1 insert below throws, the
  // caller sees a 500 with no attachment row, and (for a real future
  // adapter that pushes to a platform CDN) a live upload with nothing on
  // our side to show for it. Today's only adapter (MockAdapter) has no
  // external side effect from this call, so the worst case is an orphaned
  // R2 object — real but low-severity; not worth a saga/rollback for a
  // phase-4 authenticated vertical slice.
  // Allocate before the platform call: WeChat uses it as the stable file key
  // for any retry, rather than generating a fresh encrypted upload each time.
  const id = crypto.randomUUID();
  const result = await clientSessionStub(env, client.id).uploadMedia({ clientId: client.id, attachmentId: id, bytes, mime });
  if (!result.ok) return wireErrorResponse(result.error);

  const r2Key = `${client.id}/${id}`;
  await env.MEDIA.put(r2Key, bytes, { httpMetadata: { contentType: result.contentType } });

  const now = Date.now();
  const row: AttachmentRow = {
    id,
    client_id: client.id,
    r2_key: r2Key,
    content_type: result.contentType,
    size_bytes: result.sizeBytes,
    platform_ref_blob: result.platformRefBlob ?? null,
    key_id: result.platformRefKeyId ?? null,
    created_at: now,
  };
  await insertAttachment(env.DB, row);

  return jsonOk(201, buildAttachmentWire(row));
});
