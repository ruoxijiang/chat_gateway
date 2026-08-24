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

/** Safe facts the UI may use to choose navigation. This is not an authority
 * token: API routes must independently authorize the session on every call. */
export interface Viewer {
  email: string;
  isAdmin: boolean;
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
    name: string;
  };
  scopes: Scope[];
  clientIds: string[];
  createdAt: number;
}

/** Private projection for an inbox attachment. `caption` is intentionally
 * separated from public Message because attachment captions are internal to
 * the existing public wire contract. */
export interface InboxAttachmentProjection {
  attachmentId: string;
  contentType: string;
  caption: string | null;
  inline: boolean;
}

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
