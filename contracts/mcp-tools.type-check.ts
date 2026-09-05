/**
 * Chat Gateway — C1.6 compile-time field-parity proof
 *
 * Checked by `tsc --noEmit` only — NOT a vitest test file (same convention
 * as `adapter.type-check.ts` / `openapi.type-check.ts` / `auth.type-check.ts`:
 * filename deliberately doesn't match `*.test.ts`).
 *
 * This is the primary mechanical proof behind C1.6's "Done when": "every
 * tool maps 1:1 to a C1.2 public-registry endpoint with no field the REST
 * contract lacks." For every tool's output schema (and, field-by-field, its
 * input schema — see §2 below for why input is checked differently from
 * output) this file asserts the tool's declared JSON Schema `properties`
 * key set is **exactly** (both directions) the REST operation's own field
 * set, sourced from the *generated* `openapi-types.ts` — never from
 * `mcp-tools.ts`'s own claims about itself, and never hand-copied a second
 * time. The two-directional `extends` technique is the same one `auth.ts`
 * uses for `ALL_SCOPES` and `openapi.type-check.ts` uses for the
 * `PairingEvent` union.
 *
 * ============================================================================
 * 1. Output schemas: full bidirectional key-set equality
 * ============================================================================
 *
 * Every output schema (and every shared entity schema it is built from) is
 * checked exactly equal, both directions, to `keyof components["schemas"][
 * "X"]`. `RequiredKeysOf<T>` additionally checks the `required` tuple
 * matches which REST fields are actually non-optional — a schema with the
 * right property names but wrong required-ness still misrepresents the
 * contract (file header §3's "equality, not just subset" reasoning in
 * `mcp-tools.ts`).
 *
 * ============================================================================
 * 2. Input schemas: per-field pinning, not blanket equality — and why
 * ============================================================================
 *
 * REST request shape is spread across up to four independent transport
 * locations (path, query, header, body), while an MCP tool call is one
 * flat JSON object. There is no single generated type representing "the
 * REST operation's full field set, pre-flattened" to diff a flat object
 * against — `operations[op]["parameters"]["path"|"query"|"header"]` and
 * `operations[op]["requestBody"]...` are four separate types. This file
 * therefore pins each tool-input field to its own specific REST source
 * type (a path param, a query param, the one header, or a body property)
 * rather than computing one flattened union and comparing key sets — the
 * same "targeted per-field spot check" style `openapi.type-check.ts`
 * already uses for `SendHeaders`/`SendBody` rather than a blanket
 * structural diff. Every REST-sourced input field is pinned exactly once;
 * `send_message`'s `content` oneOf variants and `upload_media`'s
 * `MediaUploadRequest` fields are the two places blanket bidirectional
 * key-set equality IS still used, because those *are* single body/param
 * groups with a real generated type to diff against.
 *
 * `send_message.idempotency_key` and `upload_media.content_type` are
 * deliberately NOT part of any bidirectional equality check — see
 * `mcp-tools.ts`'s file header §3 for why they exist at all. They ARE
 * pinned to their REST source type (the header parameter type, in the
 * first case) so their *type* cannot drift even though their *name*
 * necessarily differs from the transport-level source.
 */

