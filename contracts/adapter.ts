/**
 * Chat Gateway — the fully typed PlatformAdapter (C1.3)
 * Status: DRAFT, pending FINAL review per plan §4 / docs/contracts/README.md
 * (network-seam annex — see adapter-wechat-transport.ts — was PROVISIONAL
 * until S0.2 landed real traffic; S0.2 is done, so it is proposed FINAL
 * alongside the rest of this file, not still gated).
 * Implements: design-spec.md §6, §11, §3, §2.
 *
 * This file expands §6's interface sketch into real types, and closes two
 * gaps the v0.1 spec review and the v2→v2.1 plan revision both caught in
 * different forms: §6's `connect()` could not express §11's interactive
 * pairing (the same "unimplementable signature" defect class as the
 * original `sendMessage`), and `capabilities.typing` was declared with no
 * method anywhere in the stack to satisfy it.
 *
 * DEVIATION from design-spec.md §6 (per CLAUDE.md §4 — land this doc
 * amendment alongside this contract, not after): §6's interface sketch is
 * superseded by this file. §6 should be amended to point here rather than
 * repeating the sketch, to avoid two documents drifting apart on the same
 * interface.
 */

// ============================================================================
// Platform-agnostic entity types (design-spec §5)
// ============================================================================

export type Platform = "wechat" | "whatsapp" | "telegram";

/** An adapter may attach a deliberately safe owner-visible summary to a
 * provider rejection. `message` remains the redacted operator diagnostic;
 * the core never parses a platform-specific error string to decide what to
 * expose through REST/MCP. */
export class PlatformSendRejectedError extends Error {
  constructor(message: string, readonly publicDetail: string) {
    super(message);
    this.name = "PlatformSendRejectedError";
  }
}

export type ClientStatusState =
  | "pairing"
  | "connected"
  | "disconnected"
  | "needs_reauth";

export interface ClientStatus {
  state: ClientStatusState;
  /** Human-readable detail, e.g. an error code — never credential material. */
  detail?: string;
  updatedAt: number; // epoch ms
}

export type ConversationType = "direct" | "group";

export interface Conversation {
  /** Gateway-internal id (D1 conversations.id) — absent when the adapter is
   *  reporting a conversation the DO has not yet upserted into D1 (e.g. the
   *  moment an InboundMessage is first emitted; see InboundMessage below,
   *  which carries conversationExternalId instead, precisely because the
   *  adapter itself has no D1 access and cannot mint this id). */
  id?: string;
  externalId: string;
  type: ConversationType;
  displayName?: string;
  /** Contact.externalId values, not gateway Contact.id — the adapter never
   *  sees gateway-internal ids for the same reason `id` above is optional. */
  participantExternalIds: string[];
  /** Present only for platforms where replies require threading a token
   *  forward from the last inbound message (WeChat: context_token). */
  contextToken?: string;
}

export interface Contact {
  id?: string; // gateway-internal id; see Conversation.id's note
  externalId: string;
  displayName?: string;
}

// ============================================================================
// Message content (design-spec §5 `Message`, §14 media flow)
// ============================================================================

export interface TextContent {
  type: "text";
  text: string;
}

export interface AttachmentContent {
  type: "image" | "file" | "video" | "voice";
  attachment: AttachmentRef;
  /** A caption is sent as a separate TEXT item, never attached to the media
   *  item itself — design-spec §6's WeChat fit note: "a caption goes as a
   *  separate text message, not attached to the media item." This field
   *  exists so callers don't have to know that and construct two sends
   *  themselves; the adapter is responsible for splitting it. */
  caption?: string;
}

export type MessageContent = TextContent | AttachmentContent;

/** What sendMessage accepts — currently identical to MessageContent, kept
 *  as a distinct alias because outbound and inbound content may diverge
 *  later (e.g. an outbound-only content type) without a breaking rename. */
export type OutboundContent = MessageContent;

