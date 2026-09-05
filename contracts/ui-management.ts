/**
 * T14.1 — Private UI management contract.
 *
 * These are deliberately not OpenAPI DTOs. They cross only the authenticated
 * UI Worker → API Worker service binding and keep account administration,
 * attachment streaming, and OAuth-grant management out of the public `/v1`
 * surface. Every route using them still performs server-side session, role,
 * ownership, and CSRF checks.
 */

import type { Scope } from "./auth.js";

export type PrivateUiSessionAuthority = "session" | "session_admin" | "session_owner";

/** Reviewable service-binding-only route contract. `csrf: true` means the API
 * Worker must validate the existing same-origin CSRF mechanism before it
 * changes state; the UI Worker proxy is not itself authorization. */
export const PRIVATE_UI_ROUTE_CONTRACTS = [
  { method: "GET", path: "/ui/me", authority: "session", csrf: false, response: "Viewer" },
  { method: "GET", path: "/ui/users", authority: "session_admin", csrf: false, response: "ManagedUser[]" },
  { method: "POST", path: "/ui/users", authority: "session_admin", csrf: true, request: "CreateManagedUserRequest", response: "ManagedUser" },
  { method: "POST", path: "/ui/users/:id/password", authority: "session_admin", csrf: true, request: "ResetManagedUserPasswordRequest", response: "empty" },
  { method: "POST", path: "/ui/users/:id/deactivate", authority: "session_admin", csrf: true, response: "empty" },
  { method: "POST", path: "/ui/users/:id/reactivate", authority: "session_admin", csrf: true, response: "empty" },
  { method: "GET", path: "/ui/mcp-grants", authority: "session", csrf: false, response: "ConnectedMcpApp[]" },
  { method: "PATCH", path: "/ui/mcp-grants/:grantId/display-name", authority: "session_owner", csrf: true, request: "UpdateMcpAppDisplayNameRequest", response: "McpAppDisplayName" },
  { method: "DELETE", path: "/ui/mcp-grants/:grantId", authority: "session_owner", csrf: true, response: "empty" },
  // Cross-user IDs return the ordinary not_found response. This route does
  // not confer admin content viewing; that stays on the audited admin path.
  { method: "GET", path: "/ui/inbox/attachments/:attachmentId", authority: "session_owner", csrf: false, response: "attachment_stream", notFoundForCrossOwner: true },
] as const;

/** All non-GET private routes are CSRF-protected. GET attachment delivery is
 * intentionally read-only and is owner-authorized by the route itself. */
export type PrivateUiRouteContract = (typeof PRIVATE_UI_ROUTE_CONTRACTS)[number];

/** Safe facts the UI may use to choose navigation. This is not an authority
 * token: API routes must independently authorize the session on every call. */
export interface Viewer {
  email: string;
  isAdmin: boolean;
}

/** Epoch milliseconds from the server, rendered in the viewer's locale and
 * time zone. The discriminant makes never and unknown mutually exclusive;
 * relative age is floored to whole seconds and switches at 60 seconds, 60
 * minutes, and 24 hours. */
export type FreshnessTimestamp =
  | { state: "known"; value: number }
  | { state: "never" }
  | { state: "unknown" };

/** lastSuccessfulPoll and healthUpdated are independent facts. A UI must not
 * call healthUpdated a successful poll. */
export interface ClientFreshness {
  lastSuccessfulPoll: FreshnessTimestamp;
  healthUpdated: FreshnessTimestamp;
}

function assertUnicodeScalarValues(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const following = value.charCodeAt(index + 1);
      if (following < 0xdc00 || following > 0xdfff) throw new RangeError("label must contain Unicode scalar values");
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new RangeError("label must contain Unicode scalar values");
    }
  }
}

/** Canonical optional-label rule shared by every creation surface. The rule
 * rejects malformed UTF-16/unpaired surrogates and labels longer than 128
 * Unicode scalar values after trim + NFC normalization. */