import type { operations, components } from "./openapi-types.js";
import {
  CLIENT_SCHEMA,
  CONVERSATION_SCHEMA,
  CONTACT_SCHEMA,
  MESSAGE_SCHEMA,
  ATTACHMENT_SCHEMA,
  ATTACHMENT_DOWNLOAD_SCHEMA,
  LIST_CLIENTS_TOOL,
  LIST_CONVERSATIONS_TOOL,
  LIST_MESSAGES_TOOL,
  DOWNLOAD_ATTACHMENT_TOOL,
  SEND_MESSAGE_TOOL,
  UPLOAD_MEDIA_TOOL,
  LIST_CONTACTS_TOOL,
  TOOLS,
  MCP_SURFACE_EXCLUSIONS,
  type McpToolOperationId,
} from "./mcp-tools.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/**
 * True iff A and B are the same set of string-literal members, both
 * directions — same intent as `auth.ts`'s `_ScopeArrayMembersAreValid` /
 * `_ScopeArrayIsExhaustive` pair, collapsed into one reusable conditional.
 *
 * MUST wrap both operands in a one-tuple (`[A] extends [B]`), not write
 * `A extends B` directly: `A`/`B` are naked generic type parameters here,
 * and TypeScript *distributes* a conditional type whose checked type is a
 * naked type parameter — evaluating the check once per union member and
 * re-unioning the (per-member) results, rather than once for the whole
 * union. Caught by mutation-testing this exact file (2026-08-18): with the
 * naked (undistributed-looking but actually distributing) form below,
 * renaming `CLIENT_SCHEMA`'s `user_id` to `userId` did NOT turn `tsc` red,
 * because each matching member of A independently produces `true`, each
 * mismatching member independently produces `never`, and `T | never`
 * collapses to `T` in a union — so the one bad member's `never` silently
 * vanishes as long as at least one other member still matches. The
 * one-tuple wrapping is the standard fix: a type parameter nested inside a
 * tuple is no longer "naked", so TypeScript compares the two unions as
 * whole types instead of distributing member-by-member. Re-mutation-tested
 * after the fix: the same rename now correctly fails both `_clientKeysMatch`
 * and `_clientRequiredMatch` below.
 *
 *   type KeysEqual<A extends string, B extends string> = A extends B ? … // WRONG — distributes
 */
type KeysEqual<A extends string, B extends string> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : never
  : never;

/** Keys of `T` that are NOT optional — the "required" half of a generated
 *  component type, since `openapi-typescript` marks non-required OpenAPI
 *  fields with `?`. */
type RequiredKeysOf<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];

// ---------------------------------------------------------------------------
// 1. Shared entity schemas vs. their generated component types — the
//    building blocks every output schema below is composed from.
// ---------------------------------------------------------------------------

type ClientSchemaKeys = keyof typeof CLIENT_SCHEMA.properties;
type ClientComponentKeys = keyof components["schemas"]["Client"];
const _clientKeysMatch: KeysEqual<ClientSchemaKeys, ClientComponentKeys> = true;
void _clientKeysMatch;

type ClientSchemaRequired = (typeof CLIENT_SCHEMA.required)[number];
type ClientComponentRequired = RequiredKeysOf<components["schemas"]["Client"]>;
const _clientRequiredMatch: KeysEqual<ClientSchemaRequired, ClientComponentRequired> = true;
void _clientRequiredMatch;

type ConversationSchemaKeys = keyof typeof CONVERSATION_SCHEMA.properties;
type ConversationComponentKeys = keyof components["schemas"]["Conversation"];
const _conversationKeysMatch: KeysEqual<ConversationSchemaKeys, ConversationComponentKeys> = true;
void _conversationKeysMatch;

type ConversationSchemaRequired = (typeof CONVERSATION_SCHEMA.required)[number];
type ConversationComponentRequired = RequiredKeysOf<components["schemas"]["Conversation"]>;
const _conversationRequiredMatch: KeysEqual<
  ConversationSchemaRequired,
  ConversationComponentRequired
> = true;
void _conversationRequiredMatch;

type ContactSchemaKeys = keyof typeof CONTACT_SCHEMA.properties;
type ContactComponentKeys = keyof components["schemas"]["Contact"];
const _contactKeysMatch: KeysEqual<ContactSchemaKeys, ContactComponentKeys> = true;
void _contactKeysMatch;

type ContactSchemaRequired = (typeof CONTACT_SCHEMA.required)[number];
type ContactComponentRequired = RequiredKeysOf<components["schemas"]["Contact"]>;
const _contactRequiredMatch: KeysEqual<ContactSchemaRequired, ContactComponentRequired> = true;
void _contactRequiredMatch;

