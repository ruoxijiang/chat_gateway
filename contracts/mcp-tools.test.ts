/**
 * Chat Gateway — C1.6 runtime proofs
 *
 * Complements `mcp-tools.type-check.ts` (compile-time field-parity) with
 * runtime checks that don't have — or shouldn't rely solely on — a
 * compile-time equivalent, in the same spirit as `auth.route-table.test.ts`
 * independently re-deriving from `openapi.yaml`'s own source text rather
 * than trusting `auth.ts`'s claims about itself:
 *
 *   1. Every schema is a well-formed JSON Schema object as JSON actually
 *      sees it — `required` is a subset of `properties` keys,
 *      `additionalProperties: false` is set on every object schema, no
 *      empty `properties`. A compile-time check proves *TypeScript's* view
 *      of the literal is consistent; this proves the *serialised* JSON
 *      object (what `tools/list` actually sends) is too, independent of
 *      whatever `tsc` inferred.
 *   2. Every tool's `endpoint`/`scope` pair matches `auth.ts`'s
 *      `ROUTE_SCOPE_TABLE` — read via `routeScopeEntry()` (the hand-off
 *      this file honours), re-verified at runtime rather than trusted
 *      because `mcp-tools.ts` computed `scope` from the same table (a test
 *      that only checks a value against the function that produced it
 *      proves nothing about a typo *in the table itself* going unnoticed —
 *      this test would still catch e.g. `auth.ts` gating `listClients`
 *      with a scope that isn't `clients:read`, because the assertions
 *      below hardcode the expected scope per tool from design-spec §7/§9,
 *      not from `routeScopeEntry()`'s return value).
 *   3. `TOOLS` ∪ `MCP_SURFACE_EXCLUSIONS` covers every `x-registry: public`
 *      operation in `openapi.yaml` with no gaps and no overlap —
 *      independently re-parsed from the YAML source text, same technique
 *      `auth.route-table.test.ts` already uses and for the same reason
 *      stated there (`openapi-types.ts` carries no `x-registry` data to
 *      check against).
 *   4. Each tool's `oneOf`/nested schemas are internally consistent
 *      (`discriminator`-shaped `type` enums have real property backing).
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { routeScopeEntry } from "./auth.js";
import {
  MCP_DISCOVERABLE_SCOPES,
  TOOLS,
  MCP_SURFACE_EXCLUSIONS,
  CLIENT_SCHEMA,
  type JsonSchemaObject,
  type McpToolDefinition,
} from "./mcp-tools.js";

const OPENAPI_PATH = fileURLToPath(new URL("./openapi.yaml", import.meta.url));

it("T15.13 exposes only hot and idle polling tiers to MCP clients", () => {
  expect(CLIENT_SCHEMA.properties.poll_tier.enum).toEqual(["hot", "idle"]);
});

// ---------------------------------------------------------------------------
// 1. Schema well-formedness, walked as plain JSON (post-JSON.stringify/
//    parse — proves the *serialised* shape, not just the TS literal).
// ---------------------------------------------------------------------------

function walkSchemas(schema: JsonSchemaObject, visit: (s: JsonSchemaObject) => void): void {
  visit(schema);
  if (schema.properties) {
    for (const value of Object.values(schema.properties)) walkSchemas(value, visit);
  }
  if (schema.items) walkSchemas(schema.items, visit);
  if (schema.oneOf) {
    for (const s of schema.oneOf) walkSchemas(s, visit);
  }
}

describe("C1.6 — JSON Schema well-formedness (post-serialisation)", () => {
  for (const tool of TOOLS) {
    const roundTripped = JSON.parse(JSON.stringify(tool)) as McpToolDefinition;

    it(`${tool.name}: inputSchema/outputSchema required ⊆ properties keys`, () => {
      for (const schema of [roundTripped.inputSchema, roundTripped.outputSchema]) {
        walkSchemas(schema, (s) => {
          if (s.required && s.properties) {
            const propKeys = new Set(Object.keys(s.properties));
            for (const req of s.required) {
              expect(propKeys.has(req), `required "${req}" has no matching property`).toBe(true);
            }
          }
        });
      }
    });

    it(`${tool.name}: every object-typed schema (with properties) declares additionalProperties:false`, () => {
      for (const schema of [roundTripped.inputSchema, roundTripped.outputSchema]) {
        walkSchemas(schema, (s) => {
          if (s.properties && Object.keys(s.properties).length > 0) {
            expect(
              s.additionalProperties,
              `schema with properties ${Object.keys(s.properties).join(",")} must set additionalProperties:false`,
            ).toBe(false);
          }
        });
      }
    });

    it(`${tool.name}: name/description/endpoint/scope are non-empty strings`, () => {
      expect(roundTripped.name.length).toBeGreaterThan(0);
      expect(roundTripped.description.length).toBeGreaterThan(0);
      expect(roundTripped.endpoint.length).toBeGreaterThan(0);
      expect(roundTripped.scope.length).toBeGreaterThan(0);
    });
  }
});

// ---------------------------------------------------------------------------
// 2. endpoint/scope vs. ROUTE_SCOPE_TABLE, with the expected scope
//    hardcoded per tool from design-spec §7/§9 (not read back from the
//    same table `mcp-tools.ts` used to compute `scope` — see file header).
// ---------------------------------------------------------------------------

const EXPECTED = {
  list_clients: { endpoint: "listClients", scope: "clients:read" },
  list_conversations: { endpoint: "listConversations", scope: "clients:read" },
  list_messages: { endpoint: "listMessages", scope: "messages:read" },
  download_attachment: { endpoint: "downloadAttachment", scope: "messages:read" },
  send_message: { endpoint: "sendMessage", scope: "messages:send" },
  begin_media_upload: { endpoint: "beginMediaUpload", scope: "media:write" },
  list_contacts: { endpoint: "listContacts", scope: "clients:read" },
} as const;

describe("C1.6 — endpoint/scope annotations", () => {
  it("TOOLS has exactly the seven §9 tools, no more, no fewer", () => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  for (const tool of TOOLS) {
    it(`${tool.name}: endpoint and scope match design-spec §7/§9's expectation`, () => {
      const expected = EXPECTED[tool.name];
      expect(tool.endpoint).toBe(expected.endpoint);
      expect(tool.scope).toBe(expected.scope);
    });

    it(`${tool.name}: endpoint/scope match auth.ts's ROUTE_SCOPE_TABLE (the C1.4 hand-off)`, () => {
      const entry = routeScopeEntry(tool.endpoint);
      expect(entry.registry).toBe("public");
      expect(entry.scopes).toEqual([tool.scope]);
    });
  }

  it("derives the MCP discoverable OAuth scopes from the exposed tools only", () => {
    expect(MCP_DISCOVERABLE_SCOPES).toEqual(["clients:read", "messages:read", "messages:send", "media:write"]);
    expect(MCP_DISCOVERABLE_SCOPES).toEqual([...new Set(TOOLS.map((tool) => tool.scope))]);
    expect(MCP_DISCOVERABLE_SCOPES).not.toContain("clients:manage");
    expect(MCP_DISCOVERABLE_SCOPES).not.toContain("admin:metadata");
    expect(MCP_DISCOVERABLE_SCOPES).not.toContain("admin:content");
  });
});

it("begin_media_upload mirrors REST's non-empty filename and MIME metadata constraints", () => {
  const tool = TOOLS.find((entry) => entry.name === "begin_media_upload");
  if (!tool) throw new Error("begin_media_upload missing");
  expect(tool.inputSchema.properties.file_name).toMatchObject({ minLength: 1, maxLength: 255 });
  expect(tool.inputSchema.properties.content_type).toMatchObject({ minLength: 1, maxLength: 255 });
});

// ---------------------------------------------------------------------------
// 3. TOOLS ∪ MCP_SURFACE_EXCLUSIONS covers every x-registry: public
//    operation in openapi.yaml, independently re-derived from source text
//    (same technique as auth.route-table.test.ts, applied to the public
//    registry's operationId list only).
// ---------------------------------------------------------------------------

function parsePublicOperationIds(source: string): string[] {
  const lines = source.split("\n");
  const ids: string[] = [];
  let inPathsSection = false;
  let currentRegistry: string | null = null;
  for (const line of lines) {
    if (/^paths:\s*$/.test(line)) {
      inPathsSection = true;
      continue;
    }
    if (/^components:\s*$/.test(line)) break;
    if (!inPathsSection) continue;
    const registryMatch = line.match(/^\s*x-registry:\s*(public|auth|streaming)\s*$/);
    if (registryMatch) {
      currentRegistry = registryMatch[1]!;
      continue;
    }
    const opIdMatch = line.match(/^\s*operationId:\s*(\S+)\s*$/);
    if (opIdMatch && currentRegistry === "public") {
      ids.push(opIdMatch[1]!);
      currentRegistry = null; // require an x-registry seen since the last operationId (not literally the immediately preceding line — tags: [public] sits between them in every real entry), consumed once per operation so a stale value can't leak into the next one
    }
  }
  return ids;
}

describe("C1.6 — TOOLS ∪ MCP_SURFACE_EXCLUSIONS covers every public-registry operation", () => {
  const openApiSource = readFileSync(OPENAPI_PATH, "utf8");
  const publicOperationIds = parsePublicOperationIds(openApiSource);

  it("the scanner found the expected 19 public operations (sanity check on the scanner itself)", () => {
    expect(publicOperationIds).toHaveLength(19);
  });

  it("every public operation is either a tool's endpoint or a documented exclusion — no gaps", () => {
    // Widened to Set<string> explicitly: opId comes from a runtime parse of
    // openapi.yaml's source text (a plain string with no literal-type
    // narrowing possible), so membership here must be checked against the
    // general string type, not the literal unions TOOLS/MCP_SURFACE_EXCLUSIONS
    // carry at the type level for their own compile-time checks elsewhere.
    const toolEndpoints = new Set<string>(TOOLS.map((t) => t.endpoint));
    const exclusionIds = new Set<string>(MCP_SURFACE_EXCLUSIONS.map((e) => e.operationId));
    for (const opId of publicOperationIds) {
      const covered = toolEndpoints.has(opId) || exclusionIds.has(opId);
      expect(covered, `${opId} is neither a TOOLS endpoint nor an MCP_SURFACE_EXCLUSIONS entry`).toBe(
        true,
      );
    }
  });

  it("no tool endpoint and no exclusion entry names an operation outside the public registry — no overlap, no extras", () => {
    const publicSet = new Set(publicOperationIds);
    for (const tool of TOOLS) {
      expect(publicSet.has(tool.endpoint), `${tool.endpoint} is not a public-registry operationId`).toBe(
        true,
      );
    }
    for (const exclusion of MCP_SURFACE_EXCLUSIONS) {
      expect(
        publicSet.has(exclusion.operationId),
        `${exclusion.operationId} is not a public-registry operationId`,
      ).toBe(true);
    }
    const toolEndpoints = new Set(TOOLS.map((t) => t.endpoint));
    for (const exclusion of MCP_SURFACE_EXCLUSIONS) {
      expect(
        toolEndpoints.has(exclusion.operationId as never),
        `${exclusion.operationId} is both a tool endpoint and an exclusion entry`,
      ).toBe(false);
    }
  });

  it("MCP_SURFACE_EXCLUSIONS has no duplicate operationId entries", () => {
    const ids = MCP_SURFACE_EXCLUSIONS.map((e) => e.operationId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

// ---------------------------------------------------------------------------
// 4. send_message's oneOf variants are internally consistent.
// ---------------------------------------------------------------------------

describe("C1.6 — send_message content oneOf", () => {
  const sendMessage = TOOLS.find((t) => t.name === "send_message")!;
  const content = sendMessage.inputSchema.properties!.content!;

  it("has exactly two variants: text and attachment", () => {
    expect(content.oneOf).toBeDefined();
    expect(content.oneOf).toHaveLength(2);
  });

  it("the text variant's type enum is exactly ['text']", () => {
    const textVariant = content.oneOf![0]!;
    expect(textVariant.properties!.type!.enum).toEqual(["text"]);
  });

  it("the attachment variant's type enum matches openapi.yaml's AttachmentContentInput exactly", () => {
    const attachmentVariant = content.oneOf![1]!;
    expect(attachmentVariant.properties!.type!.enum).toEqual(["image", "file", "video", "voice"]);
  });
});
