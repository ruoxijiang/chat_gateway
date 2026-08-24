// T7.1 — the real, shipped SessionProvider<EmailPasswordCredentials>
// (design-spec §7 auth layer 1, OQ2's ruling). Lives here (not apps/ui/src)
// so a later task (T7.3, the OAuth AS's /authorize route on apps/api) can
// import the same class to validate an existing session cookie against the
// same KV-backed store — packages/core has no apps/mcp import restriction
// that would block this (test/architecture-rules.mjs only forbids
// apps/mcp -> packages/core).
//
// contracts/session-provider-stub.ts's EmailPasswordSessionStub proves the
// *interface* shape with a placeholder hash and an in-memory store; this is
// the real implementation it stood in for — node:crypto scrypt (./scrypt.ts)
// instead of a placeholder, D1 instead of an in-memory user map, KV instead
// of an in-memory session map.
import type { Session, SessionProvider } from "@chat-gateway/contracts/auth";
import { hashPassword, verifyPassword } from "./scrypt.js";
import { adminExists, bootstrapAdmin } from "./admin-bootstrap.js";
import { denyActiveUserGrants } from "./oauth-grant-revocation.js";

export interface EmailPasswordCredentials {
  email: string;
  password: string;
}

const KV_KEY_PREFIX = "session:";
// 24h, arbitrary — not pinned by design-spec.md or C1.4 (unlike
// contracts/session-provider-stub.ts's 30-minute stub value, this is the
// real shipped default). Revisit if OQ2 is ever reopened with a stated
// requirement.
const SESSION_TTL_MS = 24 * 60 * 60_000;

/** KV's private session envelope. The copied sessionVersion is not sent to
 * the browser; validate() compares it with D1 to invalidate every live
 * session after a password or administrator security action. */
interface StoredSession {
  userId: string;
  sessionVersion: number;
  createdAt: number;
  expiresAt: number;
}

function kvKey(sessionId: string): string {
  return `${KV_KEY_PREFIX}${sessionId}`;
}

function toSession(sessionId: string, stored: StoredSession): Session {
  return { sessionId, userId: stored.userId, createdAt: stored.createdAt, expiresAt: stored.expiresAt };
}

interface UserRow {
  id: string;
  password_hash: string | null;
  disabled: 0 | 1;
  session_version: number;
}

export class KvSessionProvider implements SessionProvider<EmailPasswordCredentials> {
  constructor(
    private readonly kv: KVNamespace,
    private readonly db: D1Database,
  ) {}

  private async put(sessionId: string, stored: StoredSession): Promise<void> {
    const ttlSeconds = Math.max(60, Math.ceil((stored.expiresAt - Date.now()) / 1000));
    await this.kv.put(kvKey(sessionId), JSON.stringify(stored), { expirationTtl: ttlSeconds });
  }

  async authenticate(credentials: EmailPasswordCredentials): Promise<Session> {
    const row = await this.db
      .prepare("SELECT id, password_hash, disabled, session_version FROM users WHERE email = ?")
      .bind(credentials.email)
      .first<UserRow>();
    // Uniform rejection (SessionProvider.authenticate()'s own contract):
    // "no such user", "wrong password", and "disabled" (T7.2) all throw the
    // same message. verifyPassword(..., null) still does scrypt work
    // against a fixed dummy salt (see scrypt.ts) so none of these is
    // measurably faster than a real mismatch — including disabled, which
    // is why the row.disabled check happens after awaiting verifyPassword,
    // not before it as a short-circuit.
    const ok = await verifyPassword(credentials.password, row?.password_hash ?? null);
    if (!row || row.disabled || !ok) {
      throw new Error("invalid email or password");
    }
    const now = Date.now();
    const session: StoredSession = { userId: row.id, sessionVersion: row.session_version, createdAt: now, expiresAt: now + SESSION_TTL_MS };
    const sessionId = crypto.randomUUID();
    await this.put(sessionId, session);
    return toSession(sessionId, session);
  }

