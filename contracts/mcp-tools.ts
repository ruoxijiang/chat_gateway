/**
 * Chat Gateway — MCP tool schemas (C1.6)
 * Status: DRAFT, pending FINAL review per plan §4 / docs/contracts/README.md.
 * Implements: design-spec.md §9, §4.
 *
 * The last Phase 1 contract. `CLAUDE.md` §6: "The MCP Worker holds no
 * business logic — it is a typed proxy over REST." This file is the typed
 * half of that proxy: seven thin tool definitions, each a 1:1 JSON Schema
 * mirror of one `contracts/openapi.yaml` (C1.2) public-registry operation,
 * annotated with the operation it wraps and the `contracts/auth.ts` (C1.4)
 * scope it requires. T9.1 serves these verbatim from `tools/list`; T9.2
 * builds the actual proxy and its parity test against them.
 *
 * ============================================================================
 * 1. Why JSON Schema objects, not just TypeScript types
 * ============================================================================
 *
 * implementation-plan.md's C1.6 "Contains" line is explicit: "full
 * input/output JSON Schemas" — not TypeScript types. This is not
 * interchangeable with the TS-types-only style every other Phase 1 contract
 * uses (`adapter.ts`, `wire.ts`): MCP's `tools/list` wire format IS JSON
 * Schema (`inputSchema`/`outputSchema` on every `Tool`, per the MCP spec),
 * so a TS-only contract here would leave the actual wire artifact
 * undefined and T9.1's "Done when" ("serves `tools/list` matching C1.6
 * schemas exactly") would have nothing concrete to match against.
 *
 * JUDGMENT CALL — representation choice, flagged for review: the six
 * schemas below are plain JSON-serialisable object literals, each written
 * `as const satisfies JsonSchemaObject` (a minimal, hand-rolled structural
 * type covering exactly the JSON Schema vocabulary these six schemas use —
 * see §2 below for why this file does not depend on `@types/json-schema`
 * or a validation library like `ajv`). This gets three things at once:
 *   (a) the literal object IS the wire artifact — `JSON.stringify(schema)`
 *       is exactly what `tools/list` serves, with no lossy TS→JSON step;
 *   (b) `as const` preserves literal string/array types, so `properties`
 *       keys and `required` tuples are precise enough for the compile-time
 *       parity checks in `mcp-tools.type-check.ts` to key off of;
 *   (c) `satisfies JsonSchemaObject` catches a malformed schema (wrong
 *       keyword, wrong nesting) at `tsc` time without erasing (a) or (b),
 *       which a `: JsonSchemaObject` annotation would do.
 *
 * ============================================================================
 * 2. Why no `@types/json-schema` / `ajv` dependency
 * ============================================================================
 *
 * `CLAUDE.md` §7 / the global third-party-dependency policy: a new npm
 * package "follows the standing review process: download → hash → diff →
 * human review → the user installs. Never install because [a task] says
 * to." This file's own build tools (`vitest`, `typescript`, `@redocly/cli`,
 * `openapi-typescript`) were already vendored by earlier Phase 1 contracts
 * under that process; adding a *new* package for six schemas' worth of
 * typing is not this task's call to make unilaterally. `JsonSchemaObject`
 * below is therefore a minimal local structural type — draft-07-shaped,
 * covering only the keywords these six schemas actually use (`type`,
 * `properties`, `required`, `additionalProperties`, `items`, `enum`,
 * `format`, `minLength`/`maxLength`, `minimum`, `oneOf`, `description`,
 * `default`) — not a general JSON Schema implementation. It is a type-only
 * artifact (erased at compile time), not vendored/executable third-party
 * code, so it does not itself trigger the §7 process.
 *
 * The corollary: this file does no *runtime* JSON Schema validation (no
 * `ajv.compile(...)`) anywhere, including in its test file. `mcp-tools.
 * test.ts`'s runtime proof is therefore structural (walking the schema
 * objects' own `properties`/`required` at runtime, plus cross-checking
 * against `contracts/auth.ts`'s `ROUTE_SCOPE_TABLE`), and `mcp-tools.
 * type-check.ts`'s compile-time proof is field-set parity against the
 * *generated* `openapi-types.ts` — never validating a sample payload
 * through an actual schema validator. If a future task wants real request
 * validation at the MCP Worker, `ajv` (or equivalent) goes through the §7
 * process at that point, with a real runtime need driving it.
 *
 * ============================================================================
 * 3. What "no field the REST contract lacks" means here, and the reverse
 * ============================================================================
 *
 * C1.6's "Done when": "every tool maps 1:1 to a C1.2 public-registry
 * endpoint with no field the REST contract lacks." Read literally this is
 * one-directional (tool ⊆ REST), but a tool schema that under-declares
 * fields the REST response actually returns is just as much a drift risk
 * as one that over-declares — an agent calling the tool would silently
 * never see a field the REST caller can see, which is a worse failure mode
 * than a harmless extra field, because it is invisible until someone reads
 * the wire response object side-by-side with the schema. This file
 * therefore enforces field-set **equality**, not merely tool-subset-of-REST,
 * for every output schema: `mcp-tools.type-check.ts` runs the same
 * two-directional `extends` pattern this repo already uses for
 * `ALL_SCOPES` (`auth.ts`) and the `PairingEvent` union
 * (`openapi.type-check.ts`) — "every REST field is representable" AND
 * "every tool field exists on the REST side" — so neither direction of
 * drift can pass silently.
 *
 * One transport exception is deliberate and documented at its declaration:
 * `send_message.idempotency_key` carries the REST `Idempotency-Key` header
 * in MCP's flat JSON arguments. In contrast, `begin_media_upload` mirrors
 * its JSON REST body exactly; the returned short-lived capability transports
 * raw file bytes outside the MCP request/result transcript.
 *
 * ============================================================================
 * 4. Why exactly these seven tools, and not more (design-spec §9, verbatim
 *    grounding, not a restatement)
 * ============================================================================
 *
 * §9's own words: "Thin tool wrappers, 1:1 with the REST endpoints above
 * **minus the admin/management ones that don't make sense as agent tools
 * initially**." Three groups of C1.2 public-registry operations are absent
 * from `TOOLS` below, each for a reason grounded in that clause rather than
 * just restated from it:
 *
 *   - **The `/v1/admin/*` block** (`adminListUsers`,
 *     `adminListUserClients`, `adminListUserConversations`,
 *     `adminListUserMessages`) — the literal "admin" half of §9's clause.
 *     These are gated by `admin:metadata`/`admin:content` (§7), scopes that
 *     grant visibility across *every* user's clients and message bodies,
 *     not just the caller's own. Exposing them as agent tools would hand a
 *     connected LLM the ability to browse other users' private
 *     conversations as a side effect of an innocuous-sounding tool
 *     description — a materially different trust boundary than the other
 *     seven tools, which only ever act within the calling grant's own
 *     enumerated clients (§7's per-client-ID grant). §7's audit-log
 *     requirement on `admin:content` reads (`CONTENT_ROUTES_REQUIRING_
 *     AUDIT` in `auth.ts`) also assumes a human operator behind the
 *     request, which an autonomous agent call is not.
 *   - **The `clients:manage`-scoped client-lifecycle writes**
 *     (`createClient`, `deleteClient`, `submitVerifyCode`) — the literal
 *     "management" half of §9's clause; C1.4's own scope is *named*
 *     `clients:manage`, so reading these three as "the management ones" is
 *     not a stretch. Beyond the naming: `createClient`/`submitVerifyCode`
 *     are steps in §11's multi-second-to-multi-minute interactive pairing
 *     state machine (QR display, a blocking human verify-code entry, up to
 *     3 refreshes, all consumed via SSE, C1.5b) — fundamentally a UI flow,
 *     not a single fire-and-await tool call an agent's turn-taking model
 *     fits. `deleteClient` destroys a credential and stops a client's
 *     alarm loop (§4.1) — a materially riskier, harder-to-undo action than
 *     anything the other seven tools can do (none of which can mutate
 *     account-level state at all — see §6 below).
 *   - **`setTyping`** — not "admin" or "manage" by scope (it is
 *     `messages:send`, the same scope as `send_message`), but excluded on
 *     the same "doesn't make sense as an agent tool" ground §9 states: it
 *     is a transient UI presence signal with no return value worth an
 *     agent inspecting, whose usefulness depends on being closely
 *     time-coupled to a human-paced conversation (start typing → the
 *     platform shows an indicator → send shortly after) that an LLM tool
 *     call's own latency does not reliably preserve. `openapi.yaml`'s own
 *     `setTyping` operation description already states the exclusion
 *     ("§9's MCP tool list deliberately omits typing; that asymmetry is
 *     documented in C1.6") — this paragraph is that documentation.
 *
 * One further, narrower omission a reviewer should specifically
 * sanity-check, because it is NOT covered by §9's "admin/management"
 * clause and both source docs are silent on it: **`getClient`** (single-
 * client detail read, `clients:read`, no different a scope than
 * `list_clients`) has no tool here either, even though design-spec §9 and
 * implementation-plan.md's own C1.6 "Contains" list originally enumerated
 * exactly six tools by name and neither one is `get_client`. T15.6 adds the
 * seventh `download_attachment` tool for the separate, binary attachment
 * capability; it does not change this deliberate `get_client` omission — the
 * "Done when" bar is 1:1 mapping for the tools that exist, not full
 * endpoint coverage — but the omission is worth flagging rather than
 * silently matching: `list_clients` already returns the full `Client`
 * object (identical fields to `getClient`'s response) for every client in
 * the caller's grant, and grants are enumerated per-client already (§7), so
 * a dedicated single-item read tool would be a redundant 1:1 duplicate of
 * a paginated resource small enough that "list and filter client-side"
 * costs an agent nothing extra. That is this file's inference, not a
 * stated ruling in either source document — a reviewer preferring an
 * explicit `get_client` tool (or an explicit doc amendment saying it is
 * intentionally out of scope) should treat this as the place to raise it.
 *
 * ============================================================================
 * 5. Hand-offs this file honours (docs/contracts/README.md, "Contracts
 *    remaining" section)
 * ============================================================================
 *
 *   - `Scope` is imported from `contracts/auth.ts` (itself a type alias
 *     onto C1.2's generated `components["schemas"]["Scope"]`), not
 *     re-derived from `openapi-types.ts` directly.
 *   - Every tool's `scope` value is read from `auth.ts`'s
 *     `routeScopeEntry()` — never hand-copied from `openapi.yaml`'s
 *     `security:` blocks a third time. If C1.4 ever re-gates one of these
 *     seven routes, this file's `scope` fields follow automatically; only
 *     the defensive single-scope assertion in `mcp-tools.test.ts` could
 *     start failing, which is the correct failure mode (a route needing
 *     two scopes is a real design change this contract should not paper
 *     over silently).
 *
 * ============================================================================
 * 6. Non-goals enforced structurally (CLAUDE.md §6 / design-spec §2)
 * ============================================================================
 *
 * `McpToolOperationId` (§7 below) is a closed seven-member literal union —
 * not `OperationId` narrowed by a runtime filter. A tool referencing
 * `setTyping`, `createClient`, `deleteClient`, `submitVerifyCode`, or any
 * `admin*` operation is a `tsc` error at the `TOOLS` declaration, not a
 * review-time catch: the exclusion in §4 above is enforced by the type
 * system, the same "structural, not a lint rule that can be relaxed later"
 * posture `CLAUDE.md` §6 and `openapi.yaml`'s own non-goals guard already
 * use for §2's create/delete/mutate prohibitions. None of the seven tools
 * below can originate a conversation, create/delete a client, delete a
 * message, or write a contact — every one of them wraps a `GET` or the one
 * already-§2-compliant `sendMessage`/`uploadMedia` `POST`.
 */

