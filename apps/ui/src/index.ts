// T7.1 — the human session layer (design-spec §7 auth layer 1, OQ2).
// /login and /logout are hosted here per openapi.yaml's `servers:` override
// on both operations, not the API Worker. The real pairing SSE handler
// (§11) lands with T5.2/T7.x — /api/pairing-events stays a placeholder.
import { buildApiError } from "@chat-gateway/core/errors";
import { KvSessionProvider } from "@chat-gateway/core/auth";

const SESSION_COOKIE = "cg_session";
const CSRF_COOKIE = "cg_csrf";
const CSRF_HEADER = "x-csrf-token";
// Matches KvSessionProvider's own SESSION_TTL_MS (24h) — the cookie should
// not outlive the server-side session it names.
const COOKIE_MAX_AGE_SECONDS = 24 * 60 * 60;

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

function expireCookie(name: string): string {
  return `${name}=; Path=/; Secure; SameSite=Lax; Max-Age=0`;
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    const err = buildApiError("invalid_request", { message: "request body must be JSON" });
    return jsonError(err.status, err.body);
  }
  const { email, password } = (body ?? {}) as { email?: unknown; password?: unknown };
  if (typeof email !== "string" || typeof password !== "string") {
    const err = buildApiError("invalid_request", { message: "email and password are required" });
    return jsonError(err.status, err.body);
  }

  const provider = new KvSessionProvider(env.SESSIONS, env.DB);
  let session;
  try {
    session = await provider.authenticate({ email, password });
  } catch {
    const err = buildApiError("unauthenticated", {});
    return jsonError(err.status, err.body);
  }

  const csrfToken = crypto.randomUUID();
  return new Response(null, {
    status: 204,
    headers: [
      ["Set-Cookie", setCookie(SESSION_COOKIE, session.sessionId, { httpOnly: true, maxAge: COOKIE_MAX_AGE_SECONDS })],
      ["Set-Cookie", setCookie(CSRF_COOKIE, csrfToken, { httpOnly: false, maxAge: COOKIE_MAX_AGE_SECONDS })],
    ],
  });
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const cookies = parseCookies(request);
  const csrfCookie = cookies[CSRF_COOKIE];
  const csrfHeader = request.headers.get(CSRF_HEADER);
  // Checked before touching the session store either way (openapi.yaml's
  // /logout description, T7.1 ADDITION note) — a CSRF-rejected request
  // never invalidates anything, even if it happens to carry a live session
  // cookie. Only enforced when a session cookie is actually present: a
  // caller with no session has nothing for CSRF to protect, and /logout
  // must stay idempotent for that case regardless (openapi.yaml: "logging
  // out without a session is still 204, so a stale tab cannot get stuck").
  const sessionId = cookies[SESSION_COOKIE];
  if (sessionId && (!csrfHeader || csrfHeader !== csrfCookie)) {
    const err = buildApiError("invalid_request", { message: "missing or mismatched X-CSRF-Token" });
    return jsonError(err.status, err.body);
  }

  if (sessionId) {
    const provider = new KvSessionProvider(env.SESSIONS, env.DB);
    await provider.invalidate(sessionId);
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
    if (url.pathname === "/login" && request.method === "POST") {
      return handleLogin(request, env);
    }
    if (url.pathname === "/logout" && request.method === "POST") {
      return handleLogout(request, env);
    }
    if (url.pathname === "/api/pairing-events") {
      return new Response("chat-gateway-ui pairing-events not yet implemented", { status: 501 });
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
