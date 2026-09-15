/**
 * Chat Gateway — C1.2 generated-client compile check
 *
 * Checked by `tsc --noEmit` only — deliberately not a `*.test.ts`, so vitest
 * never loads it (same convention as adapter.type-check.ts).
 *
 * C1.2's "Done when" requires that **a generated typed client compiles**
 * against contracts/openapi.yaml. `openapi-typescript` emitting a file is
 * not that proof — it emits something for almost any input. This file is the
 * proof: it consumes the generated `openapi-types.ts` the way a real client
 * would (operation request/response types, path params, required headers,
 * error envelopes) and, more importantly, cross-checks the generated types
 * against the *other* Phase 1 contracts they have to agree with:
 *
 *   - the SSE payload type must accept every member of C1.5b's
 *     `PairingEvent` union, and vice versa — if either side gains, loses, or
 *     renames a field, one of the two assignments below stops compiling;
 *   - the send request body must be constructible from C1.3's
 *     `OutboundContent` shapes;
 *   - entity field names/types must match contracts/schema.sql's columns
 *     (spot-checked structurally on the columns most likely to drift:
 *     epoch-ms integers, the 0/1-boolean column, and the nullable ones).
 *
 * Regenerate with:
 *   npm run openapi:types      (openapi-typescript openapi.yaml -o openapi-types.ts)
 */

import type { components, operations, paths } from "./openapi-types.js";
import type { PairingEvent } from "./pairing-events.js";
import type { OutboundContent } from "./adapter.js";

// ---------------------------------------------------------------------------
// 1. The three registries are all reachable through the generated paths type.
//    (Registry membership itself is carried by `x-registry` on each
//    operation — an extension, so it is not in the generated types; these
//    are the representative routes from each registry.)
// ---------------------------------------------------------------------------

type PublicRoute = paths["/v1/conversations/{id}/messages"];
type AuthRoute = paths["/token"];
type StreamingRoute = paths["/v1/clients/{id}/pairing/events"];

declare const publicRoute: PublicRoute;
declare const authRoute: AuthRoute;
declare const streamingRoute: StreamingRoute;
void publicRoute.get;
void publicRoute.post;
void authRoute.post;
void streamingRoute.get;

// The typing route added by C1.2's DEVIATION exists and is a POST.
type TypingRoute = paths["/v1/conversations/{id}/typing"];
declare const typingRoute: TypingRoute;
void typingRoute.post;

// ---------------------------------------------------------------------------
// 2. Send: required Idempotency-Key header, and a body built from C1.3's
//    OutboundContent variants.
// ---------------------------------------------------------------------------

type SendOp = operations["sendMessage"];
type SendHeaders = SendOp["parameters"]["header"];
type SendBody = SendOp["requestBody"]["content"]["application/json"];
type SendAccepted = SendOp["responses"]["202"]["content"]["application/json"];

// `Idempotency-Key` is required, not optional: this assignment fails if the
// header is ever relaxed to optional in the YAML (§5/§6/§10 — a retry
// without the caller's own key cannot be deduplicated).
declare const sendHeaders: SendHeaders;
const idempotencyKey: string = sendHeaders["Idempotency-Key"];
void idempotencyKey;

const textSend: SendBody = { content: { type: "text", text: "hello" } };
const mediaSend: SendBody = {
  content: {
    type: "image",
    attachment_id: "0f9a5b3e-0000-4000-8000-000000000000",
    caption: "sent as a separate text message on WeChat (§6)",
  },
};
void textSend;
void mediaSend;

// The wire body is derived from, but not identical to, the adapter's
// OutboundContent (the wire carries `attachment_id`; the adapter carries a
// resolved AttachmentRef). This keeps both directions of that mapping
// honest: the text variant must be structurally shared.
declare const outbound: Extract<OutboundContent, { type: "text" }>;
const textFromAdapter: SendBody["content"] = {
  type: "text",
  text: outbound.text,
};
void textFromAdapter;

// A send is accepted-and-queued (§10), never "sent" synchronously.
declare const accepted: SendAccepted;
const queued: "queued" | "sent" | "delivered" | "failed" = accepted.status;
void queued;

// ---------------------------------------------------------------------------
// 3. SSE payloads are C1.5b's union, both directions.
// ---------------------------------------------------------------------------

type WirePairingEvent = components["schemas"]["PairingEvent"];

declare const fromContract: PairingEvent;
declare const fromWire: WirePairingEvent;

