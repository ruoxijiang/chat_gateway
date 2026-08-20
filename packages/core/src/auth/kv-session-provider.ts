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

interface StoredSession {
  userId: string;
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
      .prepare("SELECT id, password_hash FROM users WHERE email = ?")
      .bind(credentials.email)
      .first<UserRow>();
    // Uniform rejection (SessionProvider.authenticate()'s own contract):
    // "no such user" and "wrong password" both throw the same message.
    // verifyPassword(..., null) still does scrypt work against a fixed
    // dummy salt (see scrypt.ts) so a nonexistent email isn't measurably
    // faster than a real mismatch.
    const ok = await verifyPassword(credentials.password, row?.password_hash ?? null);
    if (!row || !ok) {
      throw new Error("invalid email or password");
    }
    const now = Date.now();
    const session: StoredSession = { userId: row.id, createdAt: now, expiresAt: now + SESSION_TTL_MS };
    const sessionId = crypto.randomUUID();
    await this.put(sessionId, session);
    return toSession(sessionId, session);
  }

  async validate(sessionId: string): Promise<Session | null> {
    const raw = await this.kv.get(kvKey(sessionId));
    if (!raw) return null;
    const stored = JSON.parse(raw) as StoredSession;
    if (stored.expiresAt <= Date.now()) {
      // Expired but not yet evicted by KV's own TTL (clock skew, or a read
      // racing eviction) — treat identically to "missing," matching
      // validate()'s "normal empty result, not an error path" contract.
      await this.kv.delete(kvKey(sessionId));
      return null;
    }
    return toSession(sessionId, stored);
  }

  async rotate(sessionId: string): Promise<Session> {
    const existing = await this.validate(sessionId);
    if (!existing) {
      throw new Error(`rotate() called with a sessionId that does not resolve to a live session: ${sessionId}`);
    }
    await this.kv.delete(kvKey(sessionId));
    const now = Date.now();
    const session: StoredSession = { userId: existing.userId, createdAt: now, expiresAt: now + SESSION_TTL_MS };
    const newSessionId = crypto.randomUUID();
    await this.put(newSessionId, session);
    return toSession(newSessionId, session);
  }

  async invalidate(sessionId: string): Promise<void> {
    // Idempotent by construction: KVNamespace.delete() on a missing key is
    // a no-op, not an error — matches invalidate()'s contract directly.
    await this.kv.delete(kvKey(sessionId));
  }
}

/** Exported for T7.2's admin-bootstrap flow and any future user-creation
 *  path — not part of SessionProvider itself (credential *storage* is a
 *  concern above the interface, same layering as EmailPasswordSessionStub's
 *  test-only registerUser()). */
export { hashPassword };
