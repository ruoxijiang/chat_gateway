// T4.2: GET/POST /v1/clients, GET/DELETE /v1/clients/{id}, POST
// /v1/clients/{id}/verify-code (design-spec §8, §11, §13, §12).
//
// Auth: the provider-backed request context resolves WHO is calling and WHICH
// clients their grant enumerates. T7.4 applies scopes once at the production router
// boundary; every handler below then applies the resource-specific checks in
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
  buildCapabilityUnsupportedError,
  clearClientCredentials,
  insertClient,
  listClientsForUser,
  type ClientRow,
} from "@chat-gateway/core";
import type { components } from "@chat-gateway/contracts/openapi-types";
import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";
import { grantIncludesClient } from "@chat-gateway/core/auth";
import { normalizeOptionalClientLabel } from "@chat-gateway/contracts/ui-management";
import { buildClientWire, type ClientWire } from "../client-view.js";
import { getRequestGrant } from "../request-auth.js";
import {
  badRequest,
  jsonOk,
  lookupAuthorizedClient,
  unauthenticated,
  wireErrorResponse,
} from "../handler-helpers.js";
import { decodeCursor, encodeCursor } from "../pagination.js";
import { clientSessionStub, jsonError, registerHandler } from "../router.js";
import { syncWebhookInterestForUser } from "../webhook-subscriptions.js";
import { hasCurrentWechatPairingDisclosure } from "../pairing-disclosure.js";

const SSE_ENCODER = new TextEncoder();

function pairingSseFrame(type: PairingEvent["type"], data: string): Uint8Array {
  return SSE_ENCODER.encode(`event: ${type}\ndata: ${data}\n\n`);
}

/** C1.5b makes the DO's RPC stream NDJSON so it can cross Workers RPC; the
 * public streaming contract is SSE. Reframe the same JSON without mapping
 * its fields, so the C1.5b union remains the one browser-visible shape. */
function pairingSseStream(snapshot: PairingEvent, events: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = events.getReader();
  const decoder = new TextDecoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(pairingSseFrame(snapshot.type, JSON.stringify(snapshot)));
      void (async () => {
        let buffered = "";
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffered += decoder.decode(value, { stream: true });
            let newline: number;
            while ((newline = buffered.indexOf("\n")) !== -1) {
              const line = buffered.slice(0, newline);
              buffered = buffered.slice(newline + 1);
              if (line) {
                // The DO deliberately frames C1.5b events as NDJSON. Read
                // only the discriminator needed by SSE and preserve the
                // original JSON bytes for `data:` rather than normalising
                // timestamps, key order, or future union members.
                const event = JSON.parse(line) as PairingEvent;
                controller.enqueue(pairingSseFrame(event.type, line));
              }
            }
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      })();
    },
    cancel() { return reader.cancel(); },
  });
}

registerHandler("listClients", async (request, env) => {
  const auth = getRequestGrant(request);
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
  // see pagination.ts's header for why grant-aware cursor pagination doesn't earn
  // grant-aware cursor pagination; has_more/next_cursor are keyed off the
  // unfiltered page so resuming from `rawPage`'s last row stays correct even
  // when this filter hides some of it (a visible page can be shorter than
  // `limit` as a result — an accepted rough edge at this phase's scale).
  const visible = rawPage.filter((row) => grantIncludesClient(auth, row.id));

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

/** Shared by bearer and session-authenticated UI entry points. Pairing is
 * interactive, but its §12 disclosure gate is deliberately not UI-only. */
export async function createClientForUser(
  env: Env,
  userId: string,
  req: components["schemas"]["CreateClientRequest"],
): Promise<Response> {
  if (!await hasCurrentWechatPairingDisclosure(env.DB, userId)) {
    const err = buildApiError("invalid_request", {
      message: "Acknowledge the current WeChat pairing risk disclosure in the gateway UI before starting pairing.",
    });
    return jsonError(err.status, err.body);
  }
  // The public schema names future platform values, but only WeChat has a
  // concrete adapter in this deployment. Reject before D1 insertion so a
  // valid-but-unimplemented choice cannot leave an unusable pairing row.
  if (req.platform !== "wechat") {
    const err = buildCapabilityUnsupportedError(`platform:${req.platform}`);
    return jsonError(err.status, err.body);
  }
  let label: string | null;
  try {
    label = normalizeOptionalClientLabel(req.label);
  } catch {
    const err = buildApiError("invalid_request", { message: "label must be blank or 1–128 Unicode scalar values" });
    return jsonError(err.status, err.body);
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  const row: ClientRow = {
    id,
    user_id: userId,
    platform: req.platform,
    status: "pairing",
    label,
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
  // T6.2: a client created after its owner already attached a webhook must
  // inherit that durable interest before pairing/connecting can arm idle.
  await syncWebhookInterestForUser(env, userId);

  const stub = clientSessionStub(env, id);
  const pairingResult = await stub.beginPairing({ clientId: id, initiatedByUserId: userId });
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
    Location: `/v1/clients/${id}/pairing/events?pairing_session_id=${encodeURIComponent(pairingResult.pairingSessionId)}`,
  });
}

registerHandler("createClient", async (request, env, _params, body) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();
  return createClientForUser(env, auth.userId, body as components["schemas"]["CreateClientRequest"]);
});

registerHandler("getClient", async (request, env, params) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  const rowOrError = await lookupAuthorizedClient(env, auth, params.id!);
  if (rowOrError instanceof Response) return rowOrError;
  const row = rowOrError;

  const healthResult = await clientSessionStub(env, row.id).getHealth({ clientId: row.id });
  if (!healthResult.ok) return wireErrorResponse(healthResult.error);

  return jsonOk(200, buildClientWire(row, healthResult.health));
});

export async function deleteClientForUser(env: Env, row: ClientRow): Promise<Response> {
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
}

registerHandler("deleteClient", async (request, env, params) => {
  const auth = getRequestGrant(request);
  if (!auth) return unauthenticated();

  const rowOrError = await lookupAuthorizedClient(env, auth, params.id!);
  if (rowOrError instanceof Response) return rowOrError;
  return deleteClientForUser(env, rowOrError);
});

registerHandler("submitVerifyCode", async (request, env, params, body) => {
  const auth = getRequestGrant(request);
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

registerHandler("streamPairingEvents", async (request, env, params) => {
  const clientId = params.id!;
  const stub = clientSessionStub(env, clientId);
  // The browser knows the session ID returned by create/re-pair. Prefer it
  // over the live health field so an immediate terminal result can be replayed
  // after the heap-only PairingSession has already closed.
  const requestedSessionId = new URL(request.url).searchParams.get("pairing_session_id");
  let pairingSessionId = requestedSessionId;
  if (!pairingSessionId) {
    const health = await stub.getHealth({ clientId });
    if (!health.ok) return wireErrorResponse(health.error);
    pairingSessionId = health.health.pairingSessionId;
  }
  if (!pairingSessionId) {
    const err = buildApiError("no_pairing_in_progress", {});
    return jsonError(err.status, err.body);
  }
  const subscription = await stub.subscribePairing({ clientId, pairingSessionId });
  if (!subscription.ok) return wireErrorResponse(subscription.error);
  return new Response(pairingSseStream(subscription.snapshot, subscription.events), {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
});
