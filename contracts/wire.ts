/**
 * Chat Gateway — internal wire contracts (C1.5)
 * Status: DRAFT, pending FINAL review per plan §4 / docs/contracts/README.md.
 * Implements: design-spec.md §4 (Worker ↔ client-session DO), §10 (Queues),
 * §11 (pairing / reauth notification), §13 (per-client health).
 *
 * Three surfaces live in this file, all of them *internal* (none of them is
 * the public REST/MCP surface — that is C1.2/C1.6):
 *
 *   1. Worker → Durable Object RPC          — §4
 *   2. Queue envelopes (inbound + outbound + DLQ) — §10
 *   3. Webhook payloads + HMAC signing      — §10, §11
 *
 * DEFECT THIS FILE EXISTS TO CLOSE (plan C1.5, "v1 put these on the DO with
 * nothing saying how they reached the adapter"): the v1 plan listed
 * `submitVerifyCode`/`subscribePairing` as DO RPC methods without stating
 * how either one reaches the adapter's live `PairingSession` (C1.3). §4 of
 * this file states that connection in *types and executable reference
 * forwarders*, not prose — see `PairingSessionRegistry`,
 * `forwardSubmitVerifyCode`, `forwardSubscribePairing`, and the
 * compile-checked `PAIRING_RPC_FORWARDING` witness. T5.2's L1 test
 * ("`submitVerifyCode` arriving over the C1.5 DO RPC reaches the adapter's
 * live `PairingSession`") is the production-side assertion of the same
 * property; `wire.rpc-forwarding.test.ts` is this contract's own.
 *
 * Not in scope here: the pairing event union itself (C1.5b,
 * `pairing-events.ts`) and the error taxonomy surfaced to API callers (that
 * enum landed with C1.2 as `components.schemas.ErrorCode`; C1.4 owns it from
 * there). This file defines a small internal error set for the RPC/queue
 * seams and maps it onto C1.2's enum by compilation — see `WireErrorCode`
 * and `WIRE_TO_API_ERROR_CODE`.
 */

import type {
  ClientStatus,
  ClientStatusState,
  Contact,
  ConversationType,
  MessageContent,
  OutboundContent,
  PairingSession,
  Platform,
} from "./adapter.js";
import type { PairingEvent } from "./pairing-events.js";
import type { components as OpenApiComponents } from "./openapi-types.js";

/**
 * Schema version stamped on every queue envelope and webhook body. Bumped
 * only for a *breaking* change to a shape in this file (a removed field, a
 * narrowed type, a changed meaning). Additive optional fields do NOT bump
 * it — every consumer in this system is required to ignore unknown fields
 * (see `WIRE_FORWARD_COMPAT`).
 */
export const WIRE_VERSION = 1 as const;
export type WireVersion = typeof WIRE_VERSION;

/**
 * Forward-compatibility rule, stated once and referenced from each surface:
 * a consumer MUST ignore fields it does not recognise, and MUST reject an
 * envelope/body whose `v` is greater than the version it was built against
 * (routing it to the DLQ as `unsupported_version` rather than guessing).
 * A lower `v` than the consumer's own must still be accepted for as long as
 * a producer at that version can still be in flight — in practice one
 * deploy window, since queue backlogs are the only place old envelopes
 * survive.
 */
export const WIRE_FORWARD_COMPAT =
  "ignore-unknown-fields; reject-higher-major-to-dlq; accept-lower" as const;

// ============================================================================
// Shared error shape
// ============================================================================

/**
 * Internal error codes carried across the RPC and queue seams.
 *
 * These are NOT the API-facing error taxonomy. That enum lives in C1.2's
 * `components.schemas.ErrorCode` (which C1.4 is required to adopt verbatim
 * or amend), and every code here maps onto exactly one of its members —
 * see `WIRE_TO_API_ERROR_CODE`, which is a `Record` over this union typed
 * against the *generated* C1.2 types, so the mapping is total and valid by
 * compilation rather than by review.
 *
 * The set is deliberately small: an internal seam that needs 40 codes is a
 * seam whose failure modes have not been thought about.
 */
export type WireErrorCode =
  /** The client exists but is not in a state where this call is meaningful
   *  — e.g. `send` to a client still in `pairing`. Deliberately does NOT
   *  cover `needs_reauth`, which is its own code below because §11 and C1.2
   *  both treat it distinctly (fail fast, with a cooldown the caller is
   *  told about). */
  | "client_wrong_state"
  /** design-spec §11: queued outbound sends during the one-hour reauth
   *  cooldown "should fail fast with a clear error rather than silently
   *  holding for the cooldown period". This is that error. */
  | "client_needs_reauth"
  /** No such client for this DO id, or the DO has no rehydratable state. */
  | "client_not_found"
  /** `submitVerifyCode`/`subscribePairing` named a pairing session this DO
   *  does not currently hold (expired, aborted, superseded, or the DO was
   *  evicted mid-pairing — see `PairingSessionRegistry`). */
  | "pairing_session_not_found"
  /** The live `PairingSession` rejected the submission because no
   *  verify-code step is pending (C1.3: "calling this when no verify-code
   *  step is pending is a programmer error"). */
  | "pairing_not_awaiting_verify_code"
  /** The adapter declares this capability false (C1.3 `capabilities`) —
   *  becomes C1.4's 501 at the API edge, never a silent no-op. */
  | "capability_unsupported"
  /** The platform rejected the call; `detail` carries a redacted reason. */
  | "platform_rejected"
  /** Transport to the platform failed outright. Retryable. */
  | "platform_unreachable"
  /** Envelope/args failed validation. Never retryable — this is the poison
   *  path (see `DeadLetterEnvelope`). */
  | "malformed"
  /** `v` higher than this consumer understands (see `WIRE_FORWARD_COMPAT`). */
  | "unsupported_version"
  /** Persisting to D1/R2 failed for a reason that is not a constraint
   *  violation. Retryable. */
  | "persistence_failed"
  /** T6.3: the owning client's durable outbound-send ceiling was reached. */
  | "rate_limited";

/**
 * C1.2's machine-readable API error enum, imported from the generated types
 * rather than restated — restating it is how two contracts drift.
 */
export type ApiErrorCode = OpenApiComponents["schemas"]["ErrorCode"];

/**
 * The internal → API error mapping, total over `WireErrorCode` by virtue of
 * being a `Record` and valid over C1.2's enum by virtue of `ApiErrorCode`.
 * If C1.2's enum changes, this file stops compiling — which is the point.
 *
 * Two mappings a reviewer should look at rather than skim:
 *  - Both pairing codes collapse to `no_pairing_in_progress`. From the API
 *    caller's side there is no useful difference between "that pairing
 *    attempt is gone" and "that attempt isn't waiting for a code"; the
 *    distinction matters only in logs, which keep the `WireErrorCode`.
 *  - `platform_rejected` / `platform_unreachable` / `unsupported_version` /
 *    `persistence_failed` all become `internal_error`, because C1.2's enum
 *    has no platform-fault member. That is deliberate: a WeChat-side failure
 *    is not the API caller's fault and not actionable by them, and inventing
 *    a `platform_error` code would leak platform-specific failure modes into
 *    a platform-agnostic public contract (§2/§6). The operator-facing
 *    detail goes to §13 structured logs and `clients.last_error_code`, not
 *    to the caller.
 *
 * Note what has no counterpart here: C1.2's `idempotency_key_required` and
 * `idempotency_key_conflict`. Both are decided at the API edge (T4.3) before
 * any RPC happens — a send with no key never reaches the DO — so they are
 * correctly absent from an internal-seam enum.
 */
export const WIRE_TO_API_ERROR_CODE: Record<WireErrorCode, ApiErrorCode> = {
  client_wrong_state: "invalid_request",
  client_needs_reauth: "client_needs_reauth",
  client_not_found: "not_found",
  pairing_session_not_found: "no_pairing_in_progress",
  pairing_not_awaiting_verify_code: "no_pairing_in_progress",
  capability_unsupported: "capability_unsupported",
  platform_rejected: "internal_error",
  platform_unreachable: "internal_error",
  malformed: "invalid_request",
  unsupported_version: "internal_error",
  persistence_failed: "internal_error",
  rate_limited: "rate_limited",
};

