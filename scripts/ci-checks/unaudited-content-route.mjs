// CI check: no content-returning route without an audit write (T2.4/T7.6,
// plan §3.5; design-spec §12 — covers third-party OAuth-client reads of
// message content, not just admin activity). contracts/auth.ts's
// CONTENT_ROUTES_REQUIRING_AUDIT (C1.4) is the generator input: the four
// operationIds that MUST call the audit-log write path exactly once.
//
// The file map follows the registered-handler modules. It is deliberately
// existsSync-guarded for the two T8.2 admin operations, which do not expose
// content until their handlers land; listMessages already has a live route
// and is checked on every CI run.
import { existsSync, readFileSync } from "node:fs";

// A deliberately narrow source check: handler modules must call the one
// audited-content writer rather than hand-copying audit-log columns.
/** @param {string} handlerSourceText @param {string} operationId @returns {boolean} */
export function hasAuditWrite(handlerSourceText, operationId) {
  const handlerStart = handlerSourceText.indexOf(`registerHandler("${operationId}"`);
  if (handlerStart === -1) return false;
  const nextHandler = handlerSourceText.indexOf("registerHandler(", handlerStart + 1);
  const handlerBody = handlerSourceText.slice(handlerStart, nextHandler === -1 ? undefined : nextHandler);
  const calls = handlerBody.match(/\bawait\s+writeContentAccessAudit\s*\(/g) ?? [];
  return calls.length === 1 && new RegExp(`operationId:\\s*["']${operationId}["']`).test(handlerBody);
}

/** @type {Readonly<Record<string, string>>} */
export const ROUTE_HANDLER_FILES = {
  listMessages: "apps/api/src/handlers/conversations.ts",
  downloadAttachment: "apps/api/src/handlers/attachments.ts",
  consumeAttachmentDownload: "apps/api/src/handlers/attachments.ts",
  adminListUserMessages: "apps/api/src/handlers/admin-content.ts",
  adminListUserConversations: "apps/api/src/handlers/admin-content.ts",
};

/** @returns {string[]} operationIds whose handler exists but has no audit write */
export function findUnauditedContentRoutes() {
  const missing = [];
  for (const [operationId, filePath] of Object.entries(ROUTE_HANDLER_FILES)) {
    if (!existsSync(filePath)) continue;
    if (!hasAuditWrite(readFileSync(filePath, "utf8"), operationId)) missing.push(operationId);
  }
  return missing;
}
