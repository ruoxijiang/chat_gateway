// T7.1 — the human session layer (design-spec §7 auth layer 1, OQ2).
// /login and /logout are hosted here per openapi.yaml's `servers:` override
// on both operations, not the API Worker. T7.2 adds /admin/bootstrap and
// /account/password, same hosting rule, same file (design-spec §7's "Admin
// credential" correction note has the full design). Pairing SSE is produced
// by the API/DO in T10, but this Worker owns the browser-facing route so its
// host-only session cookie never needs to cross an external Worker origin.
import type { Session } from "@chat-gateway/contracts/auth";
import { buildApiError } from "@chat-gateway/core/errors";
import { KvSessionProvider, bootstrapAdmin } from "@chat-gateway/core/auth";
import { proxyDashboardClients } from "./dashboard.js";

const SESSION_COOKIE = "cg_session";
const CSRF_COOKIE = "cg_csrf";
const CSRF_HEADER = "x-csrf-token";
// Matches KvSessionProvider's own SESSION_TTL_MS (24h) — the cookie should
// not outlive the server-side session it names.
const COOKIE_MAX_AGE_SECONDS = 24 * 60 * 60;

// `/consent` is both the documented JSON endpoint and a browser navigation
// target. A real navigation receives this small static-app shell; its script
// asks for JSON explicitly. Keeping the distinction on `Accept` lets OAuth
// clients retain the contract-shaped GET while a human sees a usable consent
// screen at the very URL the authorization server redirects to.
const APP_SHELL = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Chat Gateway</title>
    <link rel="stylesheet" href="/app.css">
    <script type="module" src="/app.js"></script>
  </head>
  <body><main id="app" aria-live="polite"></main></body>
</html>`;

function jsonError(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get("cookie");
  if (!header) return {};
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name) continue;
    // T7.1 round-3 review: decodeURIComponent throws URIError on malformed
    // percent-encoding (e.g. a lone "%") — the Cookie header is entirely
    // attacker-controlled and this runs before handleLogout's CSRF check,
    // so left uncaught it turns an unauthenticated malformed-cookie POST
    // into a 500 instead of the normal "no session"/400 path. Same failure
    // mode apps/api/src/router.ts's path-param decoding already guards
    // against — treat an undecodable value as simply absent.
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      continue;
    }
  }
  return cookies;
}

function setCookie(name: string, value: string, opts: { httpOnly: boolean; maxAge: number }): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "Secure", "SameSite=Lax", `Max-Age=${opts.maxAge}`];
  if (opts.httpOnly) parts.push("HttpOnly");
  return parts.join("; ");
}

function requestsHtml(request: Request): boolean {
  return request.headers.get("accept")?.includes("text/html") ?? false;
}

function expireCookie(name: string): string {
  return `${name}=; Path=/; Secure; SameSite=Lax; Max-Age=0`;
}

/** Browser-facing bridge for C1.2's OAuth-or-session pairing stream. UI and
 * API have distinct Worker hostnames, so a host-only `cg_session` cookie set
 * here would never reach API directly. The service binding preserves the
 * cookie server-side; API validates it against the shared session KV before
 * it lets the request reach the eventual T10 SSE handler. */
export async function proxyPairingEvents(request: Request, env: Pick<Env, "API">): Promise<Response> {
  const clientId = new URL(request.url).searchParams.get("client_id");
  if (!clientId) {
    return jsonError(400, buildApiError("invalid_request", { message: "client_id is required" }).body);
  }
  const headers = new Headers();
  const rawSessionCookie = request.headers.get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  if (rawSessionCookie) headers.set("cookie", rawSessionCookie);
  const lastEventId = request.headers.get("last-event-id");
  if (lastEventId) {
    headers.set("last-event-id", lastEventId);
  }
  const pairingSessionId = new URL(request.url).searchParams.get("pairing_session_id");
  const target = new URL(`https://chat-gateway-api.internal/v1/clients/${encodeURIComponent(clientId)}/pairing/events`);
  if (pairingSessionId) target.searchParams.set("pairing_session_id", pairingSessionId);
  return env.API.fetch(new Request(target, {
    method: "GET",
    headers,
  }));
}

/** The UI owns the browser session cookie; OAuth completion stays in the API
 * Worker. Relay only the consent request and its session/CSRF proof across
 * that boundary. */
