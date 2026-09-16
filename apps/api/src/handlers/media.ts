// Media intake and transcript-free MCP upload capabilities (T4.3/T15.11).
// The ordinary multipart endpoint remains for REST callers. MCP receives no
// base64 path: it creates one narrow capability, then the local host performs
// a raw PUT whose bytes never pass through the MCP JSON request/result.
import { buildApiError, insertAttachment, type AttachmentRow } from "@chat-gateway/core";
import { buildAttachmentWire } from "../conversation-view.js";
import { getRequestGrant } from "../request-auth.js";
import { badRequest, jsonOk, lookupAuthorizedClient, unauthenticated, wireErrorResponse } from "../handler-helpers.js";
import { clientSessionStub, jsonError, registerHandler } from "../router.js";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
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

async function persistMedia(
  env: Env,
  clientId: string,
  id: string,
  bytes: ArrayBuffer,
  mime: string,
  fileName: string | null,
): Promise<AttachmentRow | Response> {
  const result = await clientSessionStub(env, clientId).uploadMedia({ clientId, attachmentId: id, bytes, mime });
  if (!result.ok) return wireErrorResponse(result.error);
  if (result.sizeBytes !== bytes.byteLength) {
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }

  const r2Key = `${clientId}/${id}`;
  await env.MEDIA.put(r2Key, bytes, { httpMetadata: { contentType: result.contentType } });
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
  await insertAttachment(env.DB, row);
  return row;
}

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
  if (typeof clientId !== "string" || clientId.length === 0) return badRequest("client_id is required.");
  const file = form.get("file");
  if (!(file instanceof File)) return badRequest("file is required.");
  if (file.size > MAX_UPLOAD_BYTES) return payloadTooLarge();
  const client = await lookupAuthorizedClient(env, auth, clientId);
  if (client instanceof Response) return client;
  const mime = parseContentType(file.type.length > 0 ? file.type : "application/octet-stream");
  if (mime instanceof Response) return mime;
  const fileName = parseDisplayFileName(form.get("file_name") ?? file.name);
  if (fileName instanceof Response) return fileName;
  const row = await persistMedia(env, client.id, crypto.randomUUID(), await file.arrayBuffer(), mime, fileName);
  return row instanceof Response ? row : jsonOk(201, buildAttachmentWire(row));
});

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
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== session.size_bytes) return badRequest("Uploaded byte count must match the declared size_bytes.");
  const row = await persistMedia(env, session.client_id, session.attachment_id, bytes, session.content_type, session.file_name);
  if (row instanceof Response) return row;
  await env.DB.prepare("DELETE FROM media_upload_sessions WHERE id = ?").bind(session.id).run();
  return jsonOk(201, buildAttachmentWire(row));
});