export interface WireError {
  code: WireErrorCode;
  /**
   * Human-readable detail. MUST have passed through the §12 redaction
   * module before being placed here — this value crosses the DO boundary,
   * lands in logs, and (for some codes) reaches an API response. Never
   * credential material, never a raw platform response body.
   */
  detail?: string;
  /** Optional adapter-supplied summary safe for the owning user's Message
   * history. Never derived by parsing the diagnostic `detail` in core. */
  publicDetail?: string;
  /** T6.3: exact wait until the owning DO's next available send permit.
   * Rendered as `Retry-After` at the REST edge; queue consumers retain the
   * message for retry rather than treating rate limiting as a poison error. */
  retryAfterMs?: number;
  /**
   * Whether the caller/queue should retry. Advisory but authoritative for
   * the queue consumer: `retryable: false` means `retry()` is wrong and the
   * message goes straight to the DLQ (design-spec §10's "poisoned message"
   * case, T3.4's second assertion).
   */
  retryable: boolean;
}

/**
 * Every RPC returns this rather than throwing for *expected* failures.
 * Rationale: Cloudflare Workers RPC propagates a thrown error's message
 * across the boundary but not its type, so a thrown error is an untyped
 * string at the call site — unusable for the API Worker's branch-per-error
 * logic (C1.4). Thrown exceptions across this seam therefore mean only
 * "bug or infrastructure failure", and the API Worker maps them to a single
 * 500. Anything the API Worker is expected to *handle* is an `ok: false`
 * result.
 */
export type RpcResult<T> = ({ ok: true } & T) | { ok: false; error: WireError };

// ============================================================================
// 1. Worker → Durable Object RPC (design-spec §4)
// ============================================================================

/**
 * INVARIANT — credential material never crosses this seam, in either
 * direction. Note what `ConnectArgs` does *not* contain: no `EncryptedBlob`,
 * no key id, no bot token. design-spec §12 requires decrypt capability to be
 * scoped to the owning client's DO rather than the general API Worker; if
 * the Worker had to pass the blob in to `connectClient()`, the Worker would
 * need read access to it and that scoping would be fiction. The DO loads its
 * own row from D1 (or its own storage) and decrypts internally. T4.2's "no
 * credential material in any response field" test is the API-side half of
 * the same rule; this seam is the other half.
 *
 * **Correction (T3.2, found implementing `ClientSessionDO`):** this RPC was
 * originally named `connect` on `ClientSessionRpc`, matching `ConnectArgs`/
 * `ConnectOk`'s own naming. `@cloudflare/workers-types`' `DurableObject` base
 * class reserves `connect?(socket: Socket): void | Promise<void>` for the
 * TCP Sockets API — an unrelated, incompatible lifecycle hook every DO
 * subclass inherits. A class implementing `ClientSessionRpc` while extending
 * `DurableObject` cannot declare a `connect` member with `ConnectArgs`'
 * signature; `tsc` rejects the override outright (confirmed empirically, not
 * assumed). Renamed the RPC method to `connectClient` below — `ConnectArgs`/
 * `ConnectOk`/`ConnectOptions`-shaped type names are unaffected, only the
 * `ClientSessionRpc` member and its forwarding tie-in change.
 */
export interface ConnectArgs {
  /** Gateway `clients.id`. Redundant with the DO's own identity (the DO is
   *  addressed by `idFromName(clientId)` per T4.1) and carried anyway, so a
   *  misrouted call is caught rather than silently operating on the wrong
   *  client's state. */
  clientId: string;
  /**
   * Why the Worker is asking. Not cosmetic: `rehydrate` (DO reincarnated
   * after eviction, plan §4.1) must not be treated as a user-visible
   * reconnect, and `user_request` must not silently reset the §13 failure
   * counters that an operator is watching.
   */
  reason: "user_request" | "rehydrate" | "reauth_completed" | "interest_registered";
}

export interface ConnectOk {
  status: ClientStatus;
  /** DO incarnation counter (S0.3 relies on this; plan T3.2 "constructor
   *  rehydration including the incarnation counter"). Lets a caller and the
   *  L2 harness distinguish "reconnected" from "never dropped". */
  incarnation: number;
}

export interface DisconnectArgs {
  clientId: string;
  /** `user_removed` is terminal (the client row goes to `disconnected` and
   *  the alarm is cancelled); `idle` is the §4.2 cost ladder shutting a
   *  demand-scaled client down and is expected to be followed by a later
   *  `connectClient({ reason: "interest_registered" })`. */
  reason: "user_removed" | "idle" | "shutdown";
}

export type DisconnectOk = { status: ClientStatus };

/**
 * A send request handed to the DO. The DO is the single writer that
 * serialises sends per client (design-spec §4), so this RPC is the only way
 * a send reaches a platform.
 *
 * `idempotencyKey` is REQUIRED here, not optional, and is the same value
 * that (a) the API caller supplied as `Idempotency-Key` (T4.3 makes a
 * missing one a 428 — openapi.yaml's `IdempotencyKey` param: "Absent ⇒ 428,
 * not a server-generated substitute"; corrected 2026-08-19 from an earlier
 * "400" here, which never matched the contract), (b) lands in
 * `messages.idempotency_key` (C1.1), (c) rides the outbound queue envelope
 * through every retry (`OutboundSendEnvelope`), and (d) becomes the primary
 * WeChat wire-level `WeixinMessageEnvelope.client_id`
 * (adapter-wechat-transport.ts). An attachment's required separate caption
 * request deterministically derives `${idempotencyKey}:caption`; both values
 * are stable across a queue retry, so neither half can be duplicated.
 */
export interface SendArgs {
  clientId: string;
  /** Gateway `conversations.id`. The DO resolves this to the platform's
   *  `external_id` + current `context_token` itself; the Worker never
   *  passes a context token, because the DO's stored value is the only
   *  authoritative one (design-spec §5: carried forward from the last
   *  inbound message). */
  conversationId: string;
  content: OutboundContent;
  idempotencyKey: string;
}

export interface SendOk {
  /** `messages.id` of the row the send was recorded against — the same row
   *  a replayed `idempotencyKey` returns (T4.3: "a repeated POST with the
   *  same Idempotency-Key returns the original receipt and produces exactly
   *  one adapter sendMessage"). */
  messageId: string;
  /** Platform message id, when the platform returned one (C1.3
   *  `MessageReceipt.externalId` — absent is not an error). */
  externalId?: string;
  sentAt: number;
  /** True when this call matched an existing `idempotencyKey` and no new
   *  platform send happened. The API layer needs this to distinguish
   *  "accepted" from "replayed" without a second query. */
  deduplicated: boolean;
  /** Set when the DO enqueued the send for the outbound queue rather than
   *  completing it inline (design-spec §10 decouples "API accepted" from
   *  "platform delivered"). When true, `externalId` is absent and the
   *  message row is `status: 'queued'`. */
  queued: boolean;
}

export interface SetTypingArgs {
  clientId: string;
  conversationId: string;
  on: boolean;
}

/**
 * **Correction (T3.2, found implementing `ClientSessionDO`):** was
 * `Record<string, never>`. That type is unsatisfiable inside `RpcResult<T>`
 * — `({ ok: true } & T)` requires `ok`'s value (`true`) to also conform to
 * `T`'s index signature, and `Record<string, never>`'s signature demands
 * every string-keyed value be `never`; `true` is not `never`. No object
 * literal can ever satisfy `RpcResult<SetTypingOk>`'s success branch,
 * confirmed empirically (`tsc` rejects `{ ok: true } satisfies
 * RpcResult<SetTypingOk>`) — not caught by C1.4/C1.5's FINAL review because
 * nothing in Phase 1 ever constructed a real value of this type, only used
 * it in type positions. `Record<never, never>` (empty key type, not empty
 * value type) is the fix: same "no extra fields" intent, no index-signature
 * conflict with `ok`.
 */
export type SetTypingOk = Record<never, never>;

/**
 * **Added (T4.3, 2026-08-19) — a real C1.5 gap found implementing
 * `POST /v1/media`, not a drift.** `openapi.yaml`'s `uploadMedia` route
 * commits to a specific implementation, verbatim in its `MediaUploadRequest.
 * client_id` field description: "the upload is performed by that client's
 * **adapter**." Reaching an adapter at all — even `MockAdapter`'s, which
 * needs no credential — requires the owning client's DO (design-spec §4:
 * "the API Worker never talks to a platform directly; it always routes
 * through the owning client's DO by ID"; `CLAUDE.md` §6: "credential decrypt
 * capability stays in the DO package, never the API Worker"). There was no
 * RPC that could carry a multipart upload's bytes there. `bytes` is an
 * `ArrayBuffer`, not a `ReadableStream` like `SubscribePairingOk.events` —
 * the API Worker handler already has to fully buffer the upload in memory to
 * enforce the 10 MiB cap (§10/§14) before it can even know whether to accept
 * the request, so there is no streaming benefit left to preserve by the time
 * this RPC is called, and a plain `ArrayBuffer` argument is the simpler,
 * better-supported shape across the RPC boundary. The DO wraps it back into
 * a `ReadableStream` (`new Response(bytes).body`) immediately before calling
 * `PlatformAdapter.uploadMedia(bytes, mime)` (C1.3) — this RPC is a thin
 * relay to that method, nothing more. R2 persistence (`{client_id}/{id}`,
 * §10) and the `attachments` row happen in the API Worker handler, same as
 * every other D1 write on this path — `env.MEDIA` is bound at the Worker
 * level (apps/api/wrangler.jsonc), not something this RPC needs to touch.
 *
 * **Superseded by T15.18:** the earlier buffering assumption above is
 * historical. Public uploads now stream to canonical private R2 first;
 * `stored:true` asks the DO to derive/read that key and validate the stream.
 * No 50 MiB ArrayBuffer crosses RPC. The old bytes variant is retained only
 * for internal callers up to 10 MiB.
 */