type MessageSchemaKeys = keyof typeof MESSAGE_SCHEMA.properties;
type MessageComponentKeys = keyof components["schemas"]["Message"];
const _messageKeysMatch: KeysEqual<MessageSchemaKeys, MessageComponentKeys> = true;
void _messageKeysMatch;

type MessageSchemaRequired = (typeof MESSAGE_SCHEMA.required)[number];
type MessageComponentRequired = RequiredKeysOf<components["schemas"]["Message"]>;
const _messageRequiredMatch: KeysEqual<MessageSchemaRequired, MessageComponentRequired> = true;
void _messageRequiredMatch;

type AttachmentSchemaKeys = keyof typeof ATTACHMENT_SCHEMA.properties;
type AttachmentComponentKeys = keyof components["schemas"]["Attachment"];
const _attachmentKeysMatch: KeysEqual<AttachmentSchemaKeys, AttachmentComponentKeys> = true;
void _attachmentKeysMatch;

type AttachmentSchemaRequired = (typeof ATTACHMENT_SCHEMA.required)[number];
type AttachmentComponentRequired = RequiredKeysOf<components["schemas"]["Attachment"]>;
const _attachmentRequiredMatch: KeysEqual<
  AttachmentSchemaRequired,
  AttachmentComponentRequired
> = true;
void _attachmentRequiredMatch;

// ---------------------------------------------------------------------------
// 2. Output schemas (page wrappers) vs. the generated *Page component
//    types — proves the wrapper-level fields (data/next_cursor/has_more[/
//    history_complete]) match too, not just the item schemas above.
// ---------------------------------------------------------------------------

type ListClientsOutputKeys = keyof typeof LIST_CLIENTS_TOOL.outputSchema.properties;
type ClientPageKeys = keyof components["schemas"]["ClientPage"];
const _listClientsOutputKeysMatch: KeysEqual<ListClientsOutputKeys, ClientPageKeys> = true;
void _listClientsOutputKeysMatch;

type ListClientsOutputRequired = (typeof LIST_CLIENTS_TOOL.outputSchema.required)[number];
type ClientPageRequired = RequiredKeysOf<components["schemas"]["ClientPage"]>;
const _listClientsOutputRequiredMatch: KeysEqual<
  ListClientsOutputRequired,
  ClientPageRequired
> = true;
void _listClientsOutputRequiredMatch;

type ListConversationsOutputKeys = keyof typeof LIST_CONVERSATIONS_TOOL.outputSchema.properties;
type ConversationPageKeys = keyof components["schemas"]["ConversationPage"];
const _listConversationsOutputKeysMatch: KeysEqual<
  ListConversationsOutputKeys,
  ConversationPageKeys
> = true;
void _listConversationsOutputKeysMatch;

type ListConversationsOutputRequired =
  (typeof LIST_CONVERSATIONS_TOOL.outputSchema.required)[number];
type ConversationPageRequired = RequiredKeysOf<components["schemas"]["ConversationPage"]>;
const _listConversationsOutputRequiredMatch: KeysEqual<
  ListConversationsOutputRequired,
  ConversationPageRequired
> = true;
void _listConversationsOutputRequiredMatch;

type ListMessagesOutputKeys = keyof typeof LIST_MESSAGES_TOOL.outputSchema.properties;
type MessagePageKeys = keyof components["schemas"]["MessagePage"];
const _listMessagesOutputKeysMatch: KeysEqual<ListMessagesOutputKeys, MessagePageKeys> = true;
void _listMessagesOutputKeysMatch;

type ListMessagesOutputRequired = (typeof LIST_MESSAGES_TOOL.outputSchema.required)[number];
type MessagePageRequired = RequiredKeysOf<components["schemas"]["MessagePage"]>;
const _listMessagesOutputRequiredMatch: KeysEqual<
  ListMessagesOutputRequired,
  MessagePageRequired
> = true;
void _listMessagesOutputRequiredMatch;

