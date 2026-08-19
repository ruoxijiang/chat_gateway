// T4.2: GET/POST /v1/clients, GET/DELETE /v1/clients/{id}, POST
// /v1/clients/{id}/verify-code (design-spec §8, §11, §13, §12).
//
// Auth: dev-auth.ts's shim resolves WHO is calling and WHICH clients their
// (fake) grant enumerates — see that file's header for what it deliberately
// does not model (real per-token scopes, T7.4's job). Every handler below
// applies the same three checks in the same order: 401 unauthenticated (no
// credential) -> 404 not_found (no such client, or it belongs to a
// different user — indistinguishable on the wire, openapi.yaml's own
// `NotFound` response doc) -> 403 client_not_in_grant (a real client of
// this user's, just not covered by this token).
//
// Credential material: `buildClientWire()` (client-view.ts) has no
// `credential_blob`/`key_id` in its input or output type at all — "never
// returns credential material" (§12) is enforced by that function's own
// signature, not by remembering to omit fields here.
import {
  buildApiError,
  clearClientCredentials,
  getClient as getClientRow,
  insertClient,
  listClientsForUser,
  type ClientRow,
} from "@chat-gateway/core";
import { WIRE_TO_API_ERROR_CODE, type WireError } from "@chat-gateway/contracts/wire";
import type { components } from "@chat-gateway/contracts/openapi-types";
import { buildClientWire, type ClientWire } from "../client-view.js";
import { resolveDevAuth, type DevAuthGrant } from "../dev-auth.js";
import { decodeCursor, encodeCursor } from "../pagination.js";
import { clientSessionStub, jsonError, registerHandler } from "../router.js";

function unauthenticated(): Response {
  const err = buildApiError("unauthenticated", {});
  return jsonError(err.status, err.body);
}

function notFound(): Response {
  const err = buildApiError("not_found", {});
  return jsonError(err.status, err.body);
}

function clientNotInGrant(): Response {
  const err = buildApiError("client_not_in_grant", {});
  return jsonError(err.status, err.body);
}

function badRequest(message: string): Response {
  const err = buildApiError("invalid_request", { message });
  return jsonError(err.status, err.body);
}

/** The DO/adapter half of the error taxonomy (`ERROR_CODE_OWNERSHIP`'s
 * `"wire"` layer) — every RPC's `ok: false` branch renders through this,
 * never a bespoke per-handler mapping. */
function wireErrorResponse(error: WireError): Response {
  const code = WIRE_TO_API_ERROR_CODE[error.code];
  const err = buildApiError(code, error.detail !== undefined ? { message: error.detail } : {});
  return jsonError(err.status, err.body);
}

function jsonOk(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Ownership (`row.user_id === grant.userId`) and grant-enumeration
 * (`clientId ∈ grant.clientIds`) are independent checks — see the file
 * header for why both apply and in which order. Returns the row on success,
 * or the `Response` to return immediately otherwise (TS gives no cleaner
 * "either" shape for a two-branch early-return without a discriminated
 * wrapper the caller would have to unwrap anyway). */
async function lookupAuthorizedClient(
  env: Env,
  auth: DevAuthGrant,
  clientId: string,
): Promise<ClientRow | Response> {
  const row = await getClientRow(env.DB, clientId);
  if (!row || row.user_id !== auth.userId) return notFound();
  if (!auth.clientIds.includes(clientId)) return clientNotInGrant();
  return row;
}

registerHandler("listClients", async (request, env) => {
  const auth = resolveDevAuth(request);
  if (!auth) return unauthenticated();

  const url = new URL(request.url);

  let limit = 50;
  const limitParam = url.searchParams.get("limit");
  if (limitParam !== null) {
    const parsed = Number(limitParam);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      return badRequest("limit must be an integer between 1 and 100.");
    }
    limit = parsed;
  }

  let after: { afterCreatedAt: number; afterId: string } | undefined;
  const cursorParam = url.searchParams.get("cursor");
  if (cursorParam !== null) {
    const decoded = decodeCursor(cursorParam);
    if (!decoded) {
      const err = buildApiError("invalid_cursor");
      return jsonError(err.status, err.body);
    }
    after = { afterCreatedAt: decoded.createdAt, afterId: decoded.id };
  }

  // Fetch one extra row to learn has_more without a second COUNT query.
  const fetched = await listClientsForUser(env.DB, auth.userId, { ...after, limit: limit + 1 });
  const hasMore = fetched.length > limit;
  const rawPage = fetched.slice(0, limit);

  // design-spec §7 / openapi.yaml's own listClients description: "never
  // returns a client the grant does not name — not even one the same user
  // owns." Applied to the already-fetched page, not pushed into the SQL —
  // see pagination.ts's header for why a phase-4 dev-auth shim doesn't earn
  // grant-aware cursor pagination; has_more/next_cursor are keyed off the
  // unfiltered page so resuming from `rawPage`'s last row stays correct even
  // when this filter hides some of it (a visible page can be shorter than
  // `limit` as a result — an accepted rough edge at this phase's scale).
  const visible = rawPage.filter((row) => auth.clientIds.includes(row.id));

  const healthResults = await Promise.all(
    visible.map((row) => clientSessionStub(env, row.id).getHealth({ clientId: row.id })),
  );
  for (const result of healthResults) {
    if (!result.ok) return wireErrorResponse(result.error);
  }

  const data: ClientWire[] = visible.map((row, i) => {
    const result = healthResults[i]!;
    if (!result.ok) throw new Error("unreachable — checked above");
    return buildClientWire(row, result.health);
  });

  const lastRaw = rawPage[rawPage.length - 1];
  const nextCursor = hasMore && lastRaw ? encodeCursor({ createdAt: lastRaw.created_at, id: lastRaw.id }) : null;

  // T4.2 review (non-blocking): typed against the generated ClientPage
  // shape, not `unknown` — the same structural pinning buildClientWire()
  // already gets `Client` for free, applied to the envelope too.
  const page: components["schemas"]["ClientPage"] = { data, next_cursor: nextCursor, has_more: hasMore };
  return jsonOk(200, page);
});

