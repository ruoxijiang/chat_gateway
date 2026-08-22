// T8.4 — coarse, intentionally approximate edge protection. These counters
// complement (and never replace) T6.3's exact per-client send limiter in the
// owning Durable Object.
import { buildApiError } from "@chat-gateway/core/errors";
import { jsonError } from "./router.js";

export const MAX_EDGE_REQUEST_BYTES = 10 * 1024 * 1024;
const RETRY_AFTER_SECONDS = 60;

export interface EdgeProtectionBindings {
  token: Pick<RateLimit, "limit">;
  ip: Pick<RateLimit, "limit">;
}

export type EdgeProtectionResult =
  | { request: Request; response: null }
  | { request: Request; response: Response };

class RequestCancelled extends Error {}

function cancellationResponse(): Response {
  const error = buildApiError("internal_error", { message: "Request timed out or was cancelled." });
  return jsonError(error.status, error.body);
}

function internalErrorResponse(): Response {
  const error = buildApiError("internal_error", {});
  return jsonError(error.status, error.body);
}

function payloadTooLargeResponse(): Response {
  const error = buildApiError("payload_too_large");
  return jsonError(error.status, error.body);
}

function rateLimitResponse(): Response {
  const error = buildApiError("rate_limited", { details: { retry_after_ms: RETRY_AFTER_SECONDS * 1000 } });
  return jsonError(error.status, error.body, { "retry-after": String(RETRY_AFTER_SECONDS) });
}

async function whileRequestActive<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new RequestCancelled();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RequestCancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function opaqueKey(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Materialise at most 10 MiB once at the Worker boundary. This covers
 * chunked/headerless bodies before JSON or multipart parsers see them, then
 * reconstitutes an equivalent Request for the downstream router. */
async function boundedRequest(request: Request): Promise<Request | Response> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null && /^\d+$/.test(contentLength) && Number(contentLength) > MAX_EDGE_REQUEST_BYTES) return payloadTooLargeResponse();
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await whileRequestActive(reader.read(), request.signal);
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_EDGE_REQUEST_BYTES) {
        await reader.cancel();
        return payloadTooLargeResponse();
      }
      chunks.push(next.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    return error instanceof RequestCancelled ? cancellationResponse() : internalErrorResponse();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Request(request, { body: bytes });
}

/** Applies bounded-size validation and two independent coarse counters. */
export async function applyEdgeProtections(request: Request, bindings: EdgeProtectionBindings): Promise<EdgeProtectionResult> {
  if (request.signal.aborted) return { request, response: cancellationResponse() };
  const bounded = await boundedRequest(request);
  if (bounded instanceof Response) return { request, response: bounded };
  request = bounded;
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
  try {
    if (bearer) {
      const outcome = await whileRequestActive(bindings.token.limit({ key: `token:${await opaqueKey(bearer[1]!)}` }), request.signal);
      if (!outcome.success) return { request, response: rateLimitResponse() };
    }
    // Cloudflare supplies this header; never trust a client forwarding header.
    const ip = request.headers.get("cf-connecting-ip") ?? "anonymous";
    const outcome = await whileRequestActive(bindings.ip.limit({ key: `ip:${ip}` }), request.signal);
    return { request, response: outcome.success ? null : rateLimitResponse() };
  } catch (error) {
    return { request, response: error instanceof RequestCancelled ? cancellationResponse() : internalErrorResponse() };
  }
}
