/**
 * Chat Gateway — contract-local SessionProvider reference/stub pair (C1.4)
 *
 * NOT implementation code, same status as C1.3's `reference-pairing-stub.ts`
 * (which this file is deliberately modelled on). Exists solely to drive
 * C1.4's OQ2 proof obligation: T7.1's "Tests first" line requires
 * `SessionProvider` to be provable by writing *two* implementations — the
 * real email+password one, and a second (OIDC) — "with no change outside
 * the module". This file is that proof; `auth.session-provider.test.ts`
 * drives both through one shared test body.
 *
 * Neither class here is production-grade: `EmailPasswordSessionStub` hashes
 * with a placeholder (not scrypt — T7.1's real "Implementation" line names
 * `node:crypto` scrypt, which is out of scope for a contract-layer stub),
 * and `OidcSessionStub` fakes an IdP round trip with an in-memory map
 * instead of a real authorization-code exchange. What both classes DO prove
 * for real: `authenticate()` accepting a wholly different `Credentials`
 * shape per implementation, while `validate()`/`rotate()`/`invalidate()`
 * and the `Session` shape they return are identical and swappable — which
 * is the actual claim OQ2's ruling rests on ("the seam is contract-fixed in
 * Phase 1"). Must never be imported by production code (same rule as
 * `reference-pairing-stub.ts`) — structurally enforced by T2.1's
 * `test/architecture-rules.mjs` (`no-stub-import` rule, added T7.1 round-3
 * review, 2026-08-20, when this file first became cross-package
 * importable — see below).
 *
 * Exported from package.json (T7.1) so `apps/ui/test/session-routes.test.ts`
 * can import `OidcSessionStub` cross-package to re-run this file's seam
 * proof against the real `KvSessionProvider`, not just against
 * `EmailPasswordSessionStub`. The export is `./session-provider-stub` (no
 * separate "-test-only" subpath); `no-stub-import`'s `pathNot` exemption
 * for `*.test.ts` is what actually keeps this test-only, not the lack of
 * an exports entry.
 */

import type { Session, SessionProvider } from "./auth.js";

// ============================================================================
// Shared in-memory session store — deliberately the ONLY code shared between
// the two implementations below, and it lives here (not in auth.ts) because
// it is test-fixture plumbing, not part of the contract. A real
// implementation's session store (KV, per T7.1) is themselves-specific;
// nothing about the interface requires them to share a backing store, and
// this file doesn't pretend otherwise — it just avoids writing the same
// 15 lines of Map bookkeeping twice.
// ============================================================================

let sessionCounter = 0;

function nextSessionId(prefix: string): string {
  sessionCounter += 1;
  return `${prefix}-${sessionCounter}`;
}

const SESSION_TTL_MS = 30 * 60_000; // 30 minutes, arbitrary — not a contract value

class InMemorySessionStore {
  private readonly sessions = new Map<string, Session>();

  mint(userId: string, idPrefix: string, now: number): Session {
    const session: Session = {
      userId,
      sessionId: nextSessionId(idPrefix),
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    };
    this.sessions.set(session.sessionId, session);
    return session;
  }

  async validate(sessionId: string): Promise<Session | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(sessionId);
      return null;
    }
    return session;
  }

  async rotate(sessionId: string, idPrefix: string, now: number): Promise<Session> {
    const existing = await this.validate(sessionId);
    if (!existing) {
      throw new Error(
        `rotate() called with a sessionId that does not resolve to a live session: ${sessionId}`,
      );
    }
    this.sessions.delete(sessionId);
    return this.mint(existing.userId, idPrefix, now);
  }

  async invalidate(sessionId: string): Promise<void> {
    // Idempotent: deleting an absent key is a no-op, not an error — matches
    // SessionProvider.invalidate()'s contract (mirrors openapi.yaml's
    // logout: "still 204, so a stale tab cannot get stuck").
    this.sessions.delete(sessionId);
  }
}

// ============================================================================
// Reference implementation 1: email + password (T7.1's real, shipped shape).
// ============================================================================

export interface EmailPasswordCredentials {
  email: string;
  password: string;
}

/**
 * Placeholder-hashed (`fakeHash`, NOT scrypt) — the point of this stub is
 * proving the interface shape, not producing a secure credential store.
 * T7.1's real implementation uses `node:crypto` scrypt, per the plan
 * ("`argon2` is *not* available in `workerd`").
 */
function fakeHash(password: string): string {
  return `fakehash:${password.length}:${password.slice(0, 1)}`;
}

export class EmailPasswordSessionStub
  implements SessionProvider<EmailPasswordCredentials>
{
  private readonly store = new InMemorySessionStore();
  private readonly users = new Map<string, { userId: string; passwordHash: string }>();

  /** Test-only seam to register a user — not part of SessionProvider. */
  registerUser(userId: string, email: string, password: string): void {
    this.users.set(email, { userId, passwordHash: fakeHash(password) });
  }

  async authenticate(credentials: EmailPasswordCredentials): Promise<Session> {
    const record = this.users.get(credentials.email);
    if (!record || record.passwordHash !== fakeHash(credentials.password)) {
      throw new Error("invalid email or password");
    }
    return this.store.mint(record.userId, "eps", Date.now());
  }

  validate(sessionId: string): Promise<Session | null> {
    return this.store.validate(sessionId);
  }

  rotate(sessionId: string): Promise<Session> {
    return this.store.rotate(sessionId, "eps", Date.now());
  }

  invalidate(sessionId: string): Promise<void> {
    return this.store.invalidate(sessionId);
  }
}

// ============================================================================
// Reference implementation 2: an OIDC stub — proves OQ2's "an IdP as a
// second one" is expressible through the SAME interface with no change to
// auth.ts's SessionProvider declaration.
// ============================================================================

export interface OidcCredentials {
  /** Stands in for a real authorization code an IdP would issue after its
   *  own login UI. This stub never contacts a network — it just looks the
   *  code up in a fixture map (`issueAuthorizationCode` below), which is
   *  enough to prove the *shape* of the seam without standing up a fake
   *  OIDC provider. */
  authorizationCode: string;
}

export class OidcSessionStub implements SessionProvider<OidcCredentials> {
  private readonly store = new InMemorySessionStore();
  private readonly pendingCodes = new Map<string, string>(); // code -> userId

  /** Test-only seam standing in for an IdP's authorization endpoint —
   *  "issues" a one-time code for a user, analogous to what a real IdP
   *  redirect would carry back. Not part of SessionProvider. */
  issueAuthorizationCode(userId: string): string {
    const code = nextSessionId("oidc-code");
    this.pendingCodes.set(code, userId);
    return code;
  }

  async authenticate(credentials: OidcCredentials): Promise<Session> {
    const userId = this.pendingCodes.get(credentials.authorizationCode);
    if (!userId) {
      throw new Error("invalid or already-consumed authorization code");
    }
    // One-time use, like a real OIDC code.
    this.pendingCodes.delete(credentials.authorizationCode);
    return this.store.mint(userId, "oidc", Date.now());
  }

  validate(sessionId: string): Promise<Session | null> {
    return this.store.validate(sessionId);
  }

  rotate(sessionId: string): Promise<Session> {
    return this.store.rotate(sessionId, "oidc", Date.now());
  }

  invalidate(sessionId: string): Promise<void> {
    return this.store.invalidate(sessionId);
  }
}