export async function proxyConsent(request: Request, env: Pick<Env, "API">): Promise<Response> {
  const headers = new Headers();
  const rawSessionCookie = request.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  if (rawSessionCookie) headers.set("cookie", rawSessionCookie);
  const csrf = request.headers.get(CSRF_HEADER);
  if (csrf) headers.set(CSRF_HEADER, csrf);
  if (request.headers.get("content-type")) headers.set("content-type", "application/json");
  return env.API.fetch(new Request(`https://chat-gateway-api.internal/_internal/consent${new URL(request.url).search}`, {
    method: request.method,
    headers,
    body: request.method === "POST" ? request.body : undefined,
  }));
}

export async function proxyVerifyCode(request: Request, env: Pick<Env, "API">, clientId: string): Promise<Response> {
  const cookies = parseCookies(request);
  const csrf = checkCsrf(request, cookies);
  if (!csrf.ok) return csrf.response;
  const headers = new Headers({ "content-type": "application/json" });
  const authCookies = request.headers.get("cookie")?.split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${SESSION_COOKIE}=`) || part.startsWith(`${CSRF_COOKIE}=`)) ?? [];
  if (authCookies.length) headers.set("cookie", authCookies.join("; "));
  const csrfHeader = request.headers.get(CSRF_HEADER);
  if (csrfHeader) headers.set(CSRF_HEADER, csrfHeader);
  return env.API.fetch(new Request(`https://chat-gateway-api.internal/_internal/ui/clients/${encodeURIComponent(clientId)}/verify-code`, {
    method: "POST", headers, body: request.body,
  }));
}

/** Session-authenticated UI mutations all use the same narrow service-binding
 * bridge: only the host-only session and CSRF proof cross to the API Worker. */
export async function proxyUiMutation(request: Request, env: Pick<Env, "API">, path: string): Promise<Response> {
  const csrf = checkCsrf(request, parseCookies(request));
  if (!csrf.ok) return csrf.response;
  const headers = new Headers({ "content-type": "application/json" });
  // The API re-checks double-submit CSRF for every private management
  // mutation. Forward exactly the two proofs it needs, never the browser's
  // unrelated cookies or authorization headers.
  const authCookies = request.headers.get("cookie")?.split(";").map((part) => part.trim())
    .filter((part) => part.startsWith(`${SESSION_COOKIE}=`) || part.startsWith(`${CSRF_COOKIE}=`)) ?? [];
  if (authCookies.length) headers.set("cookie", authCookies.join("; "));
  const csrfHeader = request.headers.get(CSRF_HEADER);
  if (csrfHeader) headers.set(CSRF_HEADER, csrfHeader);
  return env.API.fetch(new Request(`https://chat-gateway-api.internal${path}`, {
    method: request.method, headers, body: request.method === "DELETE" ? undefined : request.body,
  }));
}

export async function proxyUiRead(request: Request, env: Pick<Env, "API">, path: string): Promise<Response> {
  const headers = new Headers();
  const rawSessionCookie = request.headers.get("cookie")?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  if (rawSessionCookie) headers.set("cookie", rawSessionCookie);
  // The caller selects the internal route; preserve only its query string so
  // cursor-based inbox pagination can continue without forwarding arbitrary
  // browser headers or changing the selected private path.
  const destination = new URL(`https://chat-gateway-api.internal${path}`);
  destination.search = new URL(request.url).search;
  return env.API.fetch(new Request(destination, { headers }));
}

/** A browser reaches `/consent` from the API Worker's `/authorize` redirect.
 * The UI is the only origin that can see its host-only session cookie, so it
 * owns the unauthenticated hand-off to the login SPA. `return_to` is built
 * from this fixed same-origin route rather than accepted from an arbitrary
 * caller, keeping the login continuation out of open-redirect territory. */
