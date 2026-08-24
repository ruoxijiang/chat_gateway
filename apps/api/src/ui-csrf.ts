import { buildApiError } from "@chat-gateway/core";
import { jsonError } from "./router.js";

/** The UI Worker proxy is deliberately not the CSRF authority. Every
 * private API mutation checks the same double-submit proof after the service
 * binding has crossed the host-only session boundary. */
export function requireUiCsrf(request: Request): Response | null {
  const header = request.headers.get("x-csrf-token");
  const cookie = request.headers.get("cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith("cg_csrf="))?.slice("cg_csrf=".length);
  let token: string | undefined;
  try { token = cookie === undefined ? undefined : decodeURIComponent(cookie); } catch { token = undefined; }
  return header && token && header === token
    ? null
    : jsonError(400, buildApiError("invalid_request", { message: "missing or mismatched X-CSRF-Token" }).body);
}