export interface AttachmentRef {
  /** Gateway-internal id (D1 attachments.id), assigned by uploadMedia's
   *  caller after persisting to R2 — uploadMedia itself returns a ref
   *  without one; see uploadMedia's doc comment. */
  id?: string;
  contentType: string;
  sizeBytes: number;
  /** Optional user-supplied display name. This is presentation metadata only:
   * it never participates in R2 addressing or authorization. Adapters that
   * have a native file-name field (WeChat) pass it through on send. */
  fileName?: string;
  /** R2 key, once persisted: '{clientId}/{attachmentId}' per design-spec §10. */
  r2Key?: string;
  /** Platform-private media reference (WeChat CDNMedia + stable file key).
   * The owning DO encrypts this before it reaches attachments.platform_ref_blob. */
  platformRef?: string;
}

export interface MessageReceipt {
  /** Platform-assigned message id, if the platform returns one (WeChat:
   *  message_id — present on success; absent is not itself an error, see
   *  adapter-wechat-transport.ts's sendMessage doc comment). */
  externalId?: string;
  sentAt: number;
}

/**
 * The Durable Object's authoritative, persisted reply state for an observed
 * conversation. It deliberately is not caller input: the platform adapter
 * receives the identity and reply-threading state selected from D1, rather
 * than an API client's unverifiable claim about where a message should go.
 */
export interface ReplyTarget {
  conversationExternalId: string;
  conversationType: ConversationType;
  /** Required by WeChat, optional for platforms without reply threading. */
  contextToken?: string;
  /** WeChat group sends address the bot/user separately from `group_id`. */
  replyToUserExternalId?: string;
}

export interface InboundMessage {
  /** The adapter has no D1 access and cannot resolve or mint a gateway
   *  conversation id — it reports the platform's own identifier, and the
   *  owning Durable Object is responsible for the upsert (schema.sql
   *  conversations.external_id is UNIQUE per client for exactly this). */
  conversationExternalId: string;
  conversationType: ConversationType;
  /** The platform identity that must occupy WeChat's `to_user_id` on a
   * reply. It is distinct from a group conversation's `group_id`. */
  replyToUserExternalId?: string;
  fromContactExternalId: string;
  content: MessageContent;
  /** Internal, non-secret incident metadata for a visible rejection placeholder.
   * The owning DO must persist this before accepting the message/cursor. */
  rejectedMedia?: { reason: "media_too_large"; originalType: AttachmentContent["type"] };
  /** Platform message id, when present — used for inbound dedup
   *  (schema.sql messages.external_id, UNIQUE per client). WeChat always
   *  provides one; a future platform might not, hence optional. */
  externalId?: string;
  /** Threaded forward into the resulting Conversation.contextToken for
   *  platforms that need one to reply (WeChat: yes). */
  contextToken?: string;
  receivedAt: number;
}

export interface EncryptedBlob {
  ciphertext: Uint8Array;
  keyId: string;
}

/** Plaintext adapter credentials are supplied only by the owning DO after it
 * decrypts its D1 envelope. This is deliberately an optional lifecycle hook:
 * most adapters can use the opaque `connect()` blob, while WeChat's transport
 * needs the bot token and redirect base URL to construct HTTP headers. */
export interface StoredAdapterCredentials {
  secret: string;
  baseUrl?: string;
  allowFrom?: string[];
}

// ============================================================================
// Pairing (new in this contract — see file header)
// ============================================================================

export interface BeginPairingOptions {
  /** Reserved for future per-platform pairing parameters. Empty today —
   *  WeChat's beginPairing() takes no platform-specific input, the whole
   *  flow is driven by the returned PairingSession. Kept as an object
   *  (not removed) so a future platform's adapter doesn't force a
   *  signature change here. */
  readonly _reserved?: never;
}

export interface PairingSession {
  readonly id: string;

  /** The event stream a caller (the client DO, forwarding to SSE per C1.5)
   *  consumes. Platform-agnostic at this type's level — WeChat's concrete
   *  union is contracts/pairing-events.ts (C1.5b); every adapter's
   *  PairingSession.events must be assignable to AsyncIterable<PairingEvent>
   *  from that file, but this interface itself does not import it, to keep
   *  C1.3 buildable independent of any one platform's concrete union. */
  readonly events: AsyncIterable<unknown>;

