// Media intake and transcript-free MCP upload capabilities (T4.3/T15.11).
// The ordinary multipart endpoint remains for REST callers. MCP receives no
// base64 path: it creates one narrow capability, then the local host performs
// a raw PUT whose bytes never pass through the MCP JSON request/result.
import { buildApiError, getAttachment, insertAttachment, type AttachmentRow } from "@chat-gateway/core";
import { buildAttachmentWire } from "../conversation-view.js";
import { getRequestGrant } from "../request-auth.js";
import { badRequest, jsonOk, lookupAuthorizedClient, unauthenticated, wireErrorResponse } from "../handler-helpers.js";
import { clientSessionStub, jsonError, registerHandler } from "../router.js";
import { MAX_MEDIA_BYTES, MediaCapacityError, MediaSizeLimitError, MediaSizeMismatchError } from "@chat-gateway/contracts/media";
import { mediaChunks, withMediaTransfer, writeR2Media } from "@chat-gateway/core/media";
import { SafeLogger } from "@chat-gateway/core/redact";
import { InvalidMultipartError, readMediaMultipart } from "../media-multipart.js";

export const MAX_UPLOAD_BYTES = MAX_MEDIA_BYTES;
const CAPABILITY_TTL_MS = 5 * 60 * 1000;
const CAPABILITY_HEADER = "authorization";
const LEGACY_CAPABILITY_HEADER = "upload-capability";

interface MediaUploadSessionRow {
  id: string;
  attachment_id: string;
  client_id: string;
  token_digest: string;
  content_type: string;
  file_name: string | null;
  size_bytes: number;
  expires_at: number;
  claimed_at: number | null;
}

function payloadTooLarge(): Response {
  const err = buildApiError("payload_too_large");
  return jsonError(err.status, err.body);
}

function unsupportedMediaType(): Response {
  const err = buildApiError("unsupported_media_type");
  return jsonError(err.status, err.body);
}

function capabilityUnavailable(): Response {
  // Do not distinguish an unknown ID from an expired/consumed capability:
  // these URLs are bearer credentials and probing them must disclose nothing.
  const err = buildApiError("not_found", {});
  return jsonError(err.status, err.body);
}

function validDisplayFileName(value: string): string | null {
  const normalized = value.normalize("NFC");
  if (normalized.length === 0 || /[\\/\p{Cc}\p{Cf}]/u.test(normalized)) return null;
  if (new TextEncoder().encode(normalized).byteLength > 255) return null;
  return normalized;
}

function parseDisplayFileName(value: unknown): string | null | Response {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return badRequest("file_name must be a string or null.");
  const fileName = validDisplayFileName(value);
  return fileName ?? badRequest("file_name must be 1–255 UTF-8 bytes with no path separators or control characters.");
}

function parseContentType(value: unknown): string | Response {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || /[\u0000-\u001f\u007f]/u.test(value)) {
    return badRequest("content_type must be a non-empty MIME type.");
  }
  if (!/^[^\s/;]+\/[^\s;]+(?:\s*;\s*[^\s;=]+=[^\s;]+)*$/u.test(value)) {
    return badRequest("content_type must be a valid MIME type.");
  }
  return value;
}

function parseSize(value: unknown): number | Response {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return badRequest("size_bytes must be a non-negative integer.");
  if (value > MAX_UPLOAD_BYTES) return payloadTooLarge();
  return value;
}