import type { operations, components as OpenApiComponents } from "./openapi-types.js";
import { routeScopeEntry, type Scope } from "./auth.js";

// ============================================================================
// §7. A minimal, local JSON Schema (draft-07-shaped) structural type.
//     See file header §2 for why this is hand-rolled rather than a
//     dependency.
// ============================================================================

export type JsonSchemaType =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null";

export interface JsonSchemaObject {
  type?: JsonSchemaType | readonly JsonSchemaType[];
  description?: string;
  properties?: Readonly<Record<string, JsonSchemaObject>>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: JsonSchemaObject;
  enum?: readonly (string | number | boolean | null)[];
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  default?: string | number | boolean | null;
  oneOf?: readonly JsonSchemaObject[];
}

// ============================================================================
// §8. The seven-member closed operation-id union (§6 above's structural
//     enforcement) and the tool definition shape.
// ============================================================================

/**
 * The exhaustive, closed set of C1.2 operations a tool may wrap. Anything
 * NOT in this union — `setTyping`, `createClient`, `getClient`,
 * `deleteClient`, `submitVerifyCode`, every `admin*` operation, every auth-
 * or streaming-registry operation — cannot appear as a `McpToolDefinition.
 * endpoint` value; adding one is a `tsc` error, not a review-time catch
 * (file header §6).
 */