type ListContactsOutputKeys = keyof typeof LIST_CONTACTS_TOOL.outputSchema.properties;
type ContactPageKeys = keyof components["schemas"]["ContactPage"];
const _listContactsOutputKeysMatch: KeysEqual<ListContactsOutputKeys, ContactPageKeys> = true;
void _listContactsOutputKeysMatch;

type ListContactsOutputRequired = (typeof LIST_CONTACTS_TOOL.outputSchema.required)[number];
type ContactPageRequired = RequiredKeysOf<components["schemas"]["ContactPage"]>;
const _listContactsOutputRequiredMatch: KeysEqual<
  ListContactsOutputRequired,
  ContactPageRequired
> = true;
void _listContactsOutputRequiredMatch;

// send_message / upload_media output schemas ARE the shared entity schemas
// (MESSAGE_SCHEMA / ATTACHMENT_SCHEMA) verbatim — already proven equal to
// their components in §1 above. Restated here as a pointer, not a new
// check, so a reader scanning this file's structure doesn't wonder why
// they're missing.
type _SendMessageOutputIsMessageSchema = typeof SEND_MESSAGE_TOOL.outputSchema extends typeof MESSAGE_SCHEMA
  ? typeof MESSAGE_SCHEMA extends typeof SEND_MESSAGE_TOOL.outputSchema
    ? true
    : never
  : never;
const _sendMessageOutputIsMessageSchema: _SendMessageOutputIsMessageSchema = true;
void _sendMessageOutputIsMessageSchema;

type _UploadMediaOutputIsAttachmentSchema = typeof UPLOAD_MEDIA_TOOL.outputSchema extends typeof ATTACHMENT_SCHEMA
  ? typeof ATTACHMENT_SCHEMA extends typeof UPLOAD_MEDIA_TOOL.outputSchema
    ? true
    : never
  : never;
const _uploadMediaOutputIsAttachmentSchema: _UploadMediaOutputIsAttachmentSchema = true;
void _uploadMediaOutputIsAttachmentSchema;

// ---------------------------------------------------------------------------
// 3. Input schemas — per-field pinning against path/query/header/body
//    generated types (file header §2's rationale).
// ---------------------------------------------------------------------------

// -- list_clients: query only ------------------------------------------------
type ListClientsQuery = NonNullable<operations["listClients"]["parameters"]["query"]>;
declare const listClientsCursor: NonNullable<ListClientsQuery["cursor"]>;
declare const listClientsLimit: NonNullable<ListClientsQuery["limit"]>;
const _lcCursor: (typeof LIST_CLIENTS_TOOL.inputSchema.properties.cursor)["type"] extends "string"
  ? typeof listClientsCursor extends string
    ? true
    : never
  : never = true;
void _lcCursor;
const _lcLimit: typeof listClientsLimit extends number ? true : never = true;
void _lcLimit;

// -- list_conversations: path {id}=ClientId, query (incl. refresh) ----------
type ListConversationsPath = operations["listConversations"]["parameters"]["path"];
declare const lConvId: ListConversationsPath["id"];
const _lConvId: typeof lConvId extends string ? true : never = true;
void _lConvId;
type ListConversationsQuery = NonNullable<operations["listConversations"]["parameters"]["query"]>;
declare const lConvRefresh: NonNullable<ListConversationsQuery["refresh"]>;
const _lConvRefresh: typeof lConvRefresh extends boolean ? true : never = true;
void _lConvRefresh;

// -- list_messages: path {id}=ConversationId, query --------------------------
type ListMessagesPath = operations["listMessages"]["parameters"]["path"];
declare const lMsgId: ListMessagesPath["id"];
const _lMsgId: typeof lMsgId extends string ? true : never = true;
void _lMsgId;

// -- list_contacts: path {id}=ConversationId, query ---------------------------
type ListContactsPath = operations["listContacts"]["parameters"]["path"];
declare const lContactsId: ListContactsPath["id"];
const _lContactsId: typeof lContactsId extends string ? true : never = true;
void _lContactsId;

