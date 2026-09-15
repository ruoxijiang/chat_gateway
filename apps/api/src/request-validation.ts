// T4.1 — request body validation, hand-mirrored from contracts/openapi.yaml's
// (C1.2) request-body schemas rather than machine-generated: openapi-typescript
// (already used for openapi-types.ts) only emits compile-time TS types, not a
// runtime validator, and adding a generic JSON-Schema-runtime library (ajv or
// similar) is a new third-party dependency subject to CLAUDE.md §7's
// install-review process — out of proportion for the five request bodies
// Phase 4 needs validated so far. This is a small, purpose-built subset
// (object/string/boolean, required, additionalProperties:false, minLength/
// maxLength/enum/format:uuid, and the one oneOf+discriminator shape
// SendMessageRequest needs), not a general OpenAPI/JSON-Schema interpreter.
//
// Kept honest against drift by request-validation.test.ts's own cross-check:
// each schema below is asserted, field-by-field, against openapi.yaml's raw
// text for the same component — the same "don't trust this file's own claims
// about itself" technique contracts/auth.route-table.test.ts already uses for
// ROUTE_SCOPE_TABLE.
//
// Scope boundary (ERROR_CODE_OWNERSHIP, contracts/auth.ts): "invalid_request…
// Request body/query fails schema validation before any handler runs" is the
// **router** layer's job — this file is that layer. Anything the taxonomy
// assigns to "route-handler" (idempotency-key presence, cursor decoding,
// capability gating, content-type/size checks on the multipart uploadMedia
// body) is deliberately NOT validated here; those land with the tasks that
// implement each route (T4.2/T4.3/T4.4/T8.4). The auth-registry JSON bodies
// (token/register/login/consent) are Phase 7's (T7.x) to add — no schema
// entry below yet, so those operations currently pass through unvalidated at
// this layer, same as every other not-yet-implemented operation.
import type { OperationId } from "@chat-gateway/contracts/auth";

interface StringField {
  type: "string";
  minLength?: number;
  maxLength?: number;
  enum?: readonly string[];
  format?: "uuid";
}

interface BooleanField {
  type: "boolean";
}

interface NumberField {
  type: "integer";
  minimum?: number;
  maximum?: number;
}

interface NullableStringField {
  type: readonly ["string", "null"];
  minLength?: number;
  maxLength?: number;
}

export interface ObjectSchema {
  type: "object";
  required: readonly string[];
  properties: Readonly<Record<string, FieldSchema>>;
}

interface DiscriminatedUnionField {
  oneOf: readonly ObjectSchema[];
  discriminatorProperty: string;
}

