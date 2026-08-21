// MockAdapter (T3.1) — the reference PlatformAdapter implementation every
// future adapter (WeChat T5.x; WhatsApp/Telegram, phase 2) is proven
// against via runAdapterConformanceSuite (conformance-suite.ts). Not a real
// platform integration: no network, no transport seam — its "network" is
// entirely in-memory scripted state, which is the point (design-spec §6:
// "T3.1... validated with MockAdapter, and not blocked by G1").
//
// MockAdapter has no platform of its own — it stands in for whichever real
// platform a test needs (default "wechat", the only phase-1 platform with a
// concrete spec), so callers can construct a self-consistent test fixture
// (e.g. a `clients.platform = 'wechat'` row paired with a MockAdapter
// configured with WeChat's real capabilities) without a live WeChat account.
import { SafeLogger } from "@chat-gateway/core/redact";
import type { AdapterCapabilities } from "@chat-gateway/core/capability-gate";
import type {
  AttachmentRef,
  BeginPairingOptions,
  ClientStatus,
  Contact,
  Conversation,
  EncryptedBlob,
  InboundMessage,
  MessageReceipt,
  OutboundContent,
  PairingSession,
  Platform,
  PlatformAdapter,
  PollCycleResult,
  ReplyTarget,
} from "@chat-gateway/contracts/adapter";
import { beginMockPairing, type MockPairingOutcome } from "./mock-pairing-session.js";

/** design-spec §6: WeChat's real capabilities — MockAdapter's default,
 * since WeChat is the only phase-1 platform with a concrete spec. */
export const WECHAT_CAPABILITIES: AdapterCapabilities = { roster: false, history: false, typing: true };