  async validate(sessionId: string): Promise<Session | null> {
    const raw = await this.kv.get(kvKey(sessionId));
    if (!raw) return null;
    const stored = JSON.parse(raw) as Partial<StoredSession>;
    if (
      typeof stored.userId !== "string" ||
      typeof stored.sessionVersion !== "number" ||
      !Number.isSafeInteger(stored.sessionVersion) ||
      stored.sessionVersion < 1 ||
      typeof stored.createdAt !== "number" ||
      typeof stored.expiresAt !== "number" ||
      stored.expiresAt <= Date.now()
    ) {
      // Expired but not yet evicted by KV's own TTL (clock skew, or a read
      // racing eviction) — treat identically to "missing," matching
      // validate()'s "normal empty result, not an error path" contract.
      await this.kv.delete(kvKey(sessionId));
      return null;
    }
    const storedSession = stored as StoredSession;
    // T7.2: re-checked against D1 on every validate(), not just at
    // authenticate() time — design-spec §7's "can be disabled if
    // compromised" only does what it says if disabling kills an
    // ALREADY-LIVE session immediately, not just future logins (the whole
    // point of incident response for a stolen credential/cookie). The cost
    // is one extra D1 read per validate() call; accepted for now, revisit
    // if this becomes a real bottleneck (KV alone cannot answer this —
    // sessions carry no disabled flag of their own, and duplicating it
    // into KV would just move the staleness problem instead of solving it).
    const userRow = await this.db.prepare("SELECT disabled, session_version FROM users WHERE id = ?").bind(storedSession.userId).first<{
      disabled: 0 | 1;
      session_version: number;
    }>();
    if (!userRow || userRow.disabled || userRow.session_version !== storedSession.sessionVersion) {
      await this.kv.delete(kvKey(sessionId));
      return null;
    }
    return toSession(sessionId, storedSession);
  }

  async rotate(sessionId: string): Promise<Session> {
    const existing = await this.validate(sessionId);
    if (!existing) {
      throw new Error(`rotate() called with a sessionId that does not resolve to a live session: ${sessionId}`);
    }
    await this.kv.delete(kvKey(sessionId));
    const now = Date.now();
    const current = await this.db.prepare("SELECT session_version FROM users WHERE id = ? AND disabled = 0")
      .bind(existing.userId).first<{ session_version: number }>();
    if (!current) throw new Error("rotate() called after session owner became unavailable");
    const session: StoredSession = { userId: existing.userId, sessionVersion: current.session_version, createdAt: now, expiresAt: now + SESSION_TTL_MS };
    const newSessionId = crypto.randomUUID();
    await this.put(newSessionId, session);
    return toSession(newSessionId, session);
  }

  async invalidate(sessionId: string): Promise<void> {
    // Idempotent by construction: KVNamespace.delete() on a missing key is
    // a no-op, not an error — matches invalidate()'s contract directly.
    await this.kv.delete(kvKey(sessionId));
  }

  /** T7.2 "credential rotation" — not part of `SessionProvider` (rotating a
   *  *password* is specific to this email+password implementation; an
   *  IdP-backed one has no local password to rotate at all). Requires the
   *  live `oldPassword`, not just a valid session: a hijacked session
   *  cookie alone (e.g. via XSS) must not be sufficient to lock the real
   *  owner out (design-spec.md §7's correction note). Throws uniformly
   *  (unknown user / wrong old password / disabled) — same convention as
   *  `authenticate()`. */
  async changePassword(userId: string, oldPassword: string, newPassword: string): Promise<void> {
    const row = await this.db
      .prepare("SELECT id, password_hash, disabled, session_version FROM users WHERE id = ?")
      .bind(userId)
      .first<UserRow>();
    const ok = await verifyPassword(oldPassword, row?.password_hash ?? null);
    if (!row || row.disabled || !ok) {
      throw new Error("invalid credentials");
    }
    const newHash = await hashPassword(newPassword);
    // D1 revocation happens before the credential write. Provider cleanup is
    // durable/retryable, but the mirror denies bearer access immediately and
    // a later write failure can only be conservative (password unchanged,
    // grants revoked), never leave a changed password with old tokens live.
    await denyActiveUserGrants(this.db, userId, userId, "password_reset");
    await this.db
      .prepare("UPDATE users SET password_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?")
      .bind(newHash, Date.now(), userId)
      .run();
  }
}

/** Exported for T7.2's admin-bootstrap flow and any future user-creation
 *  path — not part of SessionProvider itself (credential *storage* is a
 *  concern above the interface, same layering as EmailPasswordSessionStub's
 *  test-only registerUser()). */
export { hashPassword };

/** Re-exported from ./admin-bootstrap.js so apps/ui only needs the one
 *  "@chat-gateway/core/auth" entry point (mirrors hashPassword's own
 *  re-export above) — bootstrapAdmin()/adminExists() aren't part of
 *  SessionProvider, but are email+password-specific like this class is. */
export { adminExists, bootstrapAdmin };
export type { BootstrapAdminInput } from "./admin-bootstrap.js";
export { authorizeOperation, grantIncludesClient } from "./authorization.js";
export type { AuthorizationGrant, RouteAuthorization } from "./authorization.js";
export { denyActiveUserGrants } from "./oauth-grant-revocation.js";
export {
  createManagedUser,
  deactivateManagedUser,
  reactivateManagedUser,
  resetManagedUserPassword,
} from "./user-lifecycle.js";
export type { ManagedUserRecord } from "./user-lifecycle.js";