export type UploadMediaArgs = {
  clientId: string;
  /** Allocated by the API before the DO call so a platform upload can use a
   * stable file key and retries can recover the same encrypted reference. */
  attachmentId: string;
  /** Becomes the adapter's `mime` argument verbatim — the multipart part's
   *  own `Content-Type`, defaulting to `application/octet-stream`
   *  (openapi.yaml's `uploadMedia` description). */
  mime: string;
} & ({ stored: true; bytes?: never } | { stored?: false; bytes: ArrayBuffer });

export interface UploadMediaOk {
  /** Adapter-reported, not client-supplied — `MockAdapter.uploadMedia`'s own
   *  behavior (and C1.3's `AttachmentRef` doc comment) is to report the real
   *  byte length it actually consumed from the stream, which is what the
   *  handler persists to `attachments.size_bytes`, not a client-asserted
   *  `Content-Length`. */
  contentType: string;
  sizeBytes: number;
  /** Encrypted by the owning DO; the API persists it verbatim and never
   * receives a plaintext CDN AES key. */
  platformRefBlob?: ArrayBuffer;
  platformRefKeyId?: string;
}

/**
 * **Added (T4.4).** Redelivers one already-`queued` outbound send —
 * `OutboundSendEnvelope`'s payload, unpacked. Distinct from `send()`
 * (`SendArgs`): that RPC's job is "accept a new send", including the INSERT
 * that creates the `messages` row; this RPC's job is "attempt an existing
 * queued row again", and must never INSERT — only a guarded
 * `UPDATE ... WHERE status = 'queued'` transition on success, mirroring
 * `DEDUP_CONSTRAINTS.outbound` the same way the inbound consumer's dedup
 * mirrors `DEDUP_CONSTRAINTS.inbound`. See
 * `contracts/wire.queue-sufficiency.test.ts`'s "outbound envelope" describe
 * block — the proof this shape is sufficient, written (T3.2-era) before
 * either side of T4.4 existed.
 *
 * No `messageId` field: the guarded transition keys on
 * `(clientId, idempotencyKey)` — `UNIQUE(client_id, idempotency_key)`,
 * C1.1 — exactly like the RPC that created the row, so this RPC does not
 * need the row's own id to find it.
 *
 * The API Worker's outbound-queue consumer
 * (`apps/api/src/outbound-queue-consumer.ts`) is the only caller — never
 * the REST layer directly — because reaching the adapter at all requires
 * the owning client's DO (design-spec §4, the same invariant `uploadMedia`
 * above cites). This RPC attempts exactly once and reports the outcome; it
 * does not itself decide "give up" — the consumer owns the attempt-count
 * policy (`MAX_ATTEMPTS`), mirroring `inbound-queue-consumer.ts`'s
 * identical split of "the DO does D1/platform work, the consumer counts
 * attempts and drives the DLQ."
 */
export interface RetryOutboundSendArgs {
  clientId: string;
  conversationId: string;
  idempotencyKey: string;
  content: OutboundContent;
}

export interface RetryOutboundSendOk {
  /** False when a concurrent or earlier delivery already won the guarded
   *  `queued -> sent` transition before this call's own `UPDATE` ran —
   *  dedup, not a failure (the outbound-side counterpart of
   *  `DEDUP_IS_NOT_A_FAILURE`). The consumer acks either way. */
  delivered: boolean;
  externalId?: string;
}

/**
 * **Added (T4.4).** The consumer's "give up" action once `MAX_ATTEMPTS` is
 * exhausted or `retryOutboundSend` reported a non-retryable `WireError`
 * (`client_needs_reauth`, per §11's fail-fast rule; `malformed`, an unknown
 * `conversationId`). A guarded `UPDATE ... WHERE status = 'queued'`
 * transition to `'failed'`, same shape and same reason as
 * `RetryOutboundSendOk`'s own guard — idempotent, so a redelivered give-up
 * (this RPC succeeding once but the caller's *subsequent* DLQ write then
 * failing, forcing a retry that reaches this RPC again) is harmless. The
 * failure reason is written to the operator DLQ **before** this call, so a
 * failed DLQ write cannot leave a terminal message with no diagnostic. The
 * RPC also persists a bounded, owner-safe summary on the message for its owner to
 * inspect through REST/MCP (outbound only; inbound DLQ handling is separate).
 */
export interface MarkOutboundSendFailedArgs {
  clientId: string;
  idempotencyKey: string;
  failure: WireError;
}

export type MarkOutboundSendFailedOk = Record<never, never>;

/**
 * T3.3 — design-spec §4.2's demand-scaled cadence ladder ("hot" tier while
 * something is actually listening: an attached webhook subscriber or an
 * open MCP/REST session). This RPC is the "renew my lease" call a listener
 * makes; the DO stores only `Date.now() + ttlMs` as `interestExpiresAt` in
 * its own storage (survives eviction) and `nextPollPlan` reads it. A fresh
 * call always **overwrites** any previous expiry rather than extending or
 * summing durations — the caller is expected to re-register periodically
 * for as long as it wants hot cadence, not to front-load a long TTL.
 *
 * Deliberately not wired to any real signal source by T3.3 itself — no
 * webhook subscription or MCP session exists yet to call it. That wiring is
 * T6.2's job (plan §1's dependency register lists it explicitly: "T6.2's
 * interest wiring, insofar as it exists to control poll cadence"). Until
 * T6.2 lands, every client is interest-free and polls at the idle tier,
 * which is the correct, safe default — not a gap.
 */
export interface RegisterInterestArgs {
  clientId: string;
  /** How long this registration keeps the client in "hot" cadence before
   *  expiring, in ms, counted from now. */
  ttlMs: number;
}

export type RegisterInterestOk = Record<never, never>;

/** T6.2's durable interest source for a user's active webhook
 * subscriptions. Unlike a short-lived REST/MCP lease, an attached webhook
 * remains interested until its final subscription is removed. This internal
 * fan-out RPC is called by the subscription lifecycle service for each of
 * the user's clients; callers never choose a platform or a cadence. */
export interface SetWebhookInterestArgs {
  clientId: string;
  attached: boolean;
}

export type SetWebhookInterestOk = Record<never, never>;

/**
 * §13's per-client health, as one RPC. Field-for-field the `clients` health
 * columns from C1.1 (`last_successful_poll_at`, `consecutive_failures`,
 * `last_error_code`, `health_updated_at`) plus the `status` that §13's
 * triple names as its third member — deliberately the same shape in both
 * places so `GET /v1/clients/{id}` (T4.2) can be served either from the
 * denormalised D1 columns (cheap, possibly seconds stale) or from this RPC
 * (authoritative, costs a DO wake-up) with no field-level translation.
 *
 * The DO is the sole writer of those columns and write-through is throttled
 * — on transition and on interval, never per poll cycle (C1.1's comment,
 * T3.2's requirement). That is exactly why this RPC exists alongside the
 * columns: the columns answer "which clients are stuck?" across all clients
 * in one query, this answers "what is *this* client doing right now?".
 *
 * **Correction (T4.2, 2026-08-19):** added `capabilities`. `GET /v1/clients/
 * {id}`'s wire response (`openapi.yaml`'s `Client` schema) requires a
 * `capabilities` field, documented there as "Not a D1 column — read from
 * the adapter at request time" — there was no RPC that could actually
 * supply it: this file's own comment above already anticipated T4.2 would
 * serve `Client` from this RPC "with no field-level translation," but that
 * was written before anyone checked whether every field `Client` needs was
 * actually present here. It wasn't. Adding a second RPC for one read-only,
 * always-available-alongside-health field would duplicate this one's DO
 * wake-up for no reason; folding it in here is the minimal fix.
 */