export function normalizeOptionalClientLabel(label: string | undefined): string | null {
  if (label === undefined) return null;
  // String.prototype.normalize replaces isolated UTF-16 surrogates on some
  // runtimes, so validate the submitted string before it has that chance.
  assertUnicodeScalarValues(label);
  const normalized = label.trim().normalize("NFC");
  if (normalized.length === 0) return null;
  assertUnicodeScalarValues(normalized);
  if (Array.from(normalized).length > 128) throw new RangeError("label must be at most 128 Unicode scalar values");
  return normalized;
}

/** A normal user as visible to the sole administrator. Password hashes,
 * session version, and internal timestamps not needed by the UI stay private. */
export interface ManagedUser {
  id: string;
  email: string;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Initial passwords are write-only request data. No response type includes
 * one, and callers must deliver it out of band. */
export interface CreateManagedUserRequest {
  email: string;
  initialPassword: string;
}

export interface ResetManagedUserPasswordRequest {
  newPassword: string;
}

/** An active, user-owned authorization grant to a connected MCP/OAuth app.
 * The app registration is shared/global; this record is not permission to
 * modify that registration. */
export interface ConnectedMcpApp {
  grantId: string;
  application: {
    id: string;
    /** Client-reported OAuth registration metadata. Never owner-editable. */
    name: string;
    /** Optional, owner-private display preference for this OAuth client. */
    displayName: string | null;
  };
  scopes: Scope[];
  clientIds: string[];
  /** The same fixed grant enumeration, enriched only with the owner's
   * connection display metadata so a human can distinguish named accounts. */
  clients: Array<{ id: string; label: string | null; platform: string }>;
  createdAt: number;
}

/** Empty/whitespace input clears the optional name using the canonical label
 * normalizer; it never changes the OAuth client's provider-reported name. */
export interface UpdateMcpAppDisplayNameRequest {
  displayName: string | null;
}

export interface McpAppDisplayName {
  displayName: string | null;
}

/** Private projection for an inbox attachment. `caption` is intentionally
 * separated from public Message because attachment captions are internal to
 * the existing public wire contract. */
export interface InboxAttachmentProjection {
  attachmentId: string;
  contentType: string;
  caption: string | null;
  disposition: "inline" | "attachment";
}

/** Owner-only inbox projection. This retains the public message fields while
 * deliberately adding the caption stored for attachment messages; it never
 * exposes R2 keys or encrypted platform references. */
export interface PrivateInboxMessage {
  id: string;
  conversationId: string;
  clientId: string;
  direction: "inbound" | "outbound";
  contentType: "text" | "image" | "file" | "video" | "voice";
  body: string | null;
  attachmentId: string | null;
  /** Derived from the stored attachment MIME using the exact private-stream
   * allowlist. The browser never decides inline safety from logical message
   * type alone. */
  attachmentDisposition: "inline" | "attachment" | null;
  inlineMediaKind: "image" | "audio" | "video" | null;
  caption: string | null;
  sentAt: number;
  status: "queued" | "sent" | "delivered" | "failed";
}

/** Immutable response policy for every private attachment stream. Handlers
 * derive disposition from the stored content type; request input never picks
 * it. All other types download as an attachment. */
export const INLINE_ATTACHMENT_CONTENT_TYPES = [
  "image/jpeg", "image/png", "image/gif", "image/webp",
  "audio/mpeg", "audio/ogg", "audio/wav",
  "video/mp4", "video/webm",
] as const;

export const PRIVATE_ATTACHMENT_HEADERS = {
  cacheControl: "private, no-store",
  contentTypeOptions: "nosniff",
} as const;

/** The action values that may enter the append-only `admin_events` table.
 * Never add a value without matching schema, repository, and redaction tests. */
export const ADMIN_EVENT_ACTIONS = [
  "user_created",
  "user_password_reset",
  "user_deactivated",
  "user_reactivated",
  "oauth_grant_revoked",
] as const;

export type AdminEventAction = (typeof ADMIN_EVENT_ACTIONS)[number];
