// CI check: no content-returning route without an audit write (T2.4/T7.6,
// plan §3.5; design-spec §12 — covers third-party OAuth-client reads of
// message content, not just admin activity). contracts/auth.ts's
// CONTENT_ROUTES_REQUIRING_AUDIT (C1.4) is the generator input: the three
// operationIds that MUST call the audit-log write path exactly once.
//
// No route handler exists yet — Phase 4 (apps/api's REST endpoints) hasn't
// started. ROUTE_HANDLER_FILES below is a *provisional* file-location
// convention this check will look for once handlers exist; update it
// alongside whatever T4.1's actual routing convention turns out to be. Until
// then, findUnauditedContentRoutes() gracefully has nothing to check
// (existsSync-guarded, same pattern as every other real-code integration
// scan in this repo) — the part that matters today is hasAuditWrite() being
// correct and unit-tested (T2.8: inline good/bad inputs).
import { existsSync, readFileSync } from "node:fs";

/** @param {string} handlerSourceText @returns {boolean} */
export function hasAuditWrite(handlerSourceText) {
  return /\binsertAuditLogEntry\s*\(/.test(handlerSourceText);
}

/** @type {Readonly<Record<string, string>>} */
export const ROUTE_HANDLER_FILES = {
  listMessages: "apps/api/src/routes/list-messages.ts",
  adminListUserMessages: "apps/api/src/routes/admin-list-user-messages.ts",
  adminListUserConversations: "apps/api/src/routes/admin-list-user-conversations.ts",
};

/** @returns {string[]} operationIds whose handler exists but has no audit write */
export function findUnauditedContentRoutes() {
  const missing = [];
  for (const [operationId, filePath] of Object.entries(ROUTE_HANDLER_FILES)) {
    if (!existsSync(filePath)) continue;
    if (!hasAuditWrite(readFileSync(filePath, "utf8"))) missing.push(operationId);
  }
  return missing;
}