type FieldSchema = StringField | BooleanField | NumberField | NullableStringField | ObjectSchema | DiscriminatedUnionField;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateField(schema: FieldSchema, value: unknown, path: string): string[] {
  if ("oneOf" in schema) return validateDiscriminatedUnion(schema, value, path);
  if (schema.type === "object") return validateObject(schema, value, path);

  if (schema.type === "string") {
    if (typeof value !== "string") return [`${path} must be a string`];
    const errors: string[] = [];
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path} must be at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path} must be at most ${schema.maxLength} characters`);
    }
    if (schema.enum !== undefined && !schema.enum.includes(value)) {
      errors.push(`${path} must be one of: ${schema.enum.join(", ")}`);
    }
    if (schema.format === "uuid" && !UUID_RE.test(value)) {
      errors.push(`${path} must be a UUID`);
    }
    return errors;
  }

  if (schema.type === "integer") {
    if (!Number.isSafeInteger(value)) return [`${path} must be an integer`];
    const integer = value as number;
    if (schema.minimum !== undefined && integer < schema.minimum) return [`${path} must be at least ${schema.minimum}`];
    if (schema.maximum !== undefined && integer > schema.maximum) return [`${path} must be at most ${schema.maximum}`];
    return [];
  }

  if (Array.isArray(schema.type)) {
    if (value === null) return [];
    if (typeof value !== "string") return [`${path} must be a string or null`];
    const nullable = schema as NullableStringField;
    if (nullable.minLength !== undefined && value.length < nullable.minLength) return [`${path} must be at least ${nullable.minLength} characters`];
    if (nullable.maxLength !== undefined && value.length > nullable.maxLength) return [`${path} must be at most ${nullable.maxLength} characters`];
    return [];
  }

  // schema.type === "boolean"
  if (typeof value !== "boolean") return [`${path} must be a boolean`];
  return [];
}

function validateDiscriminatedUnion(schema: DiscriminatedUnionField, value: unknown, path: string): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [`${path} must be an object`];
  }
  const discriminatorValue = (value as Record<string, unknown>)[schema.discriminatorProperty];
  const branch = schema.oneOf.find((candidate) => {
    const field = candidate.properties[schema.discriminatorProperty];
    return field !== undefined && "enum" in field && field.enum?.includes(discriminatorValue as string);
  });
  if (!branch) {
    return [`${path}.${schema.discriminatorProperty} does not match any known variant`];
  }
  return validateObject(branch, value, path);
}

function validateObject(schema: ObjectSchema, value: unknown, path: string): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [`${path} must be an object`];
  }
  const obj = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of schema.required) {
    if (!(key in obj)) errors.push(`${path}.${key} is required`);
  }
  for (const key of Object.keys(obj)) {
    const field = schema.properties[key];
    if (!field) {
      errors.push(`${path}.${key} is not a recognized property`);
      continue;
    }
    // Unreachable from the real HTTP path (round-1 review): `body` always
    // comes from `request.clone().json()` in router.ts, and JSON.parse can
    // never produce an own-property whose value is `undefined` — only a
    // direct unit-test call to validateRequestBody() with a hand-built
    // object can hit this. Kept anyway: the required-check above already
    // covers true key absence, so a present-but-undefined value falling
    // through to validateField() would misreport it as a type mismatch
    // rather than skip it cleanly.
    if (obj[key] === undefined) continue;
    errors.push(...validateField(field, obj[key], `${path}.${key}`));
  }
  return errors;
}

/** Empty array means valid. `path` defaults to "body" (openapi.yaml's every
 * schema below is a request body, never a query/path param — those are
 * route-handler-layer concerns per ERROR_CODE_OWNERSHIP, see file header). */
export function validateRequestBody(schema: ObjectSchema, value: unknown, path = "body"): string[] {
  return validateObject(schema, value, path);
}

// ============================================================================
// Per-operation schemas — openapi.yaml component name in each comment.
// ============================================================================

// CreateClientRequest
const CREATE_CLIENT: ObjectSchema = {
  type: "object",
  required: ["platform"],
  properties: {
    platform: { type: "string", enum: ["wechat", "whatsapp", "telegram"] },
    // Label's post-normalization scalar limit is owned by the shared T14.1
    // canonicalizer. A raw maxLength here would incorrectly reject a long
    // whitespace-only label that normalizes to null.
    label: { type: "string" },
  },
};

// VerifyCodeRequest
const SUBMIT_VERIFY_CODE: ObjectSchema = {
  type: "object",
  // Correction (T4.2, 2026-08-19): pairing_session_id added — see
  // openapi.yaml's own correction note on VerifyCodeRequest.
  required: ["code", "pairing_session_id"],
  properties: {
    code: { type: "string", minLength: 1, maxLength: 32 },
    pairing_session_id: { type: "string", format: "uuid" },
  },
};

// TextContentInput
const TEXT_CONTENT: ObjectSchema = {
  type: "object",
  required: ["type", "text"],
  properties: {
    type: { type: "string", enum: ["text"] },
    text: { type: "string", minLength: 1 },
  },
};

// AttachmentContentInput
const ATTACHMENT_CONTENT: ObjectSchema = {
  type: "object",
  required: ["type", "attachment_id"],
  properties: {
    type: { type: "string", enum: ["image", "file", "video", "voice"] },
    attachment_id: { type: "string", format: "uuid" },
    caption: { type: "string" },
  },
};

// SendMessageRequest
const SEND_MESSAGE: ObjectSchema = {
  type: "object",
  required: ["content"],
  properties: {
    content: { oneOf: [TEXT_CONTENT, ATTACHMENT_CONTENT], discriminatorProperty: "type" },
  },
};

// TypingRequest
const SET_TYPING: ObjectSchema = {
  type: "object",
  required: ["on"],
  properties: {
    on: { type: "boolean" },
  },
};

const BEGIN_MEDIA_UPLOAD: ObjectSchema = {
  type: "object",
  required: ["client_id", "content_type", "size_bytes"],
  properties: {
    client_id: { type: "string", format: "uuid" },
    file_name: { type: ["string", "null"], minLength: 1, maxLength: 255 },
    content_type: { type: "string", minLength: 1, maxLength: 255 },
    size_bytes: { type: "integer", minimum: 0, maximum: 10 * 1024 * 1024 },
  },
};

/** Only the public-registry JSON request bodies Phase 4 needs so far — see
 * file header for what's deliberately absent (uploadMedia's multipart body,
 * the four auth-registry bodies). */
export const REQUEST_SCHEMAS: Partial<Record<OperationId, ObjectSchema>> = {
  createClient: CREATE_CLIENT,
  submitVerifyCode: SUBMIT_VERIFY_CODE,
  sendMessage: SEND_MESSAGE,
  setTyping: SET_TYPING,
  beginMediaUpload: BEGIN_MEDIA_UPLOAD,
};
