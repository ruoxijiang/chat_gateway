// Domain-logic public surface (design-spec.md §5, §6). Populated by later
// Phase 2/3 tasks (T2.5 redaction, T2.6 crypto, T3.2 ClientSessionDO, ...).
// Deliberately does not re-export ./crypto/decrypt — see that module's header.
export const CORE_PACKAGE_NAME = "@chat-gateway/core";

export { ClientSessionDO } from "./do/client-session-do.js";