export interface ClientHealth {
  clientId: string;
  status: ClientStatusState;
  /** §13 member 1. Null until the first successful poll ever. */
  lastSuccessfulPollAt: number | null;
  /** §13 member 2. */
  consecutiveFailures: number;
  /** Redacted platform error code (WeChat: e.g. `-14`, which is what drives
   *  `needs_reauth` per §11/§14). Null when the last cycle succeeded. */
  lastErrorCode: string | null;
  healthUpdatedAt: number | null;
  /** Next armed alarm, if any (§4.1). Null when the client is not polling —
   *  which, combined with `status`, is how an operator tells "idle by
   *  design" (§4.2 ladder) from "stuck". */
  nextPollAt: number | null;
  /** The currently effective §4.2 demand tier. Unlike `nextPollAt`, this
   * describes the policy decision itself, so operators can distinguish a
   * deliberate idle cadence from an unexpectedly quiet client. */
  pollTier: "hot" | "idle";
  incarnation: number;
  /** When `status === 'needs_reauth'`: the end of the reference client's
   *  one-hour all-calls pause (§11). Null otherwise. Present here because
   *  T6.4/T11.1 need "how long until this client tries again" and it is not
   *  derivable from the columns above. */
  reauthCooldownUntil: number | null;
  /** §6's adapter `capabilities` record, read live off the adapter this DO
   *  currently holds (never cached/persisted — a capability set is a
   *  property of the platform+adapter, not connection state, but nothing
   *  outside the DO can see it without asking). */
  capabilities: { roster: boolean; history: boolean; typing: boolean };
  /**
   * Correction (T4.2, 2026-08-19): added immediately after the `capabilities`
   * correction above, same root cause. `SubmitVerifyCodeArgs.pairingSessionId`
   * is required and MUST be the specific handle the caller means to submit
   * into ("never submit to whatever session happens to be current" — that
   * field's own doc comment) — so a REST caller has to have learned it from
   * somewhere. Nothing in `openapi.yaml` exposed it: `PairingEvent` (C1.5b)
   * carries no session id in any variant, and `Client` (createClient's own
   * 201 body) had no field for it either. This is the DO's own live
   * `this.pairingSnapshot.pairingSessionId` (`beginPairing()`'s reservation),
   * surfaced the same way `capabilities` is — null whenever there is no live
   * pairing attempt (including immediately after `confirmed`/`failed`, since
   * a terminal event clears the snapshot), so `GET /v1/clients/{id}` doubles
   * as "re-fetch the current attempt's handle" for a UI that reloaded
   * mid-pairing, not just createClient's original response.
   */
  pairingSessionId: string | null;
}

export type GetHealthOk = { health: ClientHealth };

export interface BeginPairingArgs {
  clientId: string;
  /** Echoed into the audit trail and the `qr_issued` event's provenance;
   *  the user who initiated pairing, which is not always the client's owner
   *  (an admin re-pairing on a user's behalf). */
  initiatedByUserId: string;
}

export interface BeginPairingOk {
  /**
   * The DO-scoped handle for the live `PairingSession` the adapter just
   * returned. Every subsequent pairing RPC carries it, and the DO resolves
   * it back to that same in-memory session object (see
   * `PairingSessionRegistry`). It is NOT `PairingSession.id` verbatim: the
   * adapter mints that, the DO owns the registry, and a DO eviction
   * invalidates the handle while an adapter-minted id would look
   * misleadingly still-valid.
   */
  pairingSessionId: string;
  /** Overall pairing TTL (design-spec §11: 5 minutes), as an absolute
   *  instant so the UI and the DO agree without clock-offset arithmetic. */
  expiresAt: number;
}

export interface SubmitVerifyCodeArgs {
  clientId: string;
  /** From `BeginPairingOk`. A stale handle is `pairing_session_not_found`,
   *  never "submit to whatever session happens to be current" — submitting
   *  a code into a *different* pairing attempt than the one the human is
   *  looking at is silently wrong in a way no test downstream would catch. */
  pairingSessionId: string;
  /** The code the human read out of their WeChat app (§11). */
  code: string;
}

export type SubmitVerifyCodeOk = {
  /** When the live session accepted the submission. The *outcome* does not
   *  come back here — per C1.3, `submitVerifyCode` resolving says only that
   *  the code was submitted; success or a fresh `verify_code_required`
   *  arrives on the event stream. A caller treating this `ok: true` as
   *  "pairing succeeded" is misreading the contract. */
  acceptedAt: number;
};

export interface SubscribePairingArgs {
  clientId: string;
  pairingSessionId: string;
}

export interface SubscribePairingOk {
  /**
   * The current pairing state as a single event, sent before any live event
   * (C1.5b's `PAIRING_SSE_RESUME_SEMANTICS`: "state-snapshot-on-reconnect,
   * no byte-offset resume"). A reconnecting UI gets one of these and then
   * joins the live stream — there is no replay of history.
   */
  snapshot: PairingEvent;
  /**
   * The live event stream, as a `ReadableStream` of NDJSON: one UTF-8
   * `JSON.stringify(PairingEvent)` per line, `\n`-terminated. Concretely a
   * stream and not an `AsyncIterable<PairingEvent>` because a
   * `ReadableStream` is what Workers RPC can actually return across the
   * DO boundary; the async-iterable shape lives on the adapter side of the
   * forwarder (`forwardSubscribePairing`), which is where C1.3's
   * `PairingSession.events` is consumed.
   *
   * `GET /v1/clients/{id}/pairing/events` (C1.2, `x-registry: streaming`)
   * re-frames these lines as SSE: `data:` is the line's JSON **verbatim**,
   * and `event:` is that same JSON's own `type` value — the only field the
   * route reads. It reinterprets nothing else, so the JSON on the SSE wire
   * is byte-identical to the JSON on this stream and the union the UI parses
   * is exactly C1.5b's, with no intermediate mapping to drift. C1.2 emits no
   * `id:` field, matching C1.5b's no-`Last-Event-ID` resume model.
   *
   * Closes after `confirmed`/`failed` or at the pairing TTL, whichever is
   * first (C1.5b's close conditions — a cost control per §4.2, not just UX).
   */
  events: ReadableStream<Uint8Array>;
}

/** Line framing for `SubscribePairingOk.events`. Stated as a constant so
 *  producer and consumer cannot disagree about it in comments only. */
export const PAIRING_STREAM_FRAMING = "ndjson-utf8-lf" as const;

/**
 * The Worker's view of a client-session Durable Object stub (design-spec
 * §4: "the API Worker never talks to a platform directly; it always routes
 * through the owning client's DO by ID"). Addressed via
 * `idFromName(clientId)` (T4.1).
 *
 * Read-side calls (`listConversations`, `fetchHistory`, `listContacts`) are
 * deliberately NOT on this interface where they can be served from D1
 * instead — routing a plain history read through a DO wakes an object and
 * bills wall-clock for it (§4.2).
 *
 * `listContactsLive` is ONE METHOD BEYOND C1.5's enumerated list, added
 * knowingly rather than by drift: C1.5's eight methods are the required
 * minimum, and a live roster read has no D1 source of truth on a platform
 * that supports one (C1.3 `capabilities.roster`). WeChat's is `false`, so in
 * phase 1 this only ever returns `capability_unsupported` — it exists so
 * C1.2's contacts endpoint has a stated answer for a roster-capable phase-2
 * adapter instead of a hole. If a reviewer would rather C1.5 match the plan's
 * list exactly, deleting this method costs nothing today.
 */
export interface ClientSessionRpc {
  /** Named `connectClient`, not `connect` — see the correction note on
   *  `ConnectArgs` above: `connect` collides with `DurableObject`'s own
   *  reserved TCP-socket lifecycle hook. */
  connectClient(args: ConnectArgs): Promise<RpcResult<ConnectOk>>;
  disconnect(args: DisconnectArgs): Promise<RpcResult<DisconnectOk>>;
  send(args: SendArgs): Promise<RpcResult<SendOk>>;
  setTyping(args: SetTypingArgs): Promise<RpcResult<SetTypingOk>>;
  getHealth(args: { clientId: string }): Promise<RpcResult<GetHealthOk>>;

  beginPairing(args: BeginPairingArgs): Promise<RpcResult<BeginPairingOk>>;
  submitVerifyCode(
    args: SubmitVerifyCodeArgs,
  ): Promise<RpcResult<SubmitVerifyCodeOk>>;
  subscribePairing(
    args: SubscribePairingArgs,
  ): Promise<RpcResult<SubscribePairingOk>>;

  listContactsLive(args: {
    clientId: string;
    conversationId: string;
  }): Promise<RpcResult<{ contacts: Contact[] }>>;