async function handleConsent(request: Request, env: Env): Promise<Response> {
  const cookies = parseCookies(request);
  if (request.method === "POST") {
    const csrf = checkCsrf(request, cookies);
    if (!csrf.ok) return csrf.response;
    return proxyConsent(request, env);
  }

  let session: Session | null;
  try {
    session = cookies[SESSION_COOKIE]
      ? await new KvSessionProvider(env.SESSIONS, env.DB).validate(cookies[SESSION_COOKIE])
      : null;
  } catch {
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }
  if (!session) {
    // `/consent` remains the documented JSON API endpoint for scripted
    // clients. Only an actual browser navigation gets the friendly login
    // hand-off; a JSON request must preserve the contract's standard 401.
    if (!requestsHtml(request)) return proxyConsent(request, env);
    const current = new URL(request.url);
    const login = new URL("/login", current.origin);
    login.searchParams.set("return_to", `${current.pathname}${current.search}`);
    return Response.redirect(login.toString(), 302);
  }
  if (requestsHtml(request)) {
    return new Response(APP_SHELL, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  return proxyConsent(request, env);
}

/** Shared by /login and /admin/bootstrap (T7.2) — both end the same way:
 *  a live session, both cookies set. */
function sessionCookiesResponse(session: Session): Response {
  const csrfToken = crypto.randomUUID();
  return new Response(null, {
    status: 204,
    headers: [
      ["Set-Cookie", setCookie(SESSION_COOKIE, session.sessionId, { httpOnly: true, maxAge: COOKIE_MAX_AGE_SECONDS })],
      ["Set-Cookie", setCookie(CSRF_COOKIE, csrfToken, { httpOnly: false, maxAge: COOKIE_MAX_AGE_SECONDS })],
    ],
  });
}

async function readJsonBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    const err = buildApiError("invalid_request", { message: "request body must be JSON" });
    return { ok: false, response: jsonError(err.status, err.body) };
  }
}

/** The double-submit CSRF check shared by /logout and /account/password
 *  (T7.2) — both require it only when a session cookie is actually
 *  present (openapi.yaml's CsrfToken parameter note). Returns the sessionId
 *  when the check passes (or there was nothing to check), or a Response to
 *  return immediately when it fails. */
function checkCsrf(request: Request, cookies: Record<string, string>): { ok: true; sessionId: string | undefined } | { ok: false; response: Response } {
  const sessionId = cookies[SESSION_COOKIE];
  const csrfCookie = cookies[CSRF_COOKIE];
  const csrfHeader = request.headers.get(CSRF_HEADER);
  if (sessionId && (!csrfHeader || csrfHeader !== csrfCookie)) {
    const err = buildApiError("invalid_request", { message: "missing or mismatched X-CSRF-Token" });
    return { ok: false, response: jsonError(err.status, err.body) };
  }
  return { ok: true, sessionId };
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const { email, password } = (parsed.body ?? {}) as { email?: unknown; password?: unknown };
  if (typeof email !== "string" || typeof password !== "string") {
    const err = buildApiError("invalid_request", { message: "email and password are required" });
    return jsonError(err.status, err.body);
  }

  const provider = new KvSessionProvider(env.SESSIONS, env.DB);
  let session: Session;
  try {
    session = await provider.authenticate({ email, password });
  } catch {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }

  return sessionCookiesResponse(session);
}

async function handleBootstrapAdmin(request: Request, env: Env): Promise<Response> {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const { secret, email, password } = (parsed.body ?? {}) as { secret?: unknown; email?: unknown; password?: unknown };
  if (typeof secret !== "string" || typeof email !== "string" || typeof password !== "string" || password.length < 8) {
    const err = buildApiError("invalid_request", {
      message: "secret, email, and password (8+ chars) are required",
    });
    return jsonError(err.status, err.body);
  }

  try {
    await bootstrapAdmin({ db: env.DB, providedSecret: secret, expectedSecret: env.ADMIN_BOOTSTRAP_SECRET, email, password });
  } catch {
    // Uniform rejection (bootstrapAdmin's own contract): wrong secret and
    // "an admin already exists" both land here, both 401 — never
    // distinguishable from the outside (design-spec.md §7's correction
    // note).
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }

  // T7.2 round-1 review: bootstrapAdmin() already committed the admin row
  // by this point — a failure here (transient D1/scrypt error) must not
  // surface as an unhandled exception. The operator can still recover via
  // /login (the row is a normal user row now), just not via a retried
  // /admin/bootstrap (uniform "already exists" 401).
  const provider = new KvSessionProvider(env.SESSIONS, env.DB);
  let session: Session;
  try {
    session = await provider.authenticate({ email, password });
  } catch {
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }
  return sessionCookiesResponse(session);
}