function capabilityToken(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

async function digest(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function capabilityFromRequest(request: Request): string | null {
  const canonical = request.headers.get(CAPABILITY_HEADER);
  const legacy = request.headers.get(LEGACY_CAPABILITY_HEADER);
  // Retain the previously documented custom header only for already-issued
  // capabilities. A request supplying both must agree, so a conflicting
  // OAuth credential cannot silently override the one-use capability.
  if (canonical && legacy && canonical !== legacy) return null;
  const value = canonical ?? legacy;
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(value ?? "");
  return match?.[1] ?? null;
}

export async function persistMedia(
  env: Env,
  clientId: string,
  id: string,
  sizeBytes: number,
  mime: string,
  fileName: string | null,
): Promise<AttachmentRow | Response> {
  let result;
  try { result = await clientSessionStub(env, clientId).uploadMedia({ clientId, attachmentId: id, stored: true, mime }); }
  catch (error) {
    // This RPC validates only; it cannot have committed an attachment row.
    await env.MEDIA.delete(`${clientId}/${id}`);
    throw error;
  }
  if (!result.ok) { await env.MEDIA.delete(`${clientId}/${id}`); return wireErrorResponse(result.error); }
  if (result.sizeBytes !== sizeBytes) {
    await env.MEDIA.delete(`${clientId}/${id}`);
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }

  const r2Key = `${clientId}/${id}`;
  const row: AttachmentRow = {
    id,
    client_id: clientId,
    r2_key: r2Key,
    content_type: result.contentType,
    file_name: fileName,
    size_bytes: result.sizeBytes,
    platform_ref_blob: result.platformRefBlob ?? null,
    key_id: result.platformRefKeyId ?? null,
    created_at: Date.now(),
  };
  try { await insertAttachment(env.DB, row); }
  catch (error) {
    // A D1 response failure can follow a committed INSERT. Never delete the
    // bytes of a possibly persisted attachment. Reconcile when D1 permits it;
    // if reconciliation also fails, preserve the private object for recovery.
    const persisted = await getAttachment(env.DB, id).then(value => ({ known: true, value }), () => ({ known: false, value: null }));
    if (persisted.known && !persisted.value) await env.MEDIA.delete(r2Key);
    else if (!persisted.known) SafeLogger.warn("Media persistence outcome is unknown", { event: "media_persistence_reconciliation_required", attachment_id: id });
    throw error;
  }
  return row;
}

registerHandler("uploadMedia", async (request, env) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();
  const temporaryKey = `.tmp/media/${crypto.randomUUID()}`;
  try {
    return await withMediaTransfer(async () => {
      let sizeBytes = 0, contentType = "application/octet-stream", originalName = "attachment";
      const form = await readMediaMultipart(request, async (file, bytes) => {
        const mime = parseContentType(file.contentType); if (mime instanceof Response) throw mime;
        contentType = mime; originalName = file.fileName;
        sizeBytes = (await writeR2Media(env.MEDIA, temporaryKey, bytes, { maximumBytes: MAX_UPLOAD_BYTES, contentType, signal: request.signal })).sizeBytes;
      });
      const client = await lookupAuthorizedClient(env, auth, form.clientId);
      if (client instanceof Response) return client;
      const fileName = parseDisplayFileName(form.fileName ?? originalName);
      if (fileName instanceof Response) return fileName;
      const staged = await env.MEDIA.get(temporaryKey); if (!staged) throw new Error("Staged media is missing");
      const id = crypto.randomUUID();
      await writeR2Media(env.MEDIA, `${client.id}/${id}`, mediaChunks(staged.body, request.signal), { maximumBytes: MAX_UPLOAD_BYTES, expectedBytes: sizeBytes, contentType, signal: request.signal });
      const row = await persistMedia(env, client.id, id, sizeBytes, contentType, fileName);
      return row instanceof Response ? row : jsonOk(201, buildAttachmentWire(row));
    }, request.signal);
  } catch (error) {
    return mediaUploadError(error);
  } finally {
    await env.MEDIA.delete(temporaryKey).catch(() => SafeLogger.warn("Temporary media cleanup failed", { event: "media_temporary_cleanup_failed" }));
  }
});

function mediaUploadError(error: unknown): Response {
  if (error instanceof Response) return error;
  if (error instanceof MediaSizeLimitError) return payloadTooLarge();
  if (error instanceof MediaSizeMismatchError || error instanceof InvalidMultipartError) return badRequest(error.message);
  if (error instanceof MediaCapacityError) {
    const built = buildApiError("rate_limited"); return jsonError(built.status, built.body, { "retry-after": "1" });
  }
  throw error;
}

registerHandler("beginMediaUpload", async (request, env, _params, body) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();
  if (!body || typeof body !== "object") return badRequest("Request body is required.");
  const input = body as Record<string, unknown>;
  if (typeof input.client_id !== "string" || input.client_id.length === 0) return badRequest("client_id is required.");
  const client = await lookupAuthorizedClient(env, auth, input.client_id);
  if (client instanceof Response) return client;
  const mime = parseContentType(input.content_type);
  if (mime instanceof Response) return mime;
  const sizeBytes = parseSize(input.size_bytes);
  if (sizeBytes instanceof Response) return sizeBytes;
  const fileName = parseDisplayFileName(input.file_name);
  if (fileName instanceof Response) return fileName;

  const now = Date.now();
  const id = crypto.randomUUID();
  const token = capabilityToken();
  const expiresAt = now + CAPABILITY_TTL_MS;
  await env.DB.prepare("DELETE FROM media_upload_sessions WHERE expires_at <= ?").bind(now).run();
  await env.DB.prepare(
    `INSERT INTO media_upload_sessions
       (id, attachment_id, client_id, token_digest, content_type, file_name, size_bytes, expires_at, claimed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).bind(crypto.randomUUID(), id, client.id, await digest(token), mime, fileName, sizeBytes, expiresAt).run();
  // Service bindings preserve the caller's request URL. An MCP proxy therefore
  // arrives here with its *MCP* origin, which cannot consume this API-only raw
  // PUT. Deployments configure the canonical public API origin explicitly.
  const origin = env.API_PUBLIC_ORIGIN ?? new URL(request.url).origin;
  const uploadUrl = new URL(`/v1/media/uploads/${encodeURIComponent(id)}`, origin).toString();
  return jsonOk(201, { attachment_id: id, upload_url: uploadUrl, upload_capability: `Bearer ${token}`, expires_at: expiresAt });
});

registerHandler("putMediaUpload", async (request, env, params) => {
  const token = capabilityFromRequest(request);
  if (!token) return capabilityUnavailable();
  const session = await env.DB.prepare(
    "SELECT * FROM media_upload_sessions WHERE attachment_id = ? AND token_digest = ?",
  ).bind(params.id!, await digest(token)).first<MediaUploadSessionRow>();
  const now = Date.now();
  if (!session || session.claimed_at !== null || session.expires_at <= now) return capabilityUnavailable();
  if (request.headers.get("content-type") !== session.content_type) return unsupportedMediaType();
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/u.test(contentLength) || Number(contentLength) !== session.size_bytes)) return badRequest("Content-Length must match the declared size_bytes.");
  const claim = await env.DB.prepare(
    "UPDATE media_upload_sessions SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL AND expires_at > ?",
  ).bind(now, session.id, now).run();
  if (claim.meta.changes !== 1) return capabilityUnavailable();
  try {
    return await withMediaTransfer(async () => {
      const body = request.body ?? new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
      await writeR2Media(env.MEDIA, `${session.client_id}/${session.attachment_id}`, mediaChunks(body, request.signal), {
        maximumBytes: MAX_UPLOAD_BYTES, expectedBytes: session.size_bytes, contentType: session.content_type, signal: request.signal,
      });
      const row = await persistMedia(env, session.client_id, session.attachment_id, session.size_bytes, session.content_type, session.file_name);
      if (row instanceof Response) return row;
      await env.DB.prepare("DELETE FROM media_upload_sessions WHERE id = ?").bind(session.id).run();
      return jsonOk(201, buildAttachmentWire(row));
    }, request.signal);
  } catch (error) { return mediaUploadError(error); }
});