export type McpToolOperationId =
  | "listClients"
  | "listConversations"
  | "listMessages"
  | "downloadAttachment"
  | "sendMessage"
  | "beginMediaUpload"
  | "listContacts";

export interface McpToolDefinition {
  /** The MCP tool name, per §9's own naming. */
  name:
    | "list_clients"
    | "list_conversations"
    | "list_messages"
    | "download_attachment"
    | "send_message"
    | "begin_media_upload"
    | "list_contacts";
  description: string;
  /** The C1.2 `operationId` this tool is a 1:1 wrapper over. */
  endpoint: McpToolOperationId;
  /**
   * The C1.4 scope this tool requires — read from `auth.ts`'s
   * `ROUTE_SCOPE_TABLE` via `routeScopeEntry()`, never hand-copied (file
   * header §5). Single-valued because every one of these seven routes
   * currently requires exactly one scope (`RouteScopeEntry.scopes`'s own
   * doc comment: "no current C1.2 route needs more than one") —
   * `mcp-tools.test.ts` asserts that premise holds rather than assuming it
   * silently.
   */
  scope: Scope;
  inputSchema: JsonSchemaObject;
  outputSchema: JsonSchemaObject;
}

function scopeFor(operationId: McpToolOperationId): Scope {
  const entry = routeScopeEntry(operationId);
  const [scope, ...rest] = entry.scopes;
  if (!scope || rest.length > 0) {
    // Defensive: every one of these seven ROUTE_SCOPE_TABLE rows carries
    // exactly one scope today. If C1.4 ever adds a second required scope
    // to one of them, this file's single-`scope`-field model (and the
    // tool descriptions built on it) needs a real design decision, not a
    // silent pick-the-first-one — fail loudly instead.
    throw new Error(
      `mcp-tools.ts: expected exactly one required scope for ${operationId}, got [${entry.scopes.join(", ")}]`,
    );
  }
  return scope;
}

