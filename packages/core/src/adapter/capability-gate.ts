// Capability gating (T3.1). Pure L0 decision logic — plan §3.2 names
// "capability gating and the 501 path (T3.1/T5.7)" as one of the things
// that must be TDD'd as plain injected-nothing logic, not wired into any
// route yet (that's Phase 4/8's job: "the REST/MCP layer turns an
// unsupported capability into a clean 501," design-spec §6).
//
// This is the one shared place that maps a PlatformAdapter's boolean
// capabilities.<flag> to C1.4's capability_unsupported error, so every
// future call site (REST routes, MCP tools) produces the exact same 501
// body for the exact same reason, instead of each hand-rolling the check.
import { buildCapabilityUnsupportedError, type BuiltApiError } from "../errors/taxonomy.js";

/** Keys of PlatformAdapter["capabilities"] (design-spec §6) — duplicated
 * here rather than imported from contracts/adapter.ts's PlatformAdapter
 * type, since that interface itself has no exported "capabilities" alias
 * to key off; this is the same technique auth.ts's own Scope alias uses
 * (name the shape once, keep every consumer pointed at the same name). */
export type AdapterCapability = "roster" | "history" | "typing";

export interface AdapterCapabilities {
  roster: boolean;
  history: boolean;
  typing: boolean;
}

/** Returns the C1.4 501 error if `capability` is false on `capabilities`,
 * or null if the call is allowed to proceed. Never throws — callers decide
 * whether "not allowed" means throw, return a Response, or something else. */
export function checkCapability(
  capabilities: AdapterCapabilities,
  capability: AdapterCapability,
): BuiltApiError | null {
  if (capabilities[capability]) {
    return null;
  }
  return buildCapabilityUnsupportedError(capability);
}

/** Thrown by assertCapability. Carries the already-built C1.4 error body so
 * a route handler can catch this and respond with `.apiError` directly,
 * rather than re-deriving the 501 from the capability name a second time. */
export class CapabilityUnsupportedError extends Error {
  readonly apiError: BuiltApiError;

  constructor(capability: AdapterCapability, apiError: BuiltApiError) {
    super(`capability "${capability}" is not supported by this adapter`);
    this.name = "CapabilityUnsupportedError";
    this.apiError = apiError;
  }
}

/** Throws CapabilityUnsupportedError if `capability` is false on
 * `capabilities`. The "never an empty success" guard: a call site that
 * calls this before invoking a capability-gated adapter method cannot fall
 * through to a silent empty result the way a bare `if (!flag) return []`
 * could. */
export function assertCapability(
  capabilities: AdapterCapabilities,
  capability: AdapterCapability,
): void {
  const error = checkCapability(capabilities, capability);
  if (error) {
    throw new CapabilityUnsupportedError(capability, error);
  }
}