  /** Added T4.3 — see `UploadMediaArgs`'s doc comment for why this method
   *  exists at all (a real gap, not drift). */
  uploadMedia(args: UploadMediaArgs): Promise<RpcResult<UploadMediaOk>>;

  /** Added T4.4 — design-spec §10's outbound retry/backoff. See
   *  `RetryOutboundSendArgs`/`MarkOutboundSendFailedArgs`'s doc comments. */
  retryOutboundSend(
    args: RetryOutboundSendArgs,
  ): Promise<RpcResult<RetryOutboundSendOk>>;
  markOutboundSendFailed(
    args: MarkOutboundSendFailedArgs,
  ): Promise<RpcResult<MarkOutboundSendFailedOk>>;

  /** Added T3.3 — design-spec §4.2's demand-scaled cadence ladder. See
   *  `RegisterInterestArgs`'s doc comment. */
  registerInterest(
    args: RegisterInterestArgs,
  ): Promise<RpcResult<RegisterInterestOk>>;

  /** T6.2's subscription lifecycle fan-out; see `SetWebhookInterestArgs`. */
  setWebhookInterest(
    args: SetWebhookInterestArgs,
  ): Promise<RpcResult<SetWebhookInterestOk>>;
}

// ----------------------------------------------------------------------------
// 1b. How the pairing RPCs reach the adapter's PairingSession
//     (the C1.5 requirement this file exists to satisfy)
// ----------------------------------------------------------------------------

/**
 * The missing link in v1's plan, made concrete.
 *
 * `PairingSession` (C1.3) is an **in-memory, non-serialisable** object: it
 * owns an async generator (`events`) and a pending promise resolver
 * (`submitVerifyCode`). It therefore cannot be stored in DO storage, cannot
 * be reconstructed from D1, and cannot cross the RPC boundary. The only
 * place it can live is the DO instance's own heap, for the lifetime of one
 * incarnation.
 *
 * So the DO keeps exactly this: a map from the `pairingSessionId` it minted
 * in `beginPairing` to the live session the adapter returned. That map is
 * the entire mechanism by which an RPC call reaches the adapter.
 *
 * Direct consequence, stated because it is a real operational behaviour and
 * not an edge case: **a DO eviction mid-pairing invalidates the session.**
 * The registry is heap state; a reincarnated DO's registry is empty; the
 * next `submitVerifyCode` gets `pairing_session_not_found` and the UI must
 * restart pairing. This is acceptable precisely because pairing is short
 * (≤5 min, §11) and because the alarm-driven pattern (§4.1) keeps the DO
 * warm while a pairing attempt is in flight — but it is why T5.2 persists
 * *reducer state* to DO storage rather than pretending the session object
 * itself survives.
 */
export interface PairingSessionRegistry {
  /** The live session for a handle, or undefined if this incarnation does
   *  not hold it (expired, aborted, superseded, or post-eviction). */
  get(pairingSessionId: string): PairingSession | undefined;
}

/**
 * Compile-checked statement of the forwarding, so the connection is in the
 * type system and not only in the doc comments above. Each RPC's parameter
 * is tied to the exact `PairingSession` member it lands on; if C1.3 ever
 * renames or re-signatures `submitVerifyCode`/`events`, this stops
 * compiling.
 */
export type PairingRpcForwarding = {
  /** `submitVerifyCode(args)` → `registry.get(args.pairingSessionId)
   *  .submitVerifyCode(args.code)`. */
  submitVerifyCode: {
    rpc: ClientSessionRpc["submitVerifyCode"];
    adapterTarget: PairingSession["submitVerifyCode"];
    /** `args.code` reaches the adapter verbatim — no normalisation,
     *  trimming, or case-folding. The platform decides what a valid code
     *  is; a gateway that "helpfully" normalises can reject a code WeChat
     *  would have accepted. */
    argumentSource: SubmitVerifyCodeArgs["code"];
  };
  /** `subscribePairing(args)` → `for await (… of registry
   *  .get(args.pairingSessionId).events)`, each event NDJSON-framed onto
   *  `SubscribePairingOk.events`. */
  subscribePairing: {
    rpc: ClientSessionRpc["subscribePairing"];
    adapterTarget: PairingSession["events"];
    framing: typeof PAIRING_STREAM_FRAMING;
  };
};

/**
 * The same statement as a value, so a test (and a log line) can assert it.
 * `satisfies … keyof PairingSession` is the enforcement: if C1.3 renames
 * `submitVerifyCode` or `events`, this stops compiling. Deliberately holds
 * no stub functions — a placeholder implementation here would read as if
 * something in this contract file did the forwarding, when the real bodies
 * are `forwardSubmitVerifyCode`/`forwardSubscribePairing` below.
 */
export const PAIRING_RPC_FORWARDING = {
  submitVerifyCode: {
    adapterMember: "submitVerifyCode",
    argumentSource: "SubmitVerifyCodeArgs.code",
  },
  subscribePairing: {
    adapterMember: "events",
    framing: PAIRING_STREAM_FRAMING,
  },
} as const satisfies Record<
  "submitVerifyCode" | "subscribePairing",
  PairingForwardingDescriptor
>;

/** Constraint for `PAIRING_RPC_FORWARDING` — `adapterMember` is the
 *  load-bearing field: it must name a real `PairingSession` member. */
type PairingForwardingDescriptor = {
  adapterMember: keyof PairingSession;
  argumentSource?: string;
  framing?: typeof PAIRING_STREAM_FRAMING;
};

/**
 * Reference forwarder for `submitVerifyCode`. This is contract-level
 * reference code (same status as `reference-pairing-stub.ts`): it is the
 * normative body of the DO's RPC method, short enough to state exactly
 * rather than describe, and it is what `wire.rpc-forwarding.test.ts` drives
 * against a real `PairingSession` to prove the hop actually works before
 * either side exists.
 *
 * Note the error mapping: C1.3 specifies that `submitVerifyCode` *rejects*
 * when no verify-code step is pending ("programmer error… implementations
 * should reject, not silently no-op"). Across this seam that rejection
 * becomes `pairing_not_awaiting_verify_code` with `retryable: false` — an
 * `ok: false` result, not a thrown error, because the API Worker has to
 * turn it into a 409-class response rather than a 500.
 */
export async function forwardSubmitVerifyCode(
  registry: PairingSessionRegistry,
  args: SubmitVerifyCodeArgs,
): Promise<RpcResult<SubmitVerifyCodeOk>> {
  const session = registry.get(args.pairingSessionId);
  if (!session) {
    return {
      ok: false,
      error: {
        code: "pairing_session_not_found",
        detail: "no live PairingSession for this handle in this DO incarnation",
        retryable: false,
      },
    };
  }
  try {
    await session.submitVerifyCode(args.code);
  } catch {
    // Deliberately does not forward the thrown message: it comes from
    // adapter code and has not been through the §12 redaction module.
    return {
      ok: false,
      error: {
        code: "pairing_not_awaiting_verify_code",
        retryable: false,
      },
    };
  }
  return { ok: true, acceptedAt: Date.now() };
}

/**
 * Reference forwarder for `subscribePairing` — the adapter-facing half.
 * Consumes `PairingSession.events` (C1.3) and yields the C1.5b union; the
 * DO wraps this in the NDJSON `ReadableStream` of `SubscribePairingOk`.
 *
 * The cast on `.events` is the one deliberate unsoundness in this file and
 * is C1.3's design, not an accident: `PairingSession.events` is typed
 * `AsyncIterable<unknown>` there specifically so C1.3 need not import any
 * one platform's concrete union, with the documented rule that "every
 * adapter's PairingSession.events must be assignable to
 * AsyncIterable<PairingEvent>". This function is where that rule is
 * discharged, so this is the correct single place for the cast — and the
 * reason it is a named function rather than an inline loop in the DO is so
 * there is exactly one such place.
 */
export async function* forwardSubscribePairing(
  registry: PairingSessionRegistry,
  args: SubscribePairingArgs,
): AsyncGenerator<PairingEvent> {
  const session = registry.get(args.pairingSessionId);
  if (!session) {
    throw new Error(
      `pairing_session_not_found: ${args.pairingSessionId} (caller should have received an ok:false result before reaching the stream)`,
    );
  }
  for await (const event of session.events as AsyncIterable<PairingEvent>) {
    yield event;
  }
}

