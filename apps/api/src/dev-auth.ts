// Phase 4's "dev auth" shim (implementation-plan.md's Phase 4 header: "API
// Worker vertical slice (dev auth)"). Stands in for the real OAuth 2.1
// bearer-token verification T7.3/T8.1 build — T8.1's own "Tests first" line
// ("a grep test that the dev shim no longer exists anywhere in the tree")
// is why this lives in its own greppable file/name rather than being folded
// into router.ts or a handler.
//
// Scope, deliberately narrow — two things, not the whole of C1.4:
//   1. WHO is calling (`userId`) — every T4.2/T4.3 handler needs this to
//      scope "the caller's" resources (§8).
//   2. WHICH clients the caller's token covers (`clientIds`) — design-spec
//      §7's grant enumeration, load-bearing for `listClients`'s own
//      documented behavior (openapi.yaml: "never returns a client the
//      grant does not name — not even one the same user owns").
//
// Deliberately NOT modelled: per-token `Scope`s. Every dev grant implicitly
// has every scope — `insufficient_scope` enforcement requires a real token
// with a real scope list, which does not exist until T7.3, and is T7.4's
// named deliverable ("Scope + enumerated-grant enforcement", depends on
// T7.3) to build uniformly across all 23 routes. Building a fake scope
// model here would not exercise anything T7.4 actually needs proven, and
// risks being mistaken for that task's real work.
//
// Token shape: `Authorization: Bearer dev:<userId>:<clientId1>,<clientId2>,...`
// (clientIds may be empty). Never construct one by hand outside a test —
// `apps/api/test/helpers/dev-auth.ts`'s `devAuthHeaders()` is the fixture
// T8.1's diff-check will scope its allowed modification to, so every T4.2/
// T4.3 test acquires a token through that one function, not this format
// directly.

import { ALL_SCOPES, type Scope } from "@chat-gateway/contracts/auth";
import type { AuthorizationGrant } from "@chat-gateway/core/auth";

export interface DevAuthGrant extends AuthorizationGrant {}

const DEV_TOKEN_PREFIX = "dev:";

/** Returns `null` for any missing/malformed credential — callers translate
 * that uniformly to `401 unauthenticated` (T4.1's `ERROR_CODE_OWNERSHIP`:
 * "No/invalid bearer token on an oauth2 route"). */
export function resolveDevAuth(request: Request): DevAuthGrant | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match) return null;
  const token = match[1]!;
  if (!token.startsWith(DEV_TOKEN_PREFIX)) return null;
  const rest = token.slice(DEV_TOKEN_PREFIX.length);
  const separatorIndex = rest.indexOf(":");
  const userId = separatorIndex === -1 ? rest : rest.slice(0, separatorIndex);
  if (!userId) return null;
  const clientIdsCsv = separatorIndex === -1 ? "" : rest.slice(separatorIndex + 1);
  const clientIds = clientIdsCsv.length > 0 ? clientIdsCsv.split(",").filter((s) => s.length > 0) : [];
  // The Phase-4 shim deliberately has every scope; T7.4's policy consumes
  // real scope arrays independently of this temporary identity seam, and
  // T8.1 replaces this fabricated grant with a provider-unwrapped one.
  return { userId, clientIds, scopes: ALL_SCOPES as readonly Scope[] };
}
