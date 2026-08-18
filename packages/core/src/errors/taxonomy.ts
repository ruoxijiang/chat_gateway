// Error taxonomy implementation (T2.7). Implements contract C1.4
// (contracts/auth.ts): the 16-member ApiErrorCode enum and per-code
// ERROR_CODE_OWNERSHIP (which layer raises it, and why) are imported
// verbatim, never re-typed — "generated from C1.4, not duplicated"
// (implementation-plan.md T2.7's "Done when").
//
// C1.4 does not carry HTTP status codes (ERROR_CODE_OWNERSHIP is layer/note
// only) — those live in contracts/openapi.yaml (C1.2) as the status key each
// operation's response object uses for a given named response component
// (BadRequest, Forbidden, NotFound, ...). STATUS_BY_CODE below is the new
// information this task adds. It is NOT fully mechanically re-derivable from
// openapi.yaml the way e.g. auth.ts's ROUTE_SCOPE_TABLE is: a named response
// component's *status* is structured YAML data (taxonomy.test.ts re-parses
// the file and cross-checks every value below against it), but which
// ApiErrorCode(s) that response represents is only ever stated in its prose
// `description` field, not a machine-checkable property — same class of
// disclosed limitation as mcp-tools.ts's "a blanket flattened diff isn't
// possible" note. Each line below cites the exact openapi.yaml response name
// and, where one status covers more than one code, the description text that
// justifies the split.
import { ERROR_CODE_OWNERSHIP, type ApiErrorCode, type ErrorCodeOwnership } from "@chat-gateway/contracts/auth";

export interface TaxonomyEntry extends ErrorCodeOwnership {
  code: ApiErrorCode;
  status: number;
}

// openapi.yaml components.responses name -> status, verified 1:1 across
// every operation that references it (taxonomy.test.ts).
export const STATUS_BY_CODE: Readonly<Record<ApiErrorCode, number>> = {
  invalid_request: 400, // components.responses.BadRequest
  invalid_cursor: 400, // components.responses.BadRequest — "or an unparseable pagination cursor"
  unauthenticated: 401, // components.responses.Unauthenticated
  insufficient_scope: 403, // components.responses.Forbidden — "distinguished by code"
  client_not_in_grant: 403, // components.responses.Forbidden — "distinguished by code"
  not_found: 404, // components.responses.NotFound
  no_pairing_in_progress: 409, // components.responses.NoPairingInProgress
  idempotency_key_required: 428, // components.responses.IdempotencyKeyRequired
  idempotency_key_conflict: 409, // components.responses.IdempotencyConflict
  conversation_origination_unsupported: 422, // components.responses.CannotOriginate
  client_needs_reauth: 423, // components.responses.ClientNeedsReauth
  payload_too_large: 413, // components.responses.PayloadTooLarge
  unsupported_media_type: 415, // components.responses.UnsupportedMediaType
  rate_limited: 429, // components.responses.RateLimited
  capability_unsupported: 501, // components.responses.CapabilityUnsupported
  internal_error: 500, // components.responses.InternalError
};

// Default human-readable messages (openapi.yaml's Error.message: "safe to
// surface to an end user"). conversation_origination_unsupported carries the
// design-spec §2 prose in full, not just the code — this task's own
// acceptance criterion — because §2 is explicit that API consumers "need to
// see it stated plainly... not discover it as an opaque 4xx."
const DEFAULT_MESSAGES: Readonly<Record<ApiErrorCode, string>> = {
  invalid_request: "The request body or query parameters failed validation.",
  invalid_cursor: "This pagination cursor is not one this route issued — it may be stale or malformed.",
  unauthenticated: "No valid credentials were provided for this request.",
  insufficient_scope: "This token's scope does not cover the requested action.",
  client_not_in_grant: "This token's grant does not include the requested client, including any client added after the grant was issued.",
  not_found: "No such resource, or one outside the caller's grant.",
  no_pairing_in_progress: "There is no live pairing session for this client. Start one with POST /v1/clients.",
  idempotency_key_required: "An Idempotency-Key header is required on this request. The gateway will not generate one on the caller's behalf.",
  idempotency_key_conflict: "This Idempotency-Key was already used with a different request body.",
  conversation_origination_unsupported:
    "This gateway can only reply within conversations it has already observed inbound — it has no way to originate contact with an identity that has never messaged first. This is a permanent product/platform constraint (the underlying protocol has no roster or cold-start capability), not a transient failure.",
  client_needs_reauth:
    "This client needs re-authentication and all platform calls are paused for the cooldown period. Re-pair via POST /v1/clients.",
  payload_too_large: "The attachment exceeds the maximum allowed size.",
  unsupported_media_type: "The platform cannot carry this content type.",
  rate_limited: "The per-client rate limit was exceeded.",
  capability_unsupported: "This platform adapter does not support the requested capability.",
  internal_error: "An unexpected server error occurred.",
};

export const ERROR_TAXONOMY: Readonly<Record<ApiErrorCode, TaxonomyEntry>> = Object.fromEntries(
  (Object.keys(ERROR_CODE_OWNERSHIP) as ApiErrorCode[]).map((code) => [
    code,
    { code, status: STATUS_BY_CODE[code], ...ERROR_CODE_OWNERSHIP[code] },
  ]),
) as Record<ApiErrorCode, TaxonomyEntry>;

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    details?: Record<string, unknown> | null;
  };
}

export interface BuiltApiError {
  status: number;
  body: ApiErrorBody;
}

export interface BuildApiErrorOptions {
  /** Overrides DEFAULT_MESSAGES for this call — for route-handler context
   * that's more specific than the taxonomy-wide default. */
  message?: string;
  details?: Record<string, unknown>;
}

export function buildApiError(code: ApiErrorCode, options: BuildApiErrorOptions = {}): BuiltApiError {
  const entry = ERROR_TAXONOMY[code];
  return {
    status: entry.status,
    body: {
      error: {
        code,
        message: options.message ?? DEFAULT_MESSAGES[code],
        ...(options.details !== undefined ? { details: options.details } : {}),
      },
    },
  };
}

/** §6: a false PlatformAdapter.capabilities flag produces 501 with a
 * human-readable reason, not a silent empty success. */
export function buildCapabilityUnsupportedError(capability: string): BuiltApiError {
  return buildApiError("capability_unsupported", {
    message: `This platform adapter does not support "${capability}".`,
    details: { capability },
  });
}
