// VIOLATION: production code (apps/*, packages/*) must never import a
// contract-local test fixture like session-provider-stub.ts.
import { OidcSessionStub } from "../../contracts/session-provider-stub";

export function useStub(): OidcSessionStub {
  return new OidcSessionStub();
}