export interface MockAdapterOptions {
  /** Which real platform this instance stands in for. Default "wechat". */
  platform?: Platform;
  /** Default WECHAT_CAPABILITIES; override per test (e.g. { typing: false }
   * to exercise the capability-gating path). */
  capabilities?: Partial<AdapterCapabilities>;
  /** Delay (ms, real setTimeout) applied before each scriptInbound message
   * is delivered — simulates a long-poll cycle's latency (plan T3.1: "a
   * fake long-poll delay"). Default 0. */
  inboundDelayMs?: number;
  /** Which scripted sequence beginPairing() drives. Default "success". */
  pairingOutcome?: MockPairingOutcome;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export class MockAdapter implements PlatformAdapter {
  readonly platform: Platform;
  readonly capabilities: AdapterCapabilities;

  private readonly inboundDelayMs: number;
  private readonly pairingOutcome: MockPairingOutcome;

  private status: ClientStatus;
  private readonly conversations = new Map<string, Conversation>();
  private readonly contacts = new Map<string, Contact>();
  private readonly inboundHandlers: Array<(msg: InboundMessage) => void | Promise<void>> = [];
  private readonly statusHandlers: Array<(status: ClientStatus) => void> = [];

  /** Errors to reject the next N sendMessage() calls with, in order — "T3.1:
   * injectable failures." Only sendMessage is covered: it's the one adapter
   * call on the outbound retry/idempotency path (design-spec §10) later
   * phases (T3.4, T6.x) actually need to inject failure into. */
  private readonly pendingSendFailures: Error[] = [];

  /** T3.3: `pollOnce()`'s script — each entry is one cycle's worth of
   * messages (possibly empty). Cursor is the entry index, as a decimal
   * string ("0", "1", ...), opaque to any caller exactly like a real
   * `get_updates_buf` cursor is (design-spec §5). */
  private scriptedPollCycles: readonly InboundMessage[][] = [];
  /** Errors to reject the next N pollOnce() calls with, in order — same
   * shape as `pendingSendFailures`, for T3.3's alarm-loop backoff tests. */
  private readonly pendingPollFailures: Error[] = [];
  /** One-shot failure keyed to a specific cursor value, not call order — for
   * proving a bounded multi-cycle firing persists each earlier cycle's
   * cursor before a *later* cycle fails (call-order-only injection can only
   * ever fail the very next call, i.e. cycle 0, which can't exercise that
   * "earlier cycles already landed" property). */
  private pollFailureAtCursor: { cursor: string | null; error: Error } | undefined;

  constructor(options: MockAdapterOptions = {}) {
    this.platform = options.platform ?? "wechat";
    this.capabilities = { ...WECHAT_CAPABILITIES, ...options.capabilities };
    this.inboundDelayMs = options.inboundDelayMs ?? 0;
    this.pairingOutcome = options.pairingOutcome ?? "success";
    this.status = { state: "disconnected", updatedAt: Date.now() };
  }

  // ==========================================================================
  // Test-only surface — not part of PlatformAdapter, used by
  // conformance-suite.ts and by adapter-specific tests.
  // ==========================================================================

  /** Deliver these inbound messages, in order, to every registered
   * onInboundMessage handler — upserting the gateway-cache-backed
   * conversations/contacts (design-spec §6's "populated as messages arrive
   * via getUpdates") along the way. Resolves once every handler has been
   * invoked for every message. */
  async scriptInbound(messages: readonly InboundMessage[]): Promise<void> {
    for (const message of messages) {
      await sleep(this.inboundDelayMs);
      this.upsertFromInbound(message);
      for (const handler of this.inboundHandlers) {
        await handler(message);
      }
    }
  }

  /** The next N sendMessage() calls reject with `error` instead of
   * succeeding. Injected failures are consumed in FIFO order. */
  injectSendFailure(error: Error = new Error("MockAdapter: injected send failure"), times = 1): void {
    for (let i = 0; i < times; i++) {
      this.pendingSendFailures.push(error);
    }
  }

  /** Directly change the reported ClientStatus and notify onStatusChange
   * handlers — simulates e.g. a needs_reauth transition (design-spec §11)
   * without a real platform error occurring. */
  setStatus(status: ClientStatus): void {
    this.status = status;
    for (const handler of this.statusHandlers) {
      handler(status);
    }
  }

  /** Script the sequence `pollOnce()` walks through, one entry per cycle —
   * T3.3's alarm-driven loop needs a real, testable cursor semantic (not
   * `scriptInbound`'s fire-and-forget delivery) to prove exactly-once
   * delivery across a simulated eviction. Replaces any previous script. */
  scriptPollCycles(cycles: readonly InboundMessage[][]): void {
    this.scriptedPollCycles = cycles;
  }

  /** The next N pollOnce() calls reject with `error` instead of succeeding —
   * mirrors `injectSendFailure`, for exercising the alarm loop's backoff. */
  injectPollFailure(error: Error = new Error("MockAdapter: injected poll failure"), times = 1): void {
    for (let i = 0; i < times; i++) {
      this.pendingPollFailures.push(error);
    }
  }

  /** The pollOnce() call made with exactly this cursor rejects with `error`
   * — see `pollFailureAtCursor`'s header for why this exists alongside the
   * call-order-based `injectPollFailure` above. One-shot: cleared after it
   * fires once. */
  injectPollFailureAtCursor(cursor: string | null, error: Error = new Error("MockAdapter: injected poll failure")): void {
    this.pollFailureAtCursor = { cursor, error };
  }

  private upsertFromInbound(message: InboundMessage): void {
    const existing = this.conversations.get(message.conversationExternalId);
    this.conversations.set(message.conversationExternalId, {
      id: existing?.id,
      externalId: message.conversationExternalId,
      type: message.conversationType,
      displayName: existing?.displayName,
      participantExternalIds: existing
        ? Array.from(new Set([...existing.participantExternalIds, message.fromContactExternalId]))
        : [message.fromContactExternalId],
      contextToken: message.contextToken ?? existing?.contextToken,
    });
    if (!this.contacts.has(message.fromContactExternalId)) {
      this.contacts.set(message.fromContactExternalId, { externalId: message.fromContactExternalId });
    }
  }

  // ==========================================================================
  // PlatformAdapter
  // ==========================================================================

  connect(_credentials: EncryptedBlob): Promise<ClientStatus> {
    SafeLogger.info("mock-adapter: connect (restoring from stored credentials)", { platform: this.platform });
    this.status = { state: "connected", updatedAt: Date.now() };
    return Promise.resolve(this.status);
  }

  disconnect(): Promise<void> {
    this.status = { state: "disconnected", updatedAt: Date.now() };
    return Promise.resolve();
  }

  beginPairing(_opts?: BeginPairingOptions): Promise<PairingSession> {
    return beginMockPairing(this.pairingOutcome);
  }

  // Cache-backed regardless of capabilities.roster — design-spec §6:
  // roster:false describes the data *source* (no live upstream query), not
  // whether these methods work at all.
  listConversations(): Promise<Conversation[]> {
    return Promise.resolve(Array.from(this.conversations.values()));
  }

  listContacts(_conversationId: string): Promise<Contact[]> {
    return Promise.resolve(Array.from(this.contacts.values()));
  }

  fetchHistory(_conversationId: string, _cursor?: string): Promise<InboundMessage[]> {
    // MockAdapter never persists inbound history itself (that's D1's job,
    // T3.4) — matching design-spec §6's "structurally absent" note for
    // WeChat, this always returns empty regardless of capabilities.history.
    return Promise.resolve([]);
  }

  sendMessage(
    _target: ReplyTarget,
    _content: OutboundContent,
    idempotencyKey: string,
  ): Promise<MessageReceipt> {
    if (!idempotencyKey) {
      return Promise.reject(new Error("MockAdapter.sendMessage: idempotencyKey is required"));
    }
    const failure = this.pendingSendFailures.shift();
    if (failure) {
      return Promise.reject(failure);
    }
    return Promise.resolve({ externalId: `mock-msg-${Date.now()}-${Math.random().toString(36).slice(2)}`, sentAt: Date.now() });
  }

  async uploadMedia(bytes: ReadableStream, mime: string, _attachmentId?: string): Promise<AttachmentRef> {
    let sizeBytes = 0;
    const reader = bytes.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      sizeBytes += value?.byteLength ?? 0;
    }
    return { contentType: mime, sizeBytes };
  }