// ============================================================================
// §9. Shared entity JSON Schemas — field-for-field with
//     contracts/openapi.yaml's own component schemas (same field names,
//     same nullability, same `additionalProperties: false` convention).
//     Reused across tool output schemas so an entity's shape is declared
//     exactly once.
// ============================================================================

export const CLIENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "openapi.yaml components.schemas.Client, verbatim field set.",
  required: [
    "id",
    "user_id",
    "platform",
    "status",
    "allow_from",
    "consecutive_failures",
    "poll_tier",
    "capabilities",
    "pairing_session_id",
    "created_at",
    "updated_at",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    user_id: { type: "string", format: "uuid" },
    platform: { type: "string", enum: ["wechat", "whatsapp", "telegram"] },
    status: {
      type: "string",
      enum: ["pairing", "connected", "disconnected", "needs_reauth"],
    },
    label: { type: ["string", "null"] },
    ilink_bot_id: {
      type: ["string", "null"],
      description: "WeChat only; null on other platforms and before pairing.",
    },
    ilink_user_id: { type: ["string", "null"] },
    allow_from: { type: "array", items: { type: "string" } },
    last_successful_poll_at: {
      type: ["integer", "null"],
      format: "int64",
      description: "Epoch ms; null before the first successful poll.",
    },
    consecutive_failures: { type: "integer", minimum: 0 },
    last_error_code: { type: ["string", "null"] },
    health_updated_at: { type: ["integer", "null"], format: "int64" },
    poll_tier: { type: "string", enum: ["hot", "idle"] },
    capabilities: {
      type: "object",
      additionalProperties: false,
      required: ["roster", "history", "typing"],
      properties: {
        roster: { type: "boolean" },
        history: { type: "boolean" },
        typing: { type: "boolean" },
      },
    },
    pairing_session_id: { type: ["string", "null"] },
    created_at: { type: "integer", format: "int64" },
    updated_at: { type: "integer", format: "int64" },
  },
} as const satisfies JsonSchemaObject;

