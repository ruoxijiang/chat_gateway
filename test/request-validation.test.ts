import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { REQUEST_SCHEMAS, validateRequestBody, type ObjectSchema } from "../apps/api/src/request-validation.js";

// request-validation.ts's own header: "kept honest against drift by this
// file's cross-check... the same 'don't trust this file's own claims about
// itself' technique contracts/auth.route-table.test.ts already uses for
// ROUTE_SCOPE_TABLE." Same constraint that test documents: no `yaml` package
// in this workspace (CLAUDE.md §7 — adding one is a reviewed install, out of
// proportion for five request bodies), so this is a minimal, purpose-built
// line-scan over openapi.yaml's raw text, not a general YAML parser.
//
// Lives at the repo root (L0, plain Node — root/vitest.config.ts), not
// apps/api/test: apps/api's test pool runs inside workerd
// (@cloudflare/vitest-pool-workers), which does not expose the host
// filesystem the way plain `node:fs.readFileSync` needs — confirmed
// empirically (moved here after `readFileSync` threw ENOENT under that
// pool). Every other openapi.yaml-reparsing test in this repo
// (contracts/auth.route-table.test.ts) also runs under plain Node for the
// same underlying reason.

const OPENAPI_PATH = resolve(import.meta.dirname, "../contracts/openapi.yaml");
const SOURCE = readFileSync(OPENAPI_PATH, "utf8").split("\n");

/** Extracts a `components.schemas.<name>` block's raw lines (4-space-indented
 * key, contents more indented than that), up to the next sibling schema or a
 * dedent out of `schemas:` entirely. */
function extractComponent(name: string): string[] {
  const startIdx = SOURCE.findIndex((l) => new RegExp(`^    ${name}:\\s*$`).test(l));
  if (startIdx === -1) throw new Error(`components.schemas.${name} not found in openapi.yaml`);
  const block: string[] = [];
  for (let i = startIdx + 1; i < SOURCE.length; i++) {
    const line = SOURCE[i]!;
    if (/^\s*$/.test(line)) {
      block.push(line);
      continue;
    }
    if (!/^\s{6,}/.test(line)) break; // dedented to sibling-key level or above
    block.push(line);
  }
  return block;
}

/** Within a component's block, extracts one `properties.<field>` sub-block
 * (8-space-indented key under `properties:`, contents at 10+). */
function extractField(block: string[], fieldName: string): string[] {
  const startIdx = block.findIndex((l) => new RegExp(`^        ${fieldName}:\\s*$`).test(l));
  if (startIdx === -1) throw new Error(`field ${fieldName} not found in block`);
  const field: string[] = [];
  for (let i = startIdx + 1; i < block.length; i++) {
    const line = block[i]!;
    if (/^\s*$/.test(line)) continue;
    if (!/^\s{10,}/.test(line)) break;
    field.push(line);
  }
  return field;
}