// Every C1.5b event must be representable on the wire...
const wireAcceptsContract: WirePairingEvent = fromContract;
// ...and every wire event must be a valid C1.5b event. Together these pin
// the two definitions to each other structurally, so neither can drift.
const contractAcceptsWire: PairingEvent = fromWire;
void wireAcceptsContract;
void contractAcceptsWire;

// The refresh ladder's cap is part of the type, not just prose (≤3 per §11).
declare const refreshing: components["schemas"]["PairingEventQrRefreshing"];
const attempt: 1 | 2 | 3 = refreshing.attempt;
void attempt;

// ---------------------------------------------------------------------------
// 4. Entity schemas vs. contracts/schema.sql columns (spot checks on the
//    fields most likely to drift).
// ---------------------------------------------------------------------------

declare const client: components["schemas"]["Client"];
declare const message: components["schemas"]["Message"];
declare const attachment: components["schemas"]["Attachment"];
declare const user: components["schemas"]["User"];

// users.is_admin is INTEGER 0/1 in D1 but boolean on the wire.
const isAdmin: boolean = user.is_admin;
// Timestamps are epoch-ms integers everywhere, never RFC 3339 strings.
const createdAt: number = client.created_at;
// §13's health triple is nullable until the first poll / first failure.
const lastPoll: number | null | undefined = client.last_successful_poll_at;
const failures: number = client.consecutive_failures;
// messages.idempotency_key is NULL on every inbound row.
const key: string | null | undefined = message.idempotency_key;
// messages.body is NULL for attachment messages.
const body: string | null | undefined = message.body;
// Attachment storage keys are private; a display filename may be absent.
const fileName: string | null = attachment.file_name;
void isAdmin;
void createdAt;
void lastPoll;
void failures;
void key;
void body;
void fileName;

// Credential material has no wire representation at all (§12). Each of
// these fails to compile *because the property does not exist*; if a future
// edit adds one, the unused-@ts-expect-error diagnostic turns this file red.
// @ts-expect-error — clients.credential_blob is never serialized (§12).
void client.credential_blob;
// @ts-expect-error — clients.key_id is never serialized (§12).
void client.key_id;
// @ts-expect-error — clients.get_updates_buf is internal poll state.
void client.get_updates_buf;
// @ts-expect-error — clients.base_url is internal transport state.
void client.base_url;
// @ts-expect-error — attachments.platform_ref_blob is encrypted at rest and never returned (§12).
void attachment.platform_ref_blob;

// ---------------------------------------------------------------------------
// 5. Errors: one envelope, one closed code enum (C1.4 must adopt it).
// ---------------------------------------------------------------------------

declare const err: components["schemas"]["Error"];
const code: components["schemas"]["ErrorCode"] = err.error.code;
void code;

// The two codes C1.4 names explicitly must exist under exactly these names.
const capabilityUnsupported: components["schemas"]["ErrorCode"] =
  "capability_unsupported";
const cannotOriginate: components["schemas"]["ErrorCode"] =
  "conversation_origination_unsupported";
void capabilityUnsupported;
void cannotOriginate;

// The OAuth registry keeps RFC 6749's error shape, not this envelope —
// OAuth client libraries parse the RFC shape.
type TokenError = operations["token"]["responses"]["400"]["content"]["application/json"];
declare const tokenErr: TokenError;
const oauthErrorCode: string = tokenErr.error;
void oauthErrorCode;

// ---------------------------------------------------------------------------
// 6. Pagination is uniform and cursor-based across every list route.
// ---------------------------------------------------------------------------

type MessagePage =
  operations["listMessages"]["responses"]["200"]["content"]["application/json"];
declare const page: MessagePage;
const nextCursor: string | null | undefined = page.next_cursor;
const hasMore: boolean = page.has_more;
// The flag that distinguishes "conversation starts here" from "our cache
// starts here" for a `capabilities.history: false` adapter (§6).
const historyComplete: boolean = page.history_complete;
void nextCursor;
void hasMore;
void historyComplete;

// A minimal, realistic typed-client signature over the generated types —
// the actual "a generated client compiles" shape, not just field poking.
declare function typedFetch<P extends keyof paths>(
  path: P,
  init: { method: string; headers?: Record<string, string>; body?: unknown },
): Promise<unknown>;

void typedFetch("/v1/conversations/{id}/messages", {
  method: "POST",
  headers: { "Idempotency-Key": "01JB0000000000000000000000" },
  body: textSend,
});