export const CONVERSATION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "openapi.yaml components.schemas.Conversation, verbatim field set.",
  required: [
    "id",
    "client_id",
    "type",
    "external_id",
    "participants",
    "created_at",
    "updated_at",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    client_id: { type: "string", format: "uuid" },
    type: { type: "string", enum: ["direct", "group"] },
    external_id: {
      type: "string",
      description: "Platform identifier (WeChat: inbound from_user_id for direct conversations, or group_id).",
    },
    display_name: { type: ["string", "null"] },
    participants: {
      type: "array",
      items: { type: "string" },
      description: "contacts_cache.external_id values, not gateway contact ids.",
    },
    created_at: { type: "integer", format: "int64" },
    updated_at: { type: "integer", format: "int64" },
  },
} as const satisfies JsonSchemaObject;

export const CONTACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "openapi.yaml components.schemas.Contact, verbatim field set.",
  required: ["id", "client_id", "external_id", "created_at", "updated_at"],
  properties: {
    id: { type: "string", format: "uuid" },
    client_id: { type: "string", format: "uuid" },
    external_id: { type: "string" },
    display_name: { type: ["string", "null"] },
    created_at: { type: "integer", format: "int64" },
    updated_at: { type: "integer", format: "int64" },
  },
} as const satisfies JsonSchemaObject;

export const MESSAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "openapi.yaml components.schemas.Message, verbatim field set.",
  required: [
    "id",
    "conversation_id",
    "client_id",
    "direction",
    "content_type",
    "sent_at",
    "status",
    "failure_code",
    "failure_detail",
    "created_at",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    conversation_id: { type: "string", format: "uuid" },
    client_id: {
      type: "string",
      format: "uuid",
      description:
        "The gateway Client, not WeChat's wire-level client_id field (which is this row's idempotency_key).",
    },
    direction: { type: "string", enum: ["inbound", "outbound"] },
    content_type: {
      type: "string",
      enum: ["text", "image", "file", "video", "voice"],
    },
    body: { type: ["string", "null"], description: "Null for attachment messages." },
    attachment_id: { type: ["string", "null"], format: "uuid" },
    external_id: { type: ["string", "null"] },
    idempotency_key: {
      type: ["string", "null"],
      description: "Outbound only; null on every inbound row.",
    },
    sent_at: { type: "integer", format: "int64" },
    status: { type: "string", enum: ["queued", "sent", "delivered", "failed"] },
    failure_code: {
      type: ["string", "null"],
      description: "Terminal outbound failure category; null for inbound and nonfailed messages.",
    },
    failure_detail: {
      type: ["string", "null"],
      maxLength: 512,
      description: "Bounded, safe platform rejection summary when available; never the provider's raw errmsg.",
    },
    created_at: { type: "integer", format: "int64" },
  },
} as const satisfies JsonSchemaObject;

export const ATTACHMENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "openapi.yaml components.schemas.Attachment, verbatim field set.",
  required: ["id", "client_id", "content_type", "file_name", "size_bytes", "created_at"],
  properties: {
    id: { type: "string", format: "uuid" },
    client_id: { type: "string", format: "uuid" },
    content_type: { type: "string" },
    file_name: { type: ["string", "null"], maxLength: 255 },
    size_bytes: {
      type: "integer",
      format: "int64",
      minimum: 0,
      maximum: 52428800,
      description: "50 MiB maximum; bounded streaming/private R2 (T15.18).",
    },
    created_at: { type: "integer", format: "int64" },
  },
} as const satisfies JsonSchemaObject;

/** `GET /v1/attachments/{id}` is a binary REST response. The MCP wrapper
 * exposes its exact bytes as JSON-safe base64, so an MCP client can decode a
 * received image/file without obtaining a signed storage URL or an R2 key. */
export const ATTACHMENT_DOWNLOAD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "content_type", "size_bytes"],
  oneOf: [
    { required: ["content_base64"], additionalProperties: false,
      properties: { id: {}, content_type: {}, size_bytes: { maximum: 10485760 }, content_base64: {} } },
    { required: ["download_url", "download_capability", "expires_at"], additionalProperties: false,
      properties: { id: {}, content_type: {}, size_bytes: {}, download_url: {}, download_capability: {}, expires_at: {} } },
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    content_type: { type: "string" },
    size_bytes: { type: "integer", format: "int64", minimum: 0, maximum: 52428800 },
    content_base64: {
      type: "string",
      format: "byte",
      description: "Exact attachment bytes, base64-encoded for JSON/MCP transport.",
    },
    download_url: { type: "string", format: "uri" },
    download_capability: { type: "string", description: "One-use bearer header for the download URL, valid for five minutes. Download outside the MCP transcript." },
    expires_at: { type: "integer", format: "int64" },
  },
} as const satisfies JsonSchemaObject;