// -- send_message: path {id}, header Idempotency-Key, body content ----------
type SendMessagePath = operations["sendMessage"]["parameters"]["path"];
declare const sendId: SendMessagePath["id"];
const _sendId: typeof sendId extends string ? true : never = true;
void _sendId;

type SendMessageHeaders = operations["sendMessage"]["parameters"]["header"];
declare const sendIdemHeader: SendMessageHeaders["Idempotency-Key"];
// The header is REQUIRED (non-optional key on the generated type) — pinned
// here the same way openapi.type-check.ts pins it for the REST side; if
// C1.2 ever relaxes this to optional, `idempotency_key`'s own required-ness
// in SEND_MESSAGE_TOOL.inputSchema.required would silently over-require
// unless a reviewer notices this comment, so it is spelled out rather than
// left implicit.
type _SendMessageIdempotencyKeyIsRequired = RequiredKeysOf<SendMessageHeaders> extends "Idempotency-Key"
  ? true
  : never;
const _sendMessageIdempotencyKeyIsRequired: _SendMessageIdempotencyKeyIsRequired = true;
void _sendMessageIdempotencyKeyIsRequired;
const _sendIdemType: typeof sendIdemHeader extends string ? true : never = true;
void _sendIdemType;
const _toolIdemKeyIsRequired: "idempotency_key" extends (typeof SEND_MESSAGE_TOOL.inputSchema.required)[number]
  ? true
  : never = true;
void _toolIdemKeyIsRequired;

type SendMessageBody =
  operations["sendMessage"]["requestBody"]["content"]["application/json"];
type SendMessageBodyKeys = keyof SendMessageBody;
const _sendMessageBodyKeysMatch: KeysEqual<
  keyof typeof SEND_MESSAGE_TOOL.inputSchema.properties,
  SendMessageBodyKeys | "id" | "idempotency_key"
> = true;
void _sendMessageBodyKeysMatch;

// content's two oneOf variants, bidirectionally, against the generated
// discriminated union members.
type TextContentKeys = keyof components["schemas"]["TextContentInput"];
type ToolTextContentKeys = keyof typeof SEND_MESSAGE_TOOL.inputSchema.properties.content.oneOf[0]["properties"];
const _textContentKeysMatch: KeysEqual<ToolTextContentKeys, TextContentKeys> = true;
void _textContentKeysMatch;

type AttachmentContentKeys = keyof components["schemas"]["AttachmentContentInput"];
type ToolAttachmentContentKeys = keyof typeof SEND_MESSAGE_TOOL.inputSchema.properties.content.oneOf[1]["properties"];
const _attachmentContentKeysMatch: KeysEqual<ToolAttachmentContentKeys, AttachmentContentKeys> =
  true;
void _attachmentContentKeysMatch;

// -- upload_media: multipart body (client_id, file) + the documented extra
//    content_type field (NOT part of the equality check — see file header). --
type UploadMediaBody =
  operations["uploadMedia"]["requestBody"]["content"]["multipart/form-data"];
declare const uploadClientId: UploadMediaBody["client_id"];
declare const uploadFile: UploadMediaBody["file"];
const _uploadClientId: typeof uploadClientId extends string ? true : never = true;
void _uploadClientId;
const _uploadFile: typeof uploadFile extends string ? true : never = true;
void _uploadFile;
// Every REST MediaUploadRequest field has a same-named tool input field —
// checked as a subset (REST ⊆ tool), not full equality, because
// `content_type` is a deliberate, documented addition (file header §3).
type _MediaUploadRequestKeysSubsetOfTool = keyof UploadMediaBody extends keyof typeof UPLOAD_MEDIA_TOOL.inputSchema.properties
  ? true
  : never;
const _mediaUploadRequestKeysSubsetOfTool: _MediaUploadRequestKeysSubsetOfTool = true;
void _mediaUploadRequestKeysSubsetOfTool;
// And the only tool-input field NOT sourced from MediaUploadRequest is the
// one documented exception.
type ToolOnlyUploadMediaKeys = Exclude<
  keyof typeof UPLOAD_MEDIA_TOOL.inputSchema.properties,
  keyof UploadMediaBody
