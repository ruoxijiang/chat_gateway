// The "token-acquisition helper" implementation-plan.md's T8.1 entry names:
// "a test asserting the Phase 4 suite's only modification is the
// token-acquisition helper — enforced by a diff check scoped to that single
// fixture file." Every T4.2/T4.3 test acquires a credential through this one
// function — never by hand-constructing a `Bearer dev:...` string at the
// call site — so that when T8.1 replaces dev-auth.ts with real C1.4 token
// verification, this file (mint a real token instead) is the only test file
// T8.1's own diff check should need to touch.
import type { Scope } from "@chat-gateway/contracts/auth";
import type { DevAuthGrant } from "../../src/dev-auth.js";

/** `clientIds` defaults to empty — a caller must opt a client into the
 * grant explicitly (design-spec §7: no implicit "all my clients"), same as
 * a real grant never implicitly covers a client added after issuance. */
export function devAuthHeaders(userId: string, clientIds: readonly string[] = [], scopes?: readonly Scope[]): HeadersInit {
  const scopeSuffix = scopes === undefined ? "" : `|${scopes.join(",")}`;
  return { authorization: `Bearer dev:${userId}:${clientIds.join(",")}${scopeSuffix}` };
}

export type { DevAuthGrant };
