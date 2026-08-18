import { DurableObject } from "cloudflare:workers";

// Placeholder only. T3.2 builds the real skeleton — storage layout,
// constructor rehydration, the C1.5 RPC surface, health triple (§13) — with
// its own tests-first red/green cycle (implementation-plan.md T3.2).
//
// Exists this early solely so T2.2's wrangler config can wire a real
// `durable_objects` binding + migration end-to-end (apps/api/wrangler.jsonc)
// instead of leaving that path untested. Deliberately empty: adding any real
// behaviour here would preempt T3.2's own tests-first obligation.
export class ClientSessionDO extends DurableObject {}
