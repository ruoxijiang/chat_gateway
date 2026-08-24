// T10.1 — private API side of the browser dashboard bridge. This endpoint is
// deliberately outside C1.2's public registry: a UI session represents all
// of its owner's clients, while a public OAuth grant represents only its
// explicit client enumeration. The returned representation is nevertheless
// the generated C1.2 ClientPage, so the UI and public API cannot drift on
// client/status/health field names.
import { buildApiError, listClientsForUser } from "@chat-gateway/core";
import type { components } from "@chat-gateway/contracts/openapi-types";
import { buildClientWire, type ClientWire } from "./client-view.js";
import { createClientForUser } from "./handlers/clients.js";
import { decodeCursor, encodeCursor } from "./pagination.js";
import { clientSessionStub, jsonError, resolveSessionOwner } from "./router.js";
import { wireErrorResponse } from "./handler-helpers.js";
import { requireUiCsrf } from "./ui-csrf.js";

export async function handleUiSessionClients(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    const err = buildApiError("not_found", { message: "No such route." });
    return jsonError(err.status, err.body);
  }
  const session = await resolveSessionOwner(request, env);
  if (session instanceof Response) return session;
  if (!session) {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }

  if (request.method === "POST") {
    const csrf = requireUiCsrf(request);
    if (csrf) return csrf;
    let body: { platform?: unknown; label?: unknown };
    try { body = await request.json(); } catch {
      const err = buildApiError("invalid_request", { message: "request body must be JSON" });
      return jsonError(err.status, err.body);
    }
    if (body.platform !== "wechat" || (body.label !== undefined && typeof body.label !== "string")) {
      const err = buildApiError("invalid_request", { message: "platform must be wechat and label must be a string when provided" });
      return jsonError(err.status, err.body);
    }
    return createClientForUser(env, session.userId, {
      platform: body.platform,
      ...(body.label === undefined ? {} : { label: body.label }),
    });
  }

  const url = new URL(request.url);
  let limit = 50;
  const limitParam = url.searchParams.get("limit");
  if (limitParam !== null) {
    const parsed = Number(limitParam);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      const err = buildApiError("invalid_request", { message: "limit must be an integer between 1 and 100." });
      return jsonError(err.status, err.body);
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

  const fetched = await listClientsForUser(env.DB, session.userId, { ...after, limit: limit + 1 });
  const hasMore = fetched.length > limit;
  const rows = fetched.slice(0, limit);
  const healthResults = await Promise.all(rows.map((row) => clientSessionStub(env, row.id).getHealth({ clientId: row.id })));
  for (const result of healthResults) {
    if (!result.ok) return wireErrorResponse(result.error);
  }
  const data: ClientWire[] = rows.map((row, index) => {
    const result = healthResults[index]!;
    if (!result.ok) throw new Error("unreachable — checked above");
    return buildClientWire(row, result.health);
  });
  const last = rows[rows.length - 1];
  const page: components["schemas"]["ClientPage"] = {
    data,
    has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
  };
  return Response.json(page);
}
