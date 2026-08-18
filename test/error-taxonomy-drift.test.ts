// The dedicated "./errors" subpath, not the full package barrel: the main
// barrel eagerly re-exports ClientSessionDO, which imports "cloudflare:workers"
// — a virtual module that doesn't exist in this L0 (plain Node) test.
import { STATUS_BY_CODE } from "@chat-gateway/core/errors";
import { ERROR_CODE_OWNERSHIP, type ApiErrorCode } from "@chat-gateway/contracts/auth";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// T2.7: "every taxonomy entry maps to its documented status and machine
// code." "Documented" means contracts/openapi.yaml (C1.2) — re-parsed
// directly from source text below, the same technique
// auth.route-table.test.ts / mcp-tools.test.ts already use, not trusted from
// packages/core/src/errors/taxonomy.ts's own claims about itself. Lives here
// (repo root), not in packages/core, because this package's tsconfig scopes
// `types` to @cloudflare/workers-types only, whose ambient `URL` conflicts
// with node:fs's when both are in scope — same cross-package-drift-check
// placement as test/schema-migration.test.ts.

const ALL_CODES = Object.keys(ERROR_CODE_OWNERSHIP) as ApiErrorCode[];

const openapiText = readFileSync("contracts/openapi.yaml", "utf8");

function statusesFor(responseName: string): Set<string> {
  const statuses = new Set<string>();
  let pendingStatus: string | null = null;
  for (const line of openapiText.split("\n")) {
    const statusMatch = /^\s+'(\d{3})':\s*$/.exec(line);
    if (statusMatch) {
      pendingStatus = statusMatch[1] ?? null;
      continue;
    }
    const refMatch = /^\s+\$ref:\s*'#\/components\/responses\/(\w+)'\s*$/.exec(line);
    if (refMatch && pendingStatus) {
      if (refMatch[1] === responseName) statuses.add(pendingStatus);
      pendingStatus = null;
    }
  }
  return statuses;
}

// code -> the openapi.yaml components.responses name it maps to. This
// association is human-verified (each response's own `description` prose —
// e.g. Forbidden's says "Insufficient scope and out-of-grant client both
// land here, distinguished by code"), not machine-derivable from the YAML's
// data model. What IS mechanically verified below is that the status number
// each line claims actually matches what openapi.yaml uses for that
// response, everywhere it's referenced.
const RESPONSE_NAME_BY_CODE: Readonly<Record<ApiErrorCode, string>> = {
  invalid_request: "BadRequest",
  invalid_cursor: "BadRequest",
  unauthenticated: "Unauthenticated",
  insufficient_scope: "Forbidden",
  client_not_in_grant: "Forbidden",
  not_found: "NotFound",
  no_pairing_in_progress: "NoPairingInProgress",
  idempotency_key_required: "IdempotencyKeyRequired",
  idempotency_key_conflict: "IdempotencyConflict",
  conversation_origination_unsupported: "CannotOriginate",
  client_needs_reauth: "ClientNeedsReauth",
  payload_too_large: "PayloadTooLarge",
  unsupported_media_type: "UnsupportedMediaType",
  rate_limited: "RateLimited",
  capability_unsupported: "CapabilityUnsupported",
  internal_error: "InternalError",
};

describe("packages/core's error taxonomy matches contracts/openapi.yaml's real status usage", () => {
  it("every code maps to a named response actually declared in openapi.yaml", () => {
    for (const code of ALL_CODES) {
      expect(RESPONSE_NAME_BY_CODE[code], `no response mapping for ${code}`).toBeDefined();
      expect(
        openapiText.includes(`    ${RESPONSE_NAME_BY_CODE[code]}:\n`),
        `openapi.yaml declares no components.responses.${RESPONSE_NAME_BY_CODE[code]}`,
      ).toBe(true);
    }
  });

  it("every named response component is used under exactly one status across all operations", () => {
    for (const responseName of new Set(Object.values(RESPONSE_NAME_BY_CODE))) {
      const statuses = statusesFor(responseName);
      expect(statuses.size, `${responseName} used under: ${[...statuses].join(", ")}`).toBe(1);
    }
  });

  it.each(ALL_CODES)("%s: STATUS_BY_CODE matches openapi.yaml's real status for its response", (code) => {
    const [actualStatus] = statusesFor(RESPONSE_NAME_BY_CODE[code]);
    expect(STATUS_BY_CODE[code]).toBe(Number(actualStatus));
  });
});