// ============================================================================
// §10. Pagination envelope shape — every list tool's output is
//      { data: T[], next_cursor, has_more }, optionally + history_complete.
//
//      NOT factored into a shared helper function: a function returning
//      `JsonSchemaObject` widens its return type, erasing the literal
//      `properties` keys the compile-time parity checks in
//      `mcp-tools.type-check.ts` key off of (the same reason every other
//      Phase 1 contract's `as const satisfies` values are written as
//      literals, not built by a generic constructor — e.g. `auth.ts`'s
//      `ROUTE_SCOPE_TABLE` rows are spelled out individually rather than
//      generated). The `data`/`next_cursor`/`has_more` wrapper is
//      therefore repeated per tool below rather than shared; each item's
//      own field schema (`CLIENT_SCHEMA` etc.) is still declared once and
//      referenced, which is where the real duplication risk would be.
// ============================================================================

const CURSOR_PROPERTY = {
  type: "string",
  description:
    "Opaque forward cursor from a previous call's next_cursor. Never construct by hand.",
} as const satisfies JsonSchemaObject;

const LIMIT_PROPERTY = {
  type: "integer",
  minimum: 1,
  maximum: 100,
  default: 50,
  description: "Maximum items in the page.",
} as const satisfies JsonSchemaObject;

// ============================================================================
// §11. The seven tool definitions.
// ============================================================================

export const LIST_CLIENTS_TOOL = {
  name: "list_clients",
  description:
    "List the caller's connected platform accounts (Clients) within the current grant. Wraps GET /v1/clients.",
  endpoint: "listClients",
  scope: scopeFor("listClients"),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: [],
    properties: {
      cursor: CURSOR_PROPERTY,
      limit: LIMIT_PROPERTY,
    },
  },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["data", "has_more"],
    properties: {
      data: { type: "array", items: CLIENT_SCHEMA },
      next_cursor: {
        type: ["string", "null"],
        description: "Pass as cursor for the next call; null on the last page.",
      },
      has_more: { type: "boolean" },
    },
  },
} as const satisfies McpToolDefinition;

export const LIST_CONVERSATIONS_TOOL = {
  name: "list_conversations",
  description:
    "List a client's conversations, read-through cache (never a live upstream roster query — pass refresh:true for that, which 501s on a capabilities.roster:false adapter). Wraps GET /v1/clients/{id}/conversations.",
  endpoint: "listConversations",
  scope: scopeFor("listConversations"),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: {
      id: {
        type: "string",
        format: "uuid",
        description: "Gateway Client id (clients.id). REST path parameter {id}.",
      },
      cursor: CURSOR_PROPERTY,
      limit: LIMIT_PROPERTY,
      refresh: {
        type: "boolean",
        default: false,
        description:
          "Force a live upstream roster query. Requires capabilities.roster:true; otherwise 501 capability_unsupported.",
      },
    },
  },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["data", "has_more"],
    properties: {
      data: { type: "array", items: CONVERSATION_SCHEMA },
      next_cursor: {
        type: ["string", "null"],
        description: "Pass as cursor for the next call; null on the last page.",
      },
      has_more: { type: "boolean" },
    },
  },
} as const satisfies McpToolDefinition;

export const LIST_MESSAGES_TOOL = {
  name: "list_messages",
  description:
    "Paginated message history for a conversation, newest-first. Wraps GET /v1/conversations/{id}/messages.",
  endpoint: "listMessages",
  scope: scopeFor("listMessages"),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: {
      id: {
        type: "string",
        format: "uuid",
        description:
          "Gateway Conversation id (conversations.id), never a platform external_id. REST path parameter {id}.",
      },
      cursor: CURSOR_PROPERTY,
      limit: LIMIT_PROPERTY,
    },
  },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["data", "has_more", "history_complete"],
    properties: {
      data: { type: "array", items: MESSAGE_SCHEMA },
      next_cursor: {
        type: ["string", "null"],
        description: "Pass as cursor for the next call; null on the last page.",
      },
      has_more: { type: "boolean" },
      history_complete: {
        type: "boolean",
        description:
          "True when this page reaches the true beginning of the conversation. False with has_more:false is expected for a capabilities.history:false adapter.",
      },
    },
  },
} as const satisfies McpToolDefinition;

