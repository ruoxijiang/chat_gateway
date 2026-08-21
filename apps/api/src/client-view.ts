// T4.2's `Client` wire-shape builder (openapi.yaml's `Client` schema),
// shared by every handler that returns one (`listClients`, `createClient`,
// `getClient`). One function, not per-handler inlining, so "never returns
// credential material" (design-spec §12 / T4.2's own "Tests first" line) is
// true by construction in exactly one place: `credential_blob`/`key_id`
// never appear in this function's return type at all, let alone its body.
import type { components } from "@chat-gateway/contracts/openapi-types";
import type { ClientHealth } from "@chat-gateway/contracts/wire";
import type { ClientRow } from "@chat-gateway/core";

export type ClientWire = components["schemas"]["Client"];

/** `health` is `ClientHealth` (the DO's `getHealth()` RPC result) —
 * `capabilities` and `pairing_session_id` have no D1 column (both fields'
 * own doc comments in wire.ts/openapi.yaml) and MUST come from a live DO
 * read; every other field is the denormalised D1 row, per that RPC's own
 * doc comment ("`GET /v1/clients/{id}` can be served either from the
 * denormalised D1 columns… or from this RPC… with no field-level
 * translation" — this function is that translation). */
export function buildClientWire(row: ClientRow, health: ClientHealth): ClientWire {
  return {
    id: row.id,
    user_id: row.user_id,
    platform: row.platform as ClientWire["platform"],
    status: row.status,
    label: row.label,
    ilink_bot_id: row.ilink_bot_id,
    ilink_user_id: row.ilink_user_id,
    allow_from: JSON.parse(row.allow_from) as string[],
    last_successful_poll_at: row.last_successful_poll_at,
    consecutive_failures: row.consecutive_failures,
    last_error_code: row.last_error_code,
    health_updated_at: row.health_updated_at,
    poll_tier: health.pollTier,
    capabilities: health.capabilities,
    pairing_session_id: health.pairingSessionId,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
