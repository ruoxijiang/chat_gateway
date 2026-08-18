/**
 * Chat Gateway — C1.4 SessionProvider seam proof (OQ2)
 *
 * T7.1's own "Tests first" line: "a second SessionProvider implementation
 * (an OIDC stub) written in tests to prove the seam holds with no change
 * outside the module." This is that proof, run as a single shared test body
 * against BOTH `session-provider-stub.ts` implementations — if either
 * implementation needed a different assertion to pass, the seam would not
 * actually hold, and this file's structure (one `describe.each`-style loop,
 * not two independent test bodies) is what makes that failure visible
 * rather than accidentally hidden by divergent expectations per
 * implementation.
 *
 * This does NOT test T7.1's real implementation (scrypt, KV-backed
 * sessions) — that is T7.1's own job, after Phase 1. It tests that the
 * `SessionProvider` interface (`auth.ts`) is implementable, twice, with
 * meaningfully different `authenticate()` inputs, and that everything
 * downstream of `authenticate()` behaves identically either way.
 */

import { describe, it, expect } from "vitest";
import type { Session, SessionProvider } from "./auth.js";
import {
  EmailPasswordSessionStub,
  OidcSessionStub,
} from "./session-provider-stub.js";

/**
 * Deliberately NOT generic over `Credentials` here, even though each
 * concrete fixture below is backed by a genuinely distinct `Credentials`
 * shape. Storing `Fixture<A>` and `Fixture<B>` in one array and iterating
 * both through a shared loop body hits the standard TS variance trap for
 * unioned method-bearing types (a `SessionProvider<A> | SessionProvider<B>`
 * value's methods type-check as if they required `A & B`, which is
 * unsatisfiable). The type-level claim that matters — that
 * `EmailPasswordSessionStub`/`OidcSessionStub` each satisfy `SessionProvider`
 * with a genuinely different, non-interchangeable `Credentials` — is already
 * proven precisely (not erased) in `auth.type-check.ts`. This file's job is
 * the runtime behavioral claim (authenticate/validate/rotate/invalidate
 * actually behave identically downstream of authenticate()), for which
 * `SessionProvider<any>` here loses nothing.
 */
interface Fixture {
  name: string;
  makeProvider(): SessionProvider<any>;
  /** Registers a user with the provider's own bookkeeping and returns
   *  credentials that will successfully authenticate as that user. */
  seedValidCredentials(provider: SessionProvider<any>, userId: string): any;
  /** Credentials guaranteed to fail authenticate() against a fresh provider
   *  with no matching user registered. */
  invalidCredentials(): any;
}

const emailPasswordFixture: Fixture = {
  name: "EmailPasswordSessionStub (the real, shipped shape)",
  makeProvider: () => new EmailPasswordSessionStub(),
  seedValidCredentials(provider, userId) {
    const stub = provider as EmailPasswordSessionStub;
    const email = `${userId}@example.test`;
    const password = "correct horse battery staple";
    stub.registerUser(userId, email, password);
    return { email, password };
  },
  invalidCredentials: () => ({
    email: "nobody@example.test",
    password: "wrong",
  }),
};

const oidcFixture: Fixture = {
  name: "OidcSessionStub (the OQ2 'an IdP as a second one' proof)",
  makeProvider: () => new OidcSessionStub(),
  seedValidCredentials(provider, userId) {
    const stub = provider as OidcSessionStub;
    return { authorizationCode: stub.issueAuthorizationCode(userId) };
  },
  invalidCredentials: () => ({ authorizationCode: "never-issued-code" }),
};

const fixtures = [emailPasswordFixture, oidcFixture] as const;

for (const fixture of fixtures) {
  describe(`C1.4 SessionProvider seam — ${fixture.name}`, () => {
    it("authenticate() with valid credentials mints a Session for the right user", async () => {
      const provider = fixture.makeProvider();
      const creds = fixture.seedValidCredentials(provider, "user-alice");
      const session: Session = await provider.authenticate(creds);
      expect(session.userId).toBe("user-alice");
      expect(session.sessionId).toEqual(expect.any(String));
      expect(session.expiresAt).toBeGreaterThan(session.createdAt);
    });

    it("authenticate() with invalid credentials rejects, never resolves with a Session", async () => {
      const provider = fixture.makeProvider();
      await expect(
        provider.authenticate(fixture.invalidCredentials()),
      ).rejects.toThrow();
    });

    it("validate() round-trips a freshly minted session", async () => {
      const provider = fixture.makeProvider();
      const creds = fixture.seedValidCredentials(provider, "user-bob");
      const session = await provider.authenticate(creds);
      const validated = await provider.validate(session.sessionId);
      expect(validated).toEqual(session);
    });

    it("validate() returns null (not a rejection) for an unknown sessionId — a normal empty result, not an error path", async () => {
      const provider = fixture.makeProvider();
      const result = await provider.validate("never-issued-session-id");
      expect(result).toBeNull();
    });

    it("rotate() issues a fresh sessionId for the same user and invalidates the old one", async () => {
      const provider = fixture.makeProvider();
      const creds = fixture.seedValidCredentials(provider, "user-carol");
      const original = await provider.authenticate(creds);

      const rotated = await provider.rotate(original.sessionId);
      expect(rotated.userId).toBe(original.userId);
      expect(rotated.sessionId).not.toBe(original.sessionId);

      // The old sessionId no longer resolves — rotation actually invalidates
      // it, this isn't just "issue a second valid session".
      const oldStillValid = await provider.validate(original.sessionId);
      expect(oldStillValid).toBeNull();

      const newValid = await provider.validate(rotated.sessionId);
      expect(newValid).toEqual(rotated);
    });

    it("rotate() rejects for a sessionId that does not resolve to a live session", async () => {
      const provider = fixture.makeProvider();
      await expect(provider.rotate("never-issued-session-id")).rejects.toThrow();
    });

    it("invalidate() is idempotent — invalidating twice, or invalidating an unknown id, is not an error (mirrors openapi.yaml logout: 'still 204')", async () => {
      const provider = fixture.makeProvider();
      const creds = fixture.seedValidCredentials(provider, "user-dave");
      const session = await provider.authenticate(creds);

      await expect(provider.invalidate(session.sessionId)).resolves.toBeUndefined();
      await expect(provider.invalidate(session.sessionId)).resolves.toBeUndefined();
      await expect(
        provider.invalidate("never-issued-session-id"),
      ).resolves.toBeUndefined();

      const afterInvalidate = await provider.validate(session.sessionId);
      expect(afterInvalidate).toBeNull();
    });
  });
}

describe("C1.4 SessionProvider seam — cross-implementation shape parity", () => {
  it("both implementations' Session objects share the exact same field set (proves 'no change outside the module' beyond just satisfying the interface)", async () => {
    const emailProvider = emailPasswordFixture.makeProvider();
    const emailCreds = emailPasswordFixture.seedValidCredentials(
      emailProvider,
      "user-erin",
    );
    const emailSession = await emailProvider.authenticate(emailCreds);

    const oidcProvider = oidcFixture.makeProvider();
    const oidcCreds = oidcFixture.seedValidCredentials(oidcProvider, "user-frank");
    const oidcSession = await oidcProvider.authenticate(oidcCreds);

    expect(Object.keys(emailSession).sort()).toEqual(
      Object.keys(oidcSession).sort(),
    );
  });
});