  async prepareAttachment(_target: ReplyTarget, attachment: AttachmentRef, _bytes: ReadableStream): Promise<AttachmentRef> {
    return attachment;
  }

  setTyping(_conversationId: string, on: boolean): Promise<void> {
    if (!this.capabilities.typing) {
      // design-spec §6: "an adapter with typing: false may throw or no-op
      // if called" — MockAdapter throws, so the conformance suite has a
      // concrete, observable behavior to assert "present iff
      // capabilities.typing" against.
      return Promise.reject(new Error('MockAdapter.setTyping: capability "typing" is not supported by this adapter'));
    }
    SafeLogger.debug("mock-adapter: setTyping", { on });
    return Promise.resolve();
  }

  onInboundMessage(handler: (msg: InboundMessage) => void | Promise<void>): void {
    this.inboundHandlers.push(handler);
  }

  onStatusChange(handler: (status: ClientStatus) => void): void {
    this.statusHandlers.push(handler);
  }

  async pollOnce(cursor: string | null): Promise<PollCycleResult> {
    if (this.pollFailureAtCursor && this.pollFailureAtCursor.cursor === cursor) {
      const { error } = this.pollFailureAtCursor;
      this.pollFailureAtCursor = undefined;
      return Promise.reject(error);
    }
    const failure = this.pendingPollFailures.shift();
    if (failure) {
      return Promise.reject(failure);
    }
    await sleep(this.inboundDelayMs);
    // A cursor is opaque to everyone but the adapter that minted it (design-
    // spec §5) — a value this instance didn't produce itself (e.g. a
    // fixture string a test set directly via ClientSessionDO's storage, or
    // a fresh MockAdapter instance reconstructed post-eviction with no
    // memory of a prior instance's script) is not malformed, just unknown.
    // Treated exactly like "past the end of the script": a quiet cycle,
    // cursor unchanged — never a thrown error for this reason alone.
    const index = cursor === null ? 0 : Number(cursor);
    const isOwnCursor = Number.isInteger(index) && index >= 0 && String(index) === cursor;
    if (cursor !== null && !isOwnCursor) {
      return { cursor, delivered: 0 };
    }
    if (index >= this.scriptedPollCycles.length) {
      // Nothing scripted at or beyond this cursor — a quiet cycle, same as
      // a real long-poll platform reporting no new messages. Per this
      // method's own contract on PlatformAdapter, the cursor does not move.
      return { cursor, delivered: 0 };
    }
    const messages = this.scriptedPollCycles[index]!;
    for (const message of messages) {
      this.upsertFromInbound(message);
      for (const handler of this.inboundHandlers) {
        // Pull adapters may advance their durable upstream cursor only after
        // every inbound handoff has persisted. In particular, the DO's queue
        // producer can reject; returning the next cursor here would then
        // permanently skip this platform message on the next poll.
        await handler(message);
      }
    }
    return { cursor: String(index + 1), delivered: messages.length };
  }
}