// Anchored to exactly 6-space indent — the component's own top-level
// property depth (`      type: object`) — so a future schema with a nested
// inline object (its own `required:`/`additionalProperties:` one level
// deeper) can't be matched by accident.
function extractRequired(block: string[]): string[] {
  const line = block.find((l) => /^ {6}required:\s*\[/.test(l));
  if (!line) throw new Error("no top-level `required: [...]` line found");
  const match = /\[([^\]]*)\]/.exec(line);
  return (match?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function extractAdditionalProperties(block: string[]): boolean {
  const line = block.find((l) => /^ {6}additionalProperties:\s*(true|false)\s*$/.test(l));
  if (!line) throw new Error("no top-level `additionalProperties:` line found");
  return /true/.test(line);
}

function extractEnum(field: string[]): string[] | undefined {
  const line = field.find((l) => /^\s*enum:\s*\[/.test(l));
  if (!line) return undefined;
  const match = /\[([^\]]*)\]/.exec(line);
  return (match?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function extractNumber(field: string[], key: "minLength" | "maxLength"): number | undefined {
  const line = field.find((l) => new RegExp(`^\\s*${key}:\\s*(\\d+)`).test(l));
  if (!line) return undefined;
  return Number(/(\d+)/.exec(line)![1]);
}

function extractFormat(field: string[]): string | undefined {
  const line = field.find((l) => /^\s*format:\s*(\S+)/.test(l));
  if (!line) return undefined;
  return /format:\s*(\S+)/.exec(line)![1];
}

describe("REQUEST_SCHEMAS cross-checked against openapi.yaml's own text (not against request-validation.ts's own claims about itself)", () => {
  it("CreateClientRequest", () => {
    const block = extractComponent("CreateClientRequest");
    expect(extractRequired(block)).toEqual(["platform"]);
    expect(extractAdditionalProperties(block)).toBe(false);
    const label = extractField(block, "label");
    expect(extractNumber(label, "maxLength")).toBeUndefined();
  });

  it("VerifyCodeRequest", () => {
    const block = extractComponent("VerifyCodeRequest");
    expect(extractRequired(block)).toEqual(["code", "pairing_session_id"]);
    expect(extractAdditionalProperties(block)).toBe(false);
    const code = extractField(block, "code");
    expect(extractNumber(code, "minLength")).toBe(1);
    expect(extractNumber(code, "maxLength")).toBe(32);
    expect(extractFormat(extractField(block, "pairing_session_id"))).toBe("uuid");
  });

  it("TextContentInput (SendMessageRequest's text branch)", () => {
    const block = extractComponent("TextContentInput");
    expect(extractRequired(block)).toEqual(["type", "text"]);
    expect(extractAdditionalProperties(block)).toBe(false);
    expect(extractEnum(extractField(block, "type"))).toEqual(["text"]);
    expect(extractNumber(extractField(block, "text"), "minLength")).toBe(1);
  });

  it("AttachmentContentInput (SendMessageRequest's attachment branch)", () => {
    const block = extractComponent("AttachmentContentInput");
    expect(extractRequired(block)).toEqual(["type", "attachment_id"]);
    expect(extractAdditionalProperties(block)).toBe(false);
    expect(extractEnum(extractField(block, "type"))).toEqual(["image", "file", "video", "voice"]);
    expect(extractFormat(extractField(block, "attachment_id"))).toBe("uuid");
  });

  it("SendMessageRequest", () => {
    const block = extractComponent("SendMessageRequest");
    expect(extractRequired(block)).toEqual(["content"]);
    expect(extractAdditionalProperties(block)).toBe(false);
  });

  it("TypingRequest", () => {
    const block = extractComponent("TypingRequest");
    expect(extractRequired(block)).toEqual(["on"]);
    expect(extractAdditionalProperties(block)).toBe(false);
  });

  it("Platform enum (CreateClientRequest.platform's $ref target)", () => {
    const block = extractComponent("Platform");
    const enumLine = block.find((l) => /^\s*enum:\s*\[/.test(l))!;
    const values = /\[([^\]]*)\]/.exec(enumLine)![1]!.split(",").map((s) => s.trim());
    expect(values).toEqual(["wechat", "whatsapp", "telegram"]);
  });
});

describe("validateRequestBody — behavioural coverage beyond router.test.ts's HTTP-level cases", () => {
  const createClient = REQUEST_SCHEMAS.createClient!;

  it("accepts the minimal valid body", () => {
    expect(validateRequestBody(createClient, { platform: "wechat" })).toEqual([]);
  });

  it("rejects a non-object body", () => {
    expect(validateRequestBody(createClient, "not an object")).toEqual(["body must be an object"]);
    expect(validateRequestBody(createClient, null)).toEqual(["body must be an object"]);
    expect(validateRequestBody(createClient, ["wechat"])).toEqual(["body must be an object"]);
  });

  it("reports every violation, not just the first", () => {
    const errors = validateRequestBody(createClient, { extra: 1 });
    expect(errors).toContain("body.platform is required");
    expect(errors).toContain("body.extra is not a recognized property");
    expect(errors).toHaveLength(2);
  });

  it("a schema without an explicit ObjectSchema type annotation still round-trips (type-level sanity)", () => {
    const schema: ObjectSchema = createClient;
    expect(validateRequestBody(schema, { platform: "telegram" })).toEqual([]);
  });
});