export const DOWNLOAD_ATTACHMENT_TOOL = {
  name: "download_attachment",
  description:
    "Download a received attachment by the attachment_id returned in list_messages. Requires messages:read. Files up to 10 MiB return exact base64 bytes; larger files return a five-minute one-use download_url and download_capability bearer header for downloading outside the transcript. Wraps GET /v1/attachments/{id}; it never returns an R2 key or platform media URL. Hard maximum 50 MiB.",
  endpoint: "downloadAttachment",
  scope: scopeFor("downloadAttachment"),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: {
      id: {
        type: "string",
        format: "uuid",
        description: "Gateway Attachment id (messages.attachment_id / attachments.id).",
      },
    },
  },
  outputSchema: ATTACHMENT_DOWNLOAD_SCHEMA,
} as const satisfies McpToolDefinition;

export const SEND_MESSAGE_TOOL = {
  name: "send_message",
  description:
    "Send a text or attachment message into a conversation the gateway has already observed inbound (no conversation origination — design-spec §2). Wraps POST /v1/conversations/{id}/messages. A returned status of 'queued' means delivery is pending, not confirmed; use list_messages to reconcile it to 'sent' or 'failed'.",
  endpoint: "sendMessage",
  scope: scopeFor("sendMessage"),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id", "idempotency_key", "content"],
    properties: {
      id: {
        type: "string",
        format: "uuid",
        description:
          "Gateway Conversation id (conversations.id). REST path parameter {id}.",
      },
      idempotency_key: {
        type: "string",
        minLength: 1,
        maxLength: 255,
        description:
          "REST Idempotency-Key header, materialized as a body field because an MCP tool call has no separate header channel. Required, caller-generated, unique per logical send — a retry of the same logical send MUST reuse the same value, or it duplicates the message on the platform (§5/§6/§10). This tool does not generate one on the caller's behalf.",
      },
      content: {
        description: "Maps to REST SendMessageRequest.content.",
        oneOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "text"],
            properties: {
              type: { type: "string", enum: ["text"] },
              text: { type: "string", minLength: 1 },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "attachment_id"],
            properties: {
              type: { type: "string", enum: ["image", "file", "video", "voice"] },
              attachment_id: { type: "string", format: "uuid" },
              caption: {
                type: "string",
                description:
                  "Optional. Sent as a separate text message on platforms that cannot attach a caption (WeChat, §6).",
              },
            },
          },
        ],
      },
    },
  },
  outputSchema: MESSAGE_SCHEMA,
} as const satisfies McpToolDefinition;

export const BEGIN_MEDIA_UPLOAD_TOOL = {
  name: "begin_media_upload",
  description:
    "Create a one-use raw upload capability for a local file without placing its bytes in the MCP transcript. PUT the raw bytes to upload_url with Authorization set exactly to upload_capability, then use attachment_id in send_message. This bearer value is not an OAuth token. Hard maximum 50 MiB.",
  endpoint: "beginMediaUpload",
  scope: scopeFor("beginMediaUpload"),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["client_id", "content_type", "size_bytes"],
    properties: {
      client_id: {
        type: "string",
        format: "uuid",
        description:
          "Required: attachments are scoped to a client (attachments.client_id); the upload is performed by that client's adapter.",
      },
      file_name: {
        type: ["string", "null"],
        minLength: 1,
        maxLength: 255,
        description: "Optional user-facing filename. It is metadata only and becomes WeChat's displayed file name.",
      },
      content_type: {
        type: "string",
        minLength: 1,
        maxLength: 255,
        description: "MIME type for the exact raw PUT that follows.",
      },
      size_bytes: { type: "integer", format: "int64", minimum: 0, maximum: 52428800 },
    },
  },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["attachment_id", "upload_url", "upload_capability", "expires_at"],
    properties: {
      attachment_id: { type: "string", format: "uuid" },
      upload_url: { type: "string", format: "uri" },
      upload_capability: { type: "string" },
      expires_at: { type: "integer", format: "int64" },
    },
  },
} as const satisfies McpToolDefinition;