registerHandler("createClient", async (request, env, _params, body) => {
  const auth = resolveDevAuth(request);
  if (!auth) return unauthenticated();

  const req = body as components["schemas"]["CreateClientRequest"];
  const id = crypto.randomUUID();
  const now = Date.now();
  const row: ClientRow = {
    id,
    user_id: auth.userId,
    platform: req.platform,
    status: "pairing",
    label: req.label ?? null,
    credential_blob: null,
    key_id: null,
    ilink_bot_id: null,
    ilink_user_id: null,
    base_url: null,
    get_updates_buf: null,
    allow_from: "[]",
    last_successful_poll_at: null,
    consecutive_failures: 0,
    last_error_code: null,
    health_updated_at: null,
    created_at: now,
    updated_at: now,
  };
  await insertClient(env.DB, row);

  const stub = clientSessionStub(env, id);
  const pairingResult = await stub.beginPairing({ clientId: id, initiatedByUserId: auth.userId });
  if (!pairingResult.ok) {
    // Known rough edge (T4.2): the D1 row is left in `pairing` status with
    // no live pairing session to resume — recovering from this is T5.x's
    // pairing-reducer territory (design-spec §11), not this handler's; a
    // caller's only recourse today is deleteClient and creating a new one.
    return wireErrorResponse(pairingResult.error);
  }

  const healthResult = await stub.getHealth({ clientId: id });
  if (!healthResult.ok) return wireErrorResponse(healthResult.error);

  return jsonOk(201, buildClientWire(row, healthResult.health), {
    Location: `/v1/clients/${id}/pairing/events`,
  });
});

registerHandler("getClient", async (request, env, params) => {
  const auth = resolveDevAuth(request);
  if (!auth) return unauthenticated();

  const rowOrError = await lookupAuthorizedClient(env, auth, params.id!);
  if (rowOrError instanceof Response) return rowOrError;
  const row = rowOrError;

  const healthResult = await clientSessionStub(env, row.id).getHealth({ clientId: row.id });
  if (!healthResult.ok) return wireErrorResponse(healthResult.error);

  return jsonOk(200, buildClientWire(row, healthResult.health));
});

registerHandler("deleteClient", async (request, env, params) => {
  const auth = resolveDevAuth(request);
  if (!auth) return unauthenticated();

  const rowOrError = await lookupAuthorizedClient(env, auth, params.id!);
  if (rowOrError instanceof Response) return rowOrError;
  const row = rowOrError;

  const disconnectResult = await clientSessionStub(env, row.id).disconnect({
    clientId: row.id,
    reason: "user_removed",
  });
  if (!disconnectResult.ok) return wireErrorResponse(disconnectResult.error);

  // openapi.yaml's deleteClient: "destroys the credential blob… persisted
  // conversations and messages are not deleted." The row itself is never
  // deleted (clearClientCredentials.ts's own doc comment: conversations/
  // messages FK-reference clients(id) with no ON DELETE clause).
  await clearClientCredentials(env.DB, row.id, Date.now());

  return new Response(null, { status: 204 });
});

registerHandler("submitVerifyCode", async (request, env, params, body) => {
  const auth = resolveDevAuth(request);
  if (!auth) return unauthenticated();

  const rowOrError = await lookupAuthorizedClient(env, auth, params.id!);
  if (rowOrError instanceof Response) return rowOrError;
  const row = rowOrError;

  const req = body as components["schemas"]["VerifyCodeRequest"];
  const result = await clientSessionStub(env, row.id).submitVerifyCode({
    clientId: row.id,
    pairingSessionId: req.pairing_session_id,
    code: req.code,
  });
  if (!result.ok) return wireErrorResponse(result.error);

  // openapi.yaml: "202 once the code has been handed to the platform — not
  // the pairing outcome." No response body is specified for this status.
  return new Response(null, { status: 202 });
});