/** NDJSON framing for one pairing event, per `PAIRING_STREAM_FRAMING`. */
export function encodePairingStreamLine(event: PairingEvent): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(event)}\n`);
}

// ============================================================================
// 2. Queue envelopes (design-spec §10)
// ============================================================================

export const QUEUE_NAMES = {
  inbound: "chat-gateway-inbound-events",
  inboundDlq: "chat-gateway-inbound-events-dlq",
  outbound: "chat-gateway-outbound-sends",
  outboundDlq: "chat-gateway-outbound-sends-dlq",
  clientEvents: "chat-gateway-client-events",
  clientEventsDlq: "chat-gateway-client-events-dlq",
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * Consumer acknowledgement policy — normative, and the reason T3.4's "a
 * poisoned message reaches the DLQ without blocking the queue" is
 * achievable at all.
 *
 * Every consumer in this system acknowledges **per message**
 * (`message.ack()` / `message.retry()`), never per batch. Batch-level
 * `retry()` (or letting the batch handler throw) redelivers the whole
 * batch, so one permanently-failing message re-processes its 9 healthy
 * neighbours on every attempt and — with `max_retries` — takes them to the
 * DLQ with it. That is precisely the head-of-line block T3.4 asserts
 * against, and it is a *code* property, not a config one, so it is stated
 * here rather than left to wrangler.jsonc.
 */
export const QUEUE_CONSUMER_ACK_POLICY = "per-message-ack-never-batch" as const;

/** Provenance of an envelope, for debugging a queue backlog after the fact. */
export interface EnvelopeProducer {
  /** DO incarnation that produced it (T3.2's counter). Two envelopes with
   *  the same `clientId` and different incarnations bracket an eviction. */
  incarnation: number;
  /** Which poll cycle within that incarnation. Not a cursor — the cursor
   *  itself (`get_updates_buf`) is a secret (adapter-wechat-transport.ts:
   *  the bot token is recoverably embedded in it) and MUST NOT be placed on
   *  a queue envelope. */
  cycle: number;
  producedAt: number;
}

/**
 * The inbound conversation as the adapter observed it. Carries the
 * platform's `external_id`, never a gateway id, because the adapter has no
 * D1 access and cannot mint one (C1.3 `InboundMessage`'s note); the
 * consumer upserts against C1.1's `UNIQUE (client_id, external_id)`.
 */
export interface InboundConversationRef {
  externalId: string;
  type: ConversationType;
  /** Platform reply identity observed with this message. For WeChat group
   * conversations this is the required `to_user_id`, distinct from the
   * conversation's `group_id`. Kept internal and never exposed by the API. */
  replyToUserExternalId?: string;
  displayName?: string;
  /** C1.1 `conversations.participants` is a JSON array of these. */
  participantExternalIds?: string[];
}

/**
 * One inbound message, DO → `chat-gateway-inbound-events` → D1 (+ webhook
 * fan-out). Design-spec §10's "inbound-message fan-out"; the envelope T3.4
 * is built against.
 */
export interface InboundEventEnvelope {
  v: WireVersion;
  kind: "inbound_message";
  /**
   * Unique per *enqueue*, not per message. Two envelopes for the same
   * platform message (a redelivery, or a DO retrying an enqueue it could
   * not confirm) have different `envelopeId`s and the same
   * `message.externalId` — which is the whole point: dedup is C1.1's
   * `UNIQUE(client_id, external_id)` doing the work, and `envelopeId`
   * exists only to correlate logs and DLQ entries, never to dedup on.
   */
  envelopeId: string;
  clientId: string;
  /** Denormalised so the consumer can fan out webhooks (which are
   *  per-`webhook_subscriptions.user_id`) without a `clients` lookup. */
  userId: string;
  platform: Platform;
  conversation: InboundConversationRef;
  fromContactExternalId: string;
  message: {
    /**
     * The platform's own message id. **This is the dedup key**, together
     * with `clientId`, against C1.1's partial unique index
     * `idx_messages_client_external`.
     *
     * Optional because C1.3's `InboundMessage.externalId` is optional (a
     * future platform might not supply one) — but the consumer's contract
     * is explicit about the consequence: an envelope with no `externalId`
     * CANNOT be deduplicated by the database (a NULL is not equal to
     * another NULL, which is exactly why C1.1's index is partial). The
     * consumer must therefore treat a missing `externalId` on a platform
     * whose adapter is supposed to provide one as `malformed` → DLQ, rather
     * than inserting a row that a redelivery would duplicate. For WeChat
     * this is always present (S0.2), so phase 1 never takes the lenient
     * path.
     */
    externalId?: string;
    contentType: MessageContent["type"];
    /**
     * Text body, or a media caption. Maps to `messages.body` (the storage
     * column) — NOT to the wire `Message.body` field of the same name
     * (openapi.yaml, C1.2), which is contractually "null for attachment
     * messages." Those are two different guarantees about two different
     * things sharing a name: this column may legitimately hold a caption
     * for a non-text inbound row (there is no other place to keep it — a
     * real inbound caption exists on the platform whether or not the
     * gateway has anywhere to put it), but `buildMessageWire` (apps/api,
     * T4.3) MUST null it out for any `content_type !== "text"` before
     * serving a `Message` — that translation is what keeps C1.2's promise
     * true despite this column's broader storage meaning.
     *
     * **Correction (T4.3 round-2 review, 2026-08-19):** this was found as a
     * genuine, pre-existing (T3.4-era) conflict between this comment and
     * C1.2's `Message.body` description — nothing before T4.3 ever served
     * `messages.body` back out over the wire, so the conflict was latent
     * until `listMessages` (T4.3) made it observable. Resolved in C1.2's
     * favor (the public-facing guarantee wins over this internal-only
     * envelope's storage convenience) rather than relaxing `Message.body`'s
     * contract — an API caller reading `content_type: "image", body: "..."`
     * would reasonably read `body` as attachment content, not a caption, so
     * loosening the contract would be actively misleading. Inbound captions
     * are therefore captured in storage but not currently surfaced over the
     * REST/MCP surface at all — no wire schema has a caption field for a
     * *received* message today (only `AttachmentContentInput.caption`, on
     * *sending*) — a disclosed gap, not silently dropped.
     */
    body?: string;
    /** Present for non-text content. `attachmentId` is set only once the
     *  DO has persisted the blob to R2 and the row to `attachments`;
     *  otherwise the consumer has a pending-media envelope and treats the
     *  message as text-less metadata (T5.5's concern, not T3.4's). */
    attachment?: {
      attachmentId?: string;
      contentType: string;
      sizeBytes: number;
      r2Key?: string;
    };
    /**
     * `messages.sent_at`. **Also the recency key for `context_token`** —
     * see `CONTEXT_TOKEN_RECENCY_RULE`. The DO sets it from the platform's
     * own timestamp where one exists and from `receivedAt` otherwise, and
     * must never set it to "now at enqueue time", which would make a
     * redelivered old message look newer than the message that superseded
     * it.
     */
    sentAt: number;
  };
  /**
   * The conversation's context token as of THIS message (design-spec §5:
   * WeChat "must carry forward from the last inbound message in the
   * thread"). Written to `conversations.context_token` only if this message
   * is the newest one the consumer has seen for the conversation — see
   * `CONTEXT_TOKEN_RECENCY_RULE`.
   */
  contextToken?: string;
  /** When the DO observed it (C1.3 `InboundMessage.receivedAt`). Distinct
   *  from `message.sentAt`: this is gateway-side, that is platform-side. */
  receivedAt: number;
  producer: EnvelopeProducer;
}

/**
 * How the consumer keeps `conversations.context_token` pointing at the
 * *most recent* inbound message (T3.4's third assertion) without a new
 * column and without trusting queue ordering.
 *
 * Cloudflare Queues are at-least-once with **no ordering guarantee**, so a
 * consumer that blindly writes `context_token` on every envelope will,
 * given a reorder or a redelivery, leave a stale token behind — and a stale
 * WeChat context token means replies into that thread fail or land wrong
 * (§14). The fix is a guarded write, using `messages.sent_at` (already
 * indexed by C1.1's `idx_messages_conversation_sent_at`) as the recency
 * comparison, executed AFTER the message insert so the row being compared
 * against is present:
 *
 * ```sql
 * UPDATE conversations
 *    SET context_token = :contextToken, updated_at = :now
 *  WHERE id = :conversationId
 *    AND NOT EXISTS (
 *          SELECT 1 FROM messages m
 *           WHERE m.conversation_id = :conversationId
 *             AND m.direction = 'inbound'
 *             AND m.sent_at > :sentAt
 *        );
 * ```
 *
 * Deliberate choices a reviewer should check rather than assume:
 *  - The comparison is strict (`>`), so equal `sent_at` values resolve
 *    last-writer-wins. Two inbound messages sharing a millisecond in one
 *    thread are indistinguishable by this rule; that is accepted, not
 *    overlooked. Tightening it needs a per-conversation sequence column,
 *    which C1.1 does not have and which this contract does not justify
 *    adding.
 *  - It requires no schema change to C1.1 (already proposed FINAL).
 *  - A duplicate envelope rejected by the dedup constraint still runs this
 *    UPDATE, and is harmless: the row it would need to win against is its
 *    own already-persisted copy at the same `sent_at`, so the token is
 *    rewritten to the identical value.
 */
export const CONTEXT_TOKEN_RECENCY_RULE =
  "guarded-update-no-newer-inbound-sent-at" as const;

/**
 * One outbound send, API/DO → `chat-gateway-outbound-sends` → adapter.
 * Design-spec §10's "outbound-send retry/backoff, decoupling 'API accepted
 * the send' from 'platform actually delivered it'".
 */
export interface OutboundSendEnvelope {
  v: WireVersion;
  kind: "outbound_send";
  envelopeId: string;
  clientId: string;
  userId: string;
  /** The `messages` row already written as `status: 'queued'` when the API
   *  accepted the send. The consumer updates it to `sent`/`failed`; it does
   *  not insert. */
  messageId: string;
  conversationId: string;
  /**
   * **REQUIRED — the field design-spec §10 calls out by name** ("Retries
   * must reuse the message's `idempotency_key` (§5/§6) — without it, a
   * retried send duplicates the message on the platform").
   *
   * Non-optional in this type so a producer literally cannot construct an
   * envelope without one. It is the same string all the way down: API
   * `Idempotency-Key` → `SendArgs.idempotencyKey` → this field →
   * `messages.idempotency_key` (C1.1, `UNIQUE(client_id, idempotency_key)`)
   * → `PlatformAdapter.sendMessage(..., idempotencyKey)` → WeChat's primary
   * wire `client_id` (an attachment caption derives a stable `:caption`
   * companion id). A queue retry re-delivers *this* envelope, so the key is
   * reused by construction rather than by remembering to reuse it.
   */
  idempotencyKey: string;
  content: OutboundContent;
  enqueuedAt: number;
  /** Who asked, for `audit_log` correlation (C1.1). */
  requestedBy: {
    actorType: "user" | "oauth_client" | "admin";
    actorId: string;
    /** `oauth_grants.id`, when the actor is an OAuth client — C1.1's
     *  audit_log.grant_id, the "which token" forensic question. */
    grantId?: string;
  };
}

export type QueueEnvelope = InboundEventEnvelope | OutboundSendEnvelope | ClientNeedsReauthEventEnvelope;

// ----------------------------------------------------------------------------
// 2b. Dead-letter queue
// ----------------------------------------------------------------------------

/**
 * Why a message was dead-lettered. Distinct from `WireErrorCode` because
 * the interesting question in a DLQ is *at which stage* it died — that is
 * what tells an operator whether to fix code, fix data, or replay.
 */
export type DeadLetterStage =
  /** The queue body was not valid JSON, or not an object. The message is
   *  un-decodable and `payload.decoded` is absent. */
  | "decode"
  /** Decoded, but failed envelope validation (`malformed`,
   *  `unsupported_version`). */
  | "validate"
  /** A D1/R2 write failed in a way retries did not fix. Note: a *dedup
   *  constraint* violation is NOT this — it is a success (see
   *  `DEDUP_IS_NOT_A_FAILURE`). */
  | "persist"
  /** The adapter/platform rejected it past `maxAttempts` (outbound only). */
  | "adapter"
  /** A subscriber endpoint failed after persistence had already completed.
   * The subscription is disabled, while the gateway message remains stored. */
  | "webhook"
  /** The consumer threw something it did not classify. Always a bug. */
  | "unknown";

/**
 * A poisoned message's queue message, once routed to a dead-letter queue.
 *
 * Shape rationale: the DLQ is read by a human (or a replay tool) with no
 * access to the original request context, so it carries everything needed
 * to decide "replay, discard, or fix" without joining anything —
 * specifically including the original body even when that body could not be
 * decoded, which is the case that matters most and the one a
 * `{ envelope: T }`-shaped DLQ record cannot represent at all.
 */
export interface DeadLetterEnvelope<T extends QueueEnvelope = QueueEnvelope> {
  v: WireVersion;
  kind: "dead_letter";
  /** Fresh id for the DLQ message itself. */
  envelopeId: string;
  sourceQueue: QueueName;
  dlqQueue: QueueName;
  deadLetteredAt: number;
  /**
   * Total delivery attempts made before dead-lettering, i.e. the value of
   * the Queues-provided `message.attempts` on the final attempt. Recorded
   * because it is the difference between "failed 5× over 20 minutes,
   * probably environmental" and "failed once and was classified
   * non-retryable, definitely structural".
   */
  attempts: number;
  firstAttemptAt: number;
  lastAttemptAt: number;
  stage: DeadLetterStage;
  /** The classified failure. `retryable: false` here means the consumer
   *  dead-lettered it immediately rather than exhausting `maxAttempts`. */
  failure: WireError;
  /**
   * The original message. `decoded` is present only when the body parsed
   * into a recognisable envelope; `raw` is always present so an
   * un-decodable body is still recoverable and replayable after a fix.
   *
   * `raw` is a base64 string of the original body bytes, NOT a JSON value:
   * a body that failed to parse has no JSON representation, and embedding
   * it as a string risks a second parse failure inside the DLQ record
   * itself.
   *
   * REDACTION CAVEAT (§12) — this field is the one place in the wire
   * contracts where unredacted platform data can legitimately land, because
   * redacting it would destroy the evidence it exists to preserve. DLQ
   * contents therefore inherit the same handling rules as
   * `clients.credential_blob`: never logged, never returned through any API
   * surface, and any replay tool reads them inside the owning DO/consumer,
   * not in a general-purpose Worker.
   */
  payload: {
    decoded?: T;
    raw: string;
    /** Original `envelopeId`, when it could be read — the correlation key
     *  back to the producer's logs. */
    originalEnvelopeId?: string;
    /** Lifted out of `decoded` when available, so the common operator query
     *  ("what is in the DLQ for client X?") does not require parsing
     *  `payload.decoded` — and still works when only `raw` survived. */
    clientId?: string;
  };
}

/**
 * A dedup-constraint rejection is a SUCCESS, not a failure, and must be
 * `ack()`ed — never retried, never dead-lettered.
 *
 * This is the single most important consumer rule in this file, because
 * getting it wrong is invisible in a happy-path test: at-least-once
 * delivery means duplicate envelopes are *normal traffic*, so a consumer
 * that treats `SQLITE_CONSTRAINT_UNIQUE` from
 * `idx_messages_client_external` / `idx_messages_client_idempotency` as an
 * error would fill the DLQ with correctly-deduplicated messages and,
 * because those attempts also consume `max_retries`, look like a
 * throughput problem rather than a logic one.
 *
 * The corollary is T3.4's actual wording — dedup is "enforced by C1.1's
 * `UNIQUE(client_id, external_id)`, **not** by application-level best
 * effort". The consumer therefore attempts the INSERT and catches the
 * constraint violation. It must NOT pre-check with a SELECT: two consumer
 * invocations processing the same redelivery concurrently both pass the
 * pre-check and both insert, which is the exact race the constraint exists
 * to close.
 */
export const DEDUP_IS_NOT_A_FAILURE =
  "unique-constraint-violation-means-ack" as const;

/** Constraint names a consumer must recognise as dedup (C1.1). */
export const DEDUP_CONSTRAINTS = {
  inbound: "idx_messages_client_external",
  outbound: "idx_messages_client_idempotency",
} as const;

// ============================================================================
// 3. Webhook payloads (design-spec §10, §11)
// ============================================================================

export type WebhookEventName = "message.received" | "client.needs_reauth";

/** Internal producer envelope for T5.6. T6.1 expands this single client
 * transition into subscription-specific signed WebhookPayload deliveries. */
export interface ClientNeedsReauthEventEnvelope {
  v: WireVersion;
  kind: "client_needs_reauth";
  eventId: string;
  clientId: string;
  userId: string;
  platform: Platform;
  occurredAt: number;
  lastErrorCode: string | null;
  reauthCooldownUntil: number;
}

/**
 * `message.received` — metadata only, deliberately.
 *
 * JUDGMENT CALL a reviewer should weigh: this payload carries no message
 * body. Design-spec §10 says inbound events are "persisted + optionally
 * webhook'd to subscribers" without settling the question. Metadata-only is
 * chosen because (a) §12's audit requirement is that "every third-party
 * client read of message content" is recorded in `audit_log` — a webhook
 * push is not a read and would bypass that record entirely, making the
 * audit log an incomplete answer to "who has seen this user's content";
 * (b) it keeps content out of transit to arbitrary user-supplied URLs,
 * where the only protection is the subscriber's own TLS; and (c) a
 * subscriber that wants the body fetches it with `messages:read`, which
 * *does* produce an audit row. Cost: every subscriber needs a second
 * round-trip. If a future requirement makes that unacceptable, the change
 * is additive (an opt-in `includeBody` on `webhook_subscriptions`) — but it
 * must come with an `audit_log` write on delivery, not without one.
 */
export interface MessageReceivedData {
  clientId: string;
  platform: Platform;
  conversationId: string;
  conversationExternalId: string;
  conversationType: ConversationType;
  messageId: string;
  /** Platform message id — lets a subscriber dedup across webhook retries
   *  using the same key the gateway itself deduped on. */
  messageExternalId?: string;
  fromContactExternalId: string;
  contentType: MessageContent["type"];
  /** Present for media; the subscriber fetches bytes via the media endpoint
   *  (C1.2), never a platform CDN URL — those carry credential material
   *  (adapter-wechat-transport.ts `CDNMedia.aes_key`). */
  attachmentId?: string;
  sentAt: number;
}

/**
 * `client.needs_reauth` — design-spec §11's "explicit way to tell the
 * owning user, not just flip a status flag they might not see".
 *
 * OQ-B (plan §1, DEFERRABLE, resolved as "emit the webhook and surface UI
 * status; no gateway-sent email in phase 1"): this event is therefore the
 * *only* outbound notification the gateway itself performs. A subscriber
 * that wants to email the user does it from this event. That resolution is
 * recorded on the event, per C1.5's "(**OQ-B** noted on the event)".
 *
 * T6.4 requires exactly one of these per transition INTO `needs_reauth`,
 * across a sequence of many consecutive poll failures — so the emitter is
 * edge-triggered on the status transition, never level-triggered on the
 * failure counter.
 */
export interface ClientNeedsReauthData {
  clientId: string;
  platform: Platform;
  /** Always `needs_reauth` — present so a subscriber can switch on one
   *  field across both status-bearing events without special-casing. */
  status: Extract<ClientStatusState, "needs_reauth">;
  /** When the transition happened (not when the webhook was delivered). */
  since: number;
  /** Redacted platform error code that caused it (WeChat: `-14`, §14). */
  lastErrorCode: string | null;
  /** End of the reference client's one-hour all-calls pause (§11). Queued
   *  outbound sends during this window fail fast with `client_needs_reauth`
   *  (C1.2: `client_needs_reauth`, carrying `retry_after_ms`), per §11 —
   *  they do not silently hold for the cooldown. */
  reauthCooldownUntil: number | null;
  /**
   * Deep link into the UI's re-pair flow (§11). A URL, not an instruction:
   * the subscriber may be a machine agent with no browser, so it must be
   * able to hand this to a human unchanged.
   */
  reauthUrl: string;
  /** OQ-B, on the event as C1.5 requires. */
  notificationPolicy: typeof WEBHOOK_NOTIFICATION_POLICY;
}

/** OQ-B's resolution, as a value so it ships on the wire and cannot drift
 *  from the docs silently. */
export const WEBHOOK_NOTIFICATION_POLICY = "webhook-only-no-gateway-email" as const;

export interface WebhookEnvelopeBase {
  /** See `WIRE_VERSION` / `WIRE_FORWARD_COMPAT`. Subscribers pin against
   *  this and ignore unknown fields. */
  v: WireVersion;
  /**
   * Stable across delivery attempts — the subscriber's dedup key. Webhook
   * delivery is at-least-once (it rides the same retry machinery as
   * everything else), so a subscriber that dedups on anything else (a
   * timestamp, a signature) will double-process on a retry, since both of
   * those deliberately change per attempt.
   */
  deliveryId: string;
  /** 1-based; >1 means this is a redelivery of `deliveryId`. */
  attempt: number;
  event: WebhookEventName;
  /** When the *event* occurred, not when this attempt was sent. */
  createdAt: number;
  /** `webhook_subscriptions.user_id` this was delivered for. */
  userId: string;
  subscriptionId: string;
}

export interface MessageReceivedWebhook extends WebhookEnvelopeBase {
  event: "message.received";
  data: MessageReceivedData;
}

export interface ClientNeedsReauthWebhook extends WebhookEnvelopeBase {
  event: "client.needs_reauth";
  data: ClientNeedsReauthData;
}

export type WebhookPayload = MessageReceivedWebhook | ClientNeedsReauthWebhook;

// ----------------------------------------------------------------------------
// 3b. HMAC signature scheme
// ----------------------------------------------------------------------------

/**
 * Headers on every webhook delivery. Lower-case names, since HTTP/2
 * normalises them and a verifier matching case-sensitively will break.
 */
export const WEBHOOK_HEADERS = {
  /** `v1=<lowercase hex HMAC-SHA256>`. Scheme-prefixed so a future
   *  algorithm change can be rolled out by sending both `v1=…,v2=…` and
   *  letting verifiers pick, rather than by breaking every subscriber at
   *  once. */
  signature: "x-chat-gateway-signature",
  /** Unix epoch **seconds** (not ms — this value is part of the signed
   *  string and every reference webhook verifier in the wild uses seconds;
   *  the mismatch with this project's ms-everywhere convention is
   *  deliberate and is why it is called out here). */
  timestamp: "x-chat-gateway-timestamp",
  /** `WebhookEnvelopeBase.deliveryId` — the subscriber's dedup key, in a
   *  header as well as the body so a subscriber can dedup before parsing. */
  delivery: "x-chat-gateway-delivery",
  /** `WebhookEnvelopeBase.event` — lets a subscriber route without
   *  parsing. Not signed-in-isolation; it is inside the signed body too,
   *  and the body is authoritative if they ever disagree. */
  event: "x-chat-gateway-event",
} as const;

export const WEBHOOK_SIGNATURE_ALGORITHM = "HMAC-SHA256" as const;
export const WEBHOOK_SIGNATURE_SCHEME_PREFIX = "v1" as const;

/**
 * Maximum accepted clock skew between `x-chat-gateway-timestamp` and the
 * subscriber's clock, in seconds. A verifier MUST reject outside this
 * window even when the signature is valid — otherwise a captured delivery
 * can be replayed forever, which is the failure the timestamp is in the
 * signed string to prevent.
 */
export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

/**
 * The exact bytes signed: `${timestampSeconds}.${rawBody}`.
 *
 * Signing the timestamp *with* the body (rather than the body alone) is
 * what makes the signature non-replayable; signing the RAW body bytes
 * (rather than a re-serialised object) is what makes verification
 * deterministic — `JSON.stringify` of a parsed body is not guaranteed to
 * reproduce the original byte-for-byte (key order, number formatting,
 * unicode escapes), so a verifier that re-serialises will intermittently
 * fail on payloads it should accept.
 *
 * Verifier obligations, in order:
 *   1. Read the raw body as bytes **before** any JSON parsing.
 *   2. Reject if `|now - timestamp| > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS`.
 *   3. Recompute `HMAC-SHA256(secret, "<timestamp>.<rawBody>")` using
 *      `webhook_subscriptions.secret` (C1.1) and hex-encode it.
 *   4. Compare against the `v1=` component of the signature header using a
 *      **constant-time** comparison. A `===` on hex strings leaks position
 *      of first difference by timing; use `crypto.subtle.verify` or a
 *      length-checked XOR accumulator.
 *   5. Only then parse the body, and only then dedup on `deliveryId`.
 *
 * Steps 2 and 4 are the two that are silently omissible — a verifier
 * missing either still passes every happy-path test.
 */
export function buildWebhookSigningPayload(
  timestampSeconds: number,
  rawBody: string,
): string {
  return `${timestampSeconds}.${rawBody}`;
}

/** Formats the `x-chat-gateway-signature` header value from a hex digest. */
export function formatWebhookSignatureHeader(hexDigest: string): string {
  return `${WEBHOOK_SIGNATURE_SCHEME_PREFIX}=${hexDigest}`;
}

/**
 * Parses a signature header into its scheme components. Returns the digest
 * for the requested scheme, or undefined. Tolerates the multi-scheme
 * (`v1=…,v2=…`) form described on `WEBHOOK_HEADERS.signature` so a
 * subscriber written today keeps working through a future algorithm
 * rollout.
 */
export function parseWebhookSignatureHeader(
  header: string,
  scheme: string = WEBHOOK_SIGNATURE_SCHEME_PREFIX,
): string | undefined {
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === scheme) return part.slice(eq + 1).trim();
  }
  return undefined;
}
