// Domain-logic public surface (design-spec.md §5, §6). Populated by later
// Phase 2/3 tasks (T2.5 redaction, T2.6 crypto, T3.2 ClientSessionDO, ...).
//
// Deliberately does not re-export ./crypto/decrypt — see that module's
// header. This matters beyond style: test/architecture-rules.mjs's
// no-api-decrypt-path rule only inspects *direct* import edges (dependency-
// cruiser's default "dependency" rule type, not a transitive-reachability
// one), so it would NOT catch apps/api importing decrypt.ts transitively
// through this barrel if ClientSessionDO's real T3.2 body re-exported it
// here. It only stays a real guardrail as long as this file never does that
// — ClientSessionDO importing decrypt.ts internally (same package) is fine;
// this file re-exporting it is not (flagged in T2.2 review round 2).
export const CORE_PACKAGE_NAME = "@chat-gateway/core";

export { ClientSessionDO } from "./do/client-session-do.js";
export { ACTIVE_INTERACTION_TTL_MS } from "./do/poll-scheduler.js";

export * from "./db/schema-types.js";
export * from "./db/repository.js";

export * from "./redact/index.js";
export * from "./observability/alert-policy.js";
export * from "./media/r2-stream.js";

// crypto: encrypt.ts and key-ring.ts, never decrypt.ts — see this file's
// header and decrypt.ts's own header (T2.6, CLAUDE.md §6).
export * from "./crypto/encrypt.js";
export * from "./crypto/key-ring.js";
export type { EnvelopeBlob } from "./crypto/envelope-format.js";

export * from "./errors/taxonomy.js";

export * from "./adapter/capability-gate.js";