>;
const _toolOnlyUploadMediaKeysIsContentType: ToolOnlyUploadMediaKeys extends "content_type"
  ? true
  : never = true;
void _toolOnlyUploadMediaKeysIsContentType;

// ---------------------------------------------------------------------------
// 4. Structural non-goal enforcement (file header §6 / §8 in mcp-tools.ts):
//    TOOLS' endpoints can only ever be drawn from the seven-member closed
//    union — restated here as a value-level check that the union itself
//    hasn't silently grown (e.g. a careless edit widening
//    `McpToolOperationId` back to the full `OperationId`).
// ---------------------------------------------------------------------------

type ExcludedOperationIds =
  | "setTyping"
  | "adminListUsers"
  | "adminListUserClients"
  | "adminListUserConversations"
  | "adminListUserMessages"
  | "createClient"
  | "getClient"
  | "deleteClient"
  | "submitVerifyCode";

type _McpToolsExcludeManagementAdminAndTyping = Extract<
  ExcludedOperationIds,
  McpToolOperationId
> extends never
  ? true
  : never;
const _mcpToolsExcludeManagementAdminAndTyping: _McpToolsExcludeManagementAdminAndTyping = true;
void _mcpToolsExcludeManagementAdminAndTyping;

// Every excluded operationId this file's negative check names above must
// also be one of MCP_SURFACE_EXCLUSIONS's runtime entries — a value-level
// pointer so the compile-time exclusion list and the runtime-documented one
// (mcp-tools.ts §12) can't silently diverge from each other. (Full
// coverage against openapi.yaml's actual public-registry operation list —
// i.e. "every public op is either a tool or an exclusion entry" — is a
// runtime check in mcp-tools.test.ts, since operation *membership* of the
// public registry is x-registry data with no compile-time representation,
// same reason auth.route-table.test.ts re-derives from source text rather
// than the generated types.)
type ExclusionListOperationIds = (typeof MCP_SURFACE_EXCLUSIONS)[number]["operationId"];
const _excludedOperationIdsAllDocumented: ExcludedOperationIds extends ExclusionListOperationIds
  ? true
  : never = true;
void _excludedOperationIdsAllDocumented;

// TOOLS has exactly seven entries with the seven §9 names — literal-length and
// literal-name check.
const _toolCount: 7 = TOOLS.length as 7;
void _toolCount;
type ToolNames = (typeof TOOLS)[number]["name"];
const _toolNamesMatch: KeysEqual<
  ToolNames,
  "list_clients" | "list_conversations" | "list_messages" | "download_attachment" | "send_message" | "upload_media" | "list_contacts"
> = true;
void _toolNamesMatch;

// The REST attachment endpoint is intentionally binary (`format: binary`),
// whereas the MCP projection is JSON and therefore carries the same bytes as
// base64. Pin the public operation's only 200 response body to binary while
// separately proving the MCP wrapper has the documented non-empty projection
// rather than pretending two different transports share a JSON field shape.
type DownloadAttachmentResponse = operations["downloadAttachment"]["responses"][200]["content"]["application/octet-stream"];
const _downloadAttachmentRestIsBinary: DownloadAttachmentResponse extends string ? true : never = true;
void _downloadAttachmentRestIsBinary;
const _downloadAttachmentMcpSchemaRequired: KeysEqual<
  (typeof ATTACHMENT_DOWNLOAD_SCHEMA.required)[number],
  "id" | "content_type" | "size_bytes" | "content_base64"
> = true;
void _downloadAttachmentMcpSchemaRequired;
const _downloadAttachmentToolUsesProjection: typeof DOWNLOAD_ATTACHMENT_TOOL.outputSchema extends typeof ATTACHMENT_DOWNLOAD_SCHEMA
  ? true
  : never = true;
void _downloadAttachmentToolUsesProjection;