async function handleChangePassword(request: Request, env: Env): Promise<Response> {
  const cookies = parseCookies(request);
  const csrf = checkCsrf(request, cookies);
  if (!csrf.ok) return csrf.response;
  if (!csrf.sessionId) {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }

  // T7.2 round-1 review: SessionProvider.validate()'s documented contract
  // (contracts/auth.ts) is "null for missing/expired, a normal empty
  // result, not an error path" — but KvSessionProvider.validate() now does
  // a D1 read on every call (the T7.2 disabled-check) and can throw on a
  // transient backend error, which is NOT that contract. Translate any
  // throw to 500 rather than letting it escape as an unhandled exception —
  // fail-closed either way (no session is treated as no session), but with
  // this route's normal error envelope instead of an opaque platform error.
  const provider = new KvSessionProvider(env.SESSIONS, env.DB);
  let session: Session | null;
  try {
    session = await provider.validate(csrf.sessionId);
  } catch {
    const err = buildApiError("internal_error", {});
    return jsonError(err.status, err.body);
  }
  if (!session) {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const { oldPassword, newPassword } = (parsed.body ?? {}) as { oldPassword?: unknown; newPassword?: unknown };
  if (typeof oldPassword !== "string" || typeof newPassword !== "string" || newPassword.length < 8) {
    const err = buildApiError("invalid_request", { message: "oldPassword and newPassword (8+ chars) are required" });
    return jsonError(err.status, err.body);
  }

  try {
    await provider.changePassword(session.userId, oldPassword, newPassword);
  } catch {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }

  return new Response(null, { status: 204 });
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const cookies = parseCookies(request);
  // Checked before touching the session store either way (openapi.yaml's
  // /logout description, T7.1 ADDITION note) — a CSRF-rejected request
  // never invalidates anything, even if it happens to carry a live session
  // cookie. Only enforced when a session cookie is actually present: a
  // caller with no session has nothing for CSRF to protect, and /logout
  // must stay idempotent for that case regardless (openapi.yaml: "logging
  // out without a session is still 204, so a stale tab cannot get stuck").
  const csrf = checkCsrf(request, cookies);
  if (!csrf.ok) return csrf.response;

  if (csrf.sessionId) {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    await provider.invalidate(csrf.sessionId);
  }

  return new Response(null, {
    status: 204,
    headers: [
      ["Set-Cookie", expireCookie(SESSION_COOKIE)],
      ["Set-Cookie", expireCookie(CSRF_COOKIE)],
    ],
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/login" && request.method === "GET") {
      return new Response(APP_SHELL, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/login" && request.method === "POST") {
      return handleLogin(request, env);
    }
    if (url.pathname === "/logout" && request.method === "POST") {
      return handleLogout(request, env);
    }
    if (url.pathname === "/admin/bootstrap" && request.method === "POST") {
      return handleBootstrapAdmin(request, env);
    }
    if (url.pathname === "/account/password" && request.method === "POST") {
      return handleChangePassword(request, env);
    }
    if (url.pathname === "/consent" && (request.method === "GET" || request.method === "POST")) {
      return handleConsent(request, env);
    }
    if (url.pathname === "/api/pairing-events") {
      return proxyPairingEvents(request, env);
    }
    if (url.pathname === "/api/clients") {
      if (request.method === "GET") return proxyDashboardClients(request, env);
      if (request.method === "POST") return proxyUiMutation(request, env, "/_internal/ui/clients");
    }
    if (url.pathname === "/api/disclosures/wechat-pairing-risk" && request.method === "POST") {
      return proxyUiMutation(request, env, "/_internal/ui/disclosures/wechat-pairing-risk");
    }
    if (url.pathname === "/api/me" && request.method === "GET") {
      return proxyUiRead(request, env, "/_internal/ui/me");
    }
    if (url.pathname === "/api/mcp-grants") {
      if (request.method === "GET") return proxyUiRead(request, env, "/_internal/ui/mcp-grants");
    }
    const grantMatch = /^\/api\/mcp-grants\/([^/]+)$/.exec(url.pathname);
    if (grantMatch && request.method === "DELETE") {
      try { return proxyUiMutation(request, env, `/_internal/ui/mcp-grants/${encodeURIComponent(decodeURIComponent(grantMatch[1]!))}`); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const grantDisplayNameMatch = /^\/api\/mcp-grants\/([^/]+)\/display-name$/.exec(url.pathname);
    if (grantDisplayNameMatch && request.method === "PATCH") {
      try { return proxyUiMutation(request, env, `/_internal/ui/mcp-grants/${encodeURIComponent(decodeURIComponent(grantDisplayNameMatch[1]!))}/display-name`); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    if (url.pathname === "/api/users") {
      if (request.method === "GET") return proxyUiRead(request, env, "/_internal/ui/users");
      if (request.method === "POST") return proxyUiMutation(request, env, "/_internal/ui/users");
    }
    const userAction = /^\/api\/users\/([^/]+)\/(password|deactivate|reactivate)$/.exec(url.pathname);
    if (userAction && request.method === "POST") {
      try { return proxyUiMutation(request, env, `/_internal/ui/users/${encodeURIComponent(decodeURIComponent(userAction[1]!))}/${userAction[2]}`); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const attachmentMatch = /^\/api\/inbox\/attachments\/([^/]+)$/.exec(url.pathname);
    if (attachmentMatch && request.method === "GET") {
      try { return proxyUiRead(request, env, `/_internal/ui/inbox/attachments/${encodeURIComponent(decodeURIComponent(attachmentMatch[1]!))}`); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const verifyMatch = /^\/api\/clients\/([^/]+)\/verify-code$/.exec(url.pathname);
    if (verifyMatch && request.method === "POST") {
      try {
        return proxyVerifyCode(request, env, decodeURIComponent(verifyMatch[1]!));
      } catch {
        return new Response("not found", { status: 404 });
      }
    }
    const clientMatch = /^\/api\/clients\/([^/]+)$/.exec(url.pathname);
    if (clientMatch && request.method === "DELETE") {
      try { return proxyUiMutation(request, env, `/_internal/ui/clients/${encodeURIComponent(decodeURIComponent(clientMatch[1]!))}`); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const repairMatch = /^\/api\/clients\/([^/]+)\/re-pair$/.exec(url.pathname);
    if (repairMatch && request.method === "POST") {
      try { return proxyUiMutation(request, env, `/_internal/ui/clients/${encodeURIComponent(decodeURIComponent(repairMatch[1]!))}/re-pair`); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const conversationsMatch = /^\/api\/clients\/([^/]+)\/conversations$/.exec(url.pathname);
    if (conversationsMatch && request.method === "GET") {
      try { return proxyUiRead(request, env, `/_internal/ui/clients/${encodeURIComponent(decodeURIComponent(conversationsMatch[1]!))}/conversations`); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    const messagesMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
    if (messagesMatch && request.method === "GET") {
      try { return proxyUiRead(request, env, `/_internal/ui/conversations/${encodeURIComponent(decodeURIComponent(messagesMatch[1]!))}/messages`); } catch {
        return jsonError(404, buildApiError("not_found", {}).body);
      }
    }
    if (url.pathname === "/api/admin/users" && request.method === "GET") {
      return proxyUiRead(request, env, "/_internal/ui/admin/users");
    }
    const adminClients = /^\/api\/admin\/users\/([^/]+)\/clients$/.exec(url.pathname);
    if (adminClients && request.method === "GET") {
      try { return proxyUiRead(request, env, `/_internal/ui/admin/users/${encodeURIComponent(decodeURIComponent(adminClients[1]!))}/clients`); } catch { return new Response("not found", { status: 404 }); }
    }
    const adminConversations = /^\/api\/admin\/users\/([^/]+)\/clients\/([^/]+)\/conversations$/.exec(url.pathname);
    if (adminConversations && request.method === "GET") {
      try { return proxyUiRead(request, env, `/_internal/ui/admin/users/${encodeURIComponent(decodeURIComponent(adminConversations[1]!))}/clients/${encodeURIComponent(decodeURIComponent(adminConversations[2]!))}/conversations`); } catch { return new Response("not found", { status: 404 }); }
    }
    const adminMessages = /^\/api\/admin\/users\/([^/]+)\/clients\/([^/]+)\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
    if (adminMessages && request.method === "GET") {
      try { return proxyUiRead(request, env, `/_internal/ui/admin/users/${encodeURIComponent(decodeURIComponent(adminMessages[1]!))}/clients/${encodeURIComponent(decodeURIComponent(adminMessages[2]!))}/conversations/${encodeURIComponent(decodeURIComponent(adminMessages[3]!))}/messages`); } catch { return new Response("not found", { status: 404 }); }
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