  /** Resolves once the code has been submitted to the platform and the
   *  next event (accepted → subsequent events on `events`, or a fresh
   *  verify_code_required on a wrong code) has been determined. Does NOT
   *  resolve with the pairing *outcome* — that only ever arrives via
   *  `events`. Calling this when no verify-code step is pending is a
   *  programmer error (implementations should reject, not silently
   *  no-op). */
  submitVerifyCode(code: string): Promise<void>;

  /** Cancels an in-progress pairing attempt. Idempotent — safe to call
   *  after the session has already reached a terminal event. */
  abort(): Promise<void>;
}

// ============================================================================
// The network seam (design-spec §14's runtime implications; plan §3.3's
// required TDD strategy for "WeChat long-poll and pairing against a real
// external API": "an IlinkTransport seam (C1.3) is the only thing touching
// the network, so protocol behaviour above it is L0-tested against
// fixtures").
// ============================================================================

/**
 * Marker only. Every adapter defines its own concrete transport interface
 * (WeChat's is `IlinkTransport`, contracts/adapter-wechat-transport.ts) that
 * enumerates every network call its business logic needs. An adapter's core
 * logic MUST be constructible from a transport instance — never call
 * `fetch()` (or any platform SDK) directly from inside adapter logic — so
 * that logic is L0-testable against a fake/fixture-driven transport
 * (plan §3.3, S0.2's recorded fixtures). This interface has no members
 * because there is nothing platform-agnostic to say about it beyond the
 * rule itself; it exists so `PlatformAdapterFactory` below has a type to
 * name.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface PlatformTransport {}

// ============================================================================
// The adapter interface itself
// ============================================================================

export interface PlatformAdapter {
  readonly platform: Platform;

  /** What this adapter can actually do — the REST/MCP layer turns an
   *  unsupported capability into a clean 501 (C1.4's error taxonomy),
   *  instead of every adapter faking a method it can't really implement.
   *  WeChat: { roster: false, history: false, typing: true }. */
  readonly capabilities: {
    roster: boolean;
    history: boolean;
    typing: boolean;
  };

  /**
   * Restore a previously-paired client from stored credentials (e.g. after
   * a Durable Object eviction/reincarnation, plan §4.1). This is NOT the
   * pairing entry point — see beginPairing below. Calling connect() on a
   * client that was never paired is a programmer error.
   */
  connect(credentials: EncryptedBlob): Promise<ClientStatus>;

  restoreStoredCredentials?(credentials: StoredAdapterCredentials): Promise<void>;

  disconnect(): Promise<void>;

  /**
   * Begin interactive pairing (design-spec §11's multi-step flow: QR
   * issue → wait/scan → optional blocking verify-code → optional silent
   * redirect → optional expiry+refresh ×3 → confirmed/failed). Replaces
   * §6's original `connect(credentials): Promise<ClientStatus>` as the
   * pairing entry point — that signature could not express a blocking
   * user-input step, a bounded retry ladder, or a mid-flight host switch,
   * all of which are real per design-spec §11/§14 and S0.2's live
   * confirmation of several of them.
   */
  beginPairing(opts?: BeginPairingOptions): Promise<PairingSession>;

  // Reads (no create/edit/delete side effects on the platform — design-spec
  // §2's non-goals are enforced by this interface's shape: there is no
  // createConversation/deleteMessage/editContact method anywhere in this
  // file, and adapter.conformance.test.ts asserts adding one fails
  // compilation for any conforming implementation).
  listConversations(): Promise<Conversation[]>;
  listContacts(conversationId: string): Promise<Contact[]>;
  fetchHistory(conversationId: string, cursor?: string): Promise<InboundMessage[]>;

  /**
   * Send. idempotencyKey is required — the outbound Queue (design-spec §10)
   * retries on failure, and a send must be safe to repeat. Maps to
   * schema.sql messages.idempotency_key and, for WeChat, the wire-level
   * WeixinMessage.client_id field (see adapter-wechat-transport.ts — NOT
   * the same client_id as this project's gateway Client entity; do not
   * conflate the two).
   */
  sendMessage(
    target: ReplyTarget,
    content: OutboundContent,
    idempotencyKey: string,
  ): Promise<MessageReceipt>;

  uploadMedia(bytes: ReadableStream, mime: string, attachmentId?: string): Promise<AttachmentRef>;

  /**
   * Performs recipient-bound preparation immediately before an attachment is
   * sent. Some platforms (WeChat) cannot obtain a CDN upload URL until the
   * authoritative reply target is known. The owning DO supplies the already
   * persisted R2 bytes and stores any returned `platformRef` before calling
   * `sendMessage`, so a later queue retry cannot duplicate the CDN upload.
   * Adapters without recipient-bound media preparation return the attachment
   * unchanged.
   */
  prepareAttachment(
    target: ReplyTarget,
    attachment: AttachmentRef,
    bytes: ReadableStream,
  ): Promise<AttachmentRef>;

  /**
   * Typing indicator on/off. Only ever called when `capabilities.typing`
   * is true — an adapter with `typing: false` may throw or no-op if
   * called, since C1.2/C1.4's 501 path is what actually prevents this from
   * happening in practice via the API surface.
   */
  setTyping(target: ReplyTarget, on: boolean): Promise<void>;

  // Inbound events pushed to the owning Durable Object by the platform
  // connection (the alarm-driven poll loop, for long-poll platforms —
  // design-spec §4.1).
  /** The handler may be async. A pull adapter must await it before advancing
   * its durable upstream cursor, preventing queue-write failures from
   * silently skipping an already-consumed platform message. */
  onInboundMessage(handler: (msg: InboundMessage) => void | Promise<void>): void;
  onStatusChange(handler: (status: ClientStatus) => void): void;

  /**
   * Drive exactly one long-poll cycle (design-spec §4.1 rule 2's "bounded
   * number of getUpdates cycles" — each cycle is one call here).
   *
   * **Correction (T3.3, 2026-08-19):** this method did not exist until now.
   * `onInboundMessage` alone is push-shaped — it fires whenever the
   * adapter's own machinery decides to — but §4.1 forbids that machinery
   * being a background loop the adapter drives itself, and nothing else in
   * this interface gave the alarm-driven caller a way to make it decide
   * anything on a schedule. `pollOnce` is the missing pull half: the DO's
   * alarm handler calls this once per cycle with the last persisted cursor
   * (§5's `get_updates_buf`, `null` before the first successful poll ever).
   * Any inbound messages received during the call are delivered through the
   * already-registered `onInboundMessage` handler(s) before this resolves —
   * callers of `pollOnce` never see message bodies directly, only the
   * bookkeeping needed to persist the cursor and update health.
   *
   * On a quiet cycle (no new messages), resolves with `cursor` **unchanged**
   * from the input — never advance past what the platform actually
   * confirmed, and never null out an already-established cursor.
   *
   * Rejects on a transport/platform failure. The caller (the DO's alarm
   * driver) treats a rejection as one failed poll cycle for backoff
   * purposes (design-spec §4.2) — this method itself does not retry.
   */
  pollOnce(cursor: string | null): Promise<PollCycleResult>;
}

/** `pollOnce`'s result — see its doc comment on `PlatformAdapter`. */
export interface PollCycleResult {
  /** The cursor to persist and pass into the next `pollOnce` call. Equal to
   *  the input cursor on a quiet cycle. */
  cursor: string | null;
  /** How many inbound messages this cycle delivered via `onInboundMessage`.
   *  Not consumed by anything yet (T3.3's `alarm()` discards it) — reserved
   *  for a future health/observability consumer, not a promise one already
   *  exists. Never used to decide anything: delivery already happened
   *  (via `onInboundMessage`) by the time this resolves. */
  delivered: number;
  /** Platform-requested long-poll hold used by the alarm scheduler to avoid
   * firing faster than the upstream can answer (WeChat T5.3). */
  longPollingTimeoutMs?: number;
}

/**
 * Every adapter is constructed from a transport instance, never from
 * ambient network access (see PlatformTransport above). This is the shape
 * a per-platform factory conforms to; WeChat's concrete factory takes an
 * IlinkTransport (adapter-wechat-transport.ts).
 */
export type PlatformAdapterFactory<T extends PlatformTransport> = (
  transport: T,
) => PlatformAdapter;