export const LIST_CONTACTS_TOOL = {
  name: "list_contacts",
  description:
    "Read-only cached participant list for a conversation. Wraps GET /v1/conversations/{id}/contacts.",
  endpoint: "listContacts",
  scope: scopeFor("listContacts"),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["id"],
    properties: {
      id: {
        type: "string",
        format: "uuid",
        description:
          "Gateway Conversation id (conversations.id). REST path parameter {id}.",
      },
      cursor: CURSOR_PROPERTY,
      limit: LIMIT_PROPERTY,
    },
  },
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["data", "has_more"],
    properties: {
      data: { type: "array", items: CONTACT_SCHEMA },
      next_cursor: {
        type: ["string", "null"],
        description: "Pass as cursor for the next call; null on the last page.",
      },
      has_more: { type: "boolean" },
    },
  },
} as const satisfies McpToolDefinition;

/**
 * The full tool set — exactly the seven §9 names, in §9's own listed order.
 * `as const satisfies readonly McpToolDefinition[]` keeps every tool's
 * literal `name`/`endpoint`/schema shapes intact for the compile-time
 * parity checks while still structurally validating each entry.
 */
export const TOOLS = [
  LIST_CLIENTS_TOOL,
  LIST_CONVERSATIONS_TOOL,
  LIST_MESSAGES_TOOL,
  DOWNLOAD_ATTACHMENT_TOOL,
  SEND_MESSAGE_TOOL,
  BEGIN_MEDIA_UPLOAD_TOOL,
  LIST_CONTACTS_TOOL,
] as const satisfies readonly McpToolDefinition[];

/**
 * OAuth scopes discoverable from the MCP protected resource. Keep this
 * derived from the exposed tools rather than the authorization server's full
 * scope catalogue: connection management and cross-user administration have
 * no MCP tool and must not be requested merely by connecting an MCP client.
 */
export const MCP_DISCOVERABLE_SCOPES = Object.freeze(
  [...new Set(TOOLS.map((tool) => tool.scope))],
);

// ============================================================================
// §12. The documented exclusion note implementation-plan.md's C1.6
//      "Contains" line asks for verbatim: "a documented note that §9's
//      list deliberately excludes typing and admin surfaces." File header
//      §4 above is the prose explanation grounded in §9's own wording;
//      this is the same fact as data, so a test can assert it mechanically
//      rather than only reading the comment.
// ============================================================================

export interface McpSurfaceExclusion {
  operationId: string;
  reason:
    | "admin-surface"
    | "management-surface"
    | "typing-indicator"
    | "redundant-with-list-tool"
    | "legacy-multipart-intake"
    | "capability-consumer";
}

/**
 * Every C1.2 public-registry operation NOT wrapped by a tool above, and
 * why. `mcp-tools.test.ts` asserts this list is (a) disjoint from
 * `TOOLS[*].endpoint` and (b) — together with `TOOLS` — accounts for every
 * `x-registry: public` operation in `openapi.yaml`, so a future public
 * route landing with neither a tool nor an entry here fails the build
 * rather than silently having no stated MCP disposition.
 */
export const MCP_SURFACE_EXCLUSIONS = [
  { operationId: "adminListUsers", reason: "admin-surface" },
  { operationId: "adminListUserClients", reason: "admin-surface" },
  { operationId: "adminListUserConversations", reason: "admin-surface" },
  { operationId: "adminListUserMessages", reason: "admin-surface" },
  { operationId: "createClient", reason: "management-surface" },
  { operationId: "deleteClient", reason: "management-surface" },
  { operationId: "submitVerifyCode", reason: "management-surface" },
  { operationId: "setTyping", reason: "typing-indicator" },
  { operationId: "getClient", reason: "redundant-with-list-tool" },
  // MCP intentionally exposes the transcript-free creator instead. Passing
  // bytes through this legacy multipart endpoint would restore base64 tool
  // arguments and their token/privacy cost.
  { operationId: "uploadMedia", reason: "legacy-multipart-intake" },
  // A local host (curl or equivalent), not the MCP JSON tool call, consumes
  // this narrow capability with raw file bytes.
  { operationId: "putMediaUpload", reason: "capability-consumer" },
  { operationId: "consumeAttachmentDownload", reason: "capability-consumer" },
] as const satisfies readonly McpSurfaceExclusion[];

// Re-exported so mcp-tools.type-check.ts / mcp-tools.test.ts can pin
// against the *generated* operation/component shapes without importing
// openapi-types.ts a second time under a different local name.
export type { operations as OpenApiOperations, OpenApiComponents };
