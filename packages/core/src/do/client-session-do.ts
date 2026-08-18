// ClientSessionDO (T3.2) — implements contract C1.5 (RPC shapes).
// design-spec §4 ("one Durable Object per connected platform client... the
// API Worker never talks to a platform directly; it always routes through
// the owning client's DO by ID"), §4.1 rule 3 (persist opaque cursor state
// to the DO's own storage), §10 (DO storage for pairing-flow state and
// rate-limit counters), §13 (per-client health).
//
// Skeleton scope (plan T3.2): the RPC surface, storage layout, and
// constructor rehydration (including the incarnation counter S0.3 relies
// on). NOT this task's job: the alarm-driven poll loop (T3.3, deliberately
// scheduled after G1 per plan §5), outbound queue retry/backoff (T4.4), the
// full pairing state-machine reducer (T5.2) — this class implements just
// enough of `subscribePairing`'s snapshot+live-stream semantics to satisfy
// C1.5b's documented resume model (pairing-events.ts's
// PAIRING_SSE_RESUME_SEMANTICS), not T5.2's fuller reducer. Rate-limit
// counters get a storage slot proven to survive eviction (this task's own
// "Tests first" bullet) but no policy — that's T6.3's job, which the plan
// itself lists as depending on T3.2, not the reverse.
import { DurableObject } from "cloudflare:workers";
import type {
  ClientStatus,
  ClientStatusState,
  Contact,
  EncryptedBlob,
  PlatformAdapter,
} from "@chat-gateway/contracts/adapter";
import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";
import type {
  BeginPairingArgs,
  BeginPairingOk,
  ClientHealth,
  ClientSessionRpc,
  ConnectArgs,
  ConnectOk,
  DisconnectArgs,
  DisconnectOk,
  GetHealthOk,
  RpcResult,
  SendArgs,
  SendOk,
  SetTypingArgs,
  SetTypingOk,
  SubmitVerifyCodeArgs,
  SubmitVerifyCodeOk,
  SubscribePairingArgs,
  SubscribePairingOk,
  WireErrorCode,
} from "@chat-gateway/contracts/wire";
import { encodePairingStreamLine, forwardSubmitVerifyCode } from "@chat-gateway/contracts/wire";
import {
  getClient,
  getConversation,
  getMessageByIdempotencyKey,
  insertMessage,
  updateClientHealth,
  updateClientStatus,
} from "../db/repository.js";
import { redactString } from "../redact/redact.js";
import { SafeLogger } from "../redact/safe-logger.js";
import { shouldWriteThroughHealth } from "./health-throttle.js";
import { InMemoryPairingRegistry } from "./pairing-registry.js";

// DurableObject<Env = Cloudflare.Env> defaults its env generic to the
// ambient, globally-mergeable Cloudflare.Env — the same interface
// wrangler-generated worker-configuration.d.ts files extend with an app's
// real bindings (apps/api/test/env.d.ts already does this for
// TEST_MIGRATIONS). Augmenting it here, rather than declaring a private
// ClientSessionDoEnv interface passed as an explicit generic, is not just
// style: `@cloudflare/vitest-pool-workers`' runInDurableObject<O, R>
// requires O to satisfy `DurableObject<Cloudflare.Env, {}>` exactly — a
// custom, narrower Env generic fails that constraint outright (confirmed by
// tsc, not assumed), because apps/api's own real Env (SESSIONS, MEDIA,
// INBOUND_QUEUE, ...) has to merge with whatever this class declares, not
// be replaced by it.
declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
    }
  }
}

/** design-spec §11: the overall pairing TTL. */
const PAIRING_TTL_MS = 5 * 60_000;

/** §13's health write-through interval when no status transition has
 * occurred — a placeholder pending real tuning once T3.3's alarm cadence
 * (§4.2) exists to drive it. Deliberately conservative (infrequent): D1
 * writes are the expensive side of this throttle, not DO storage. */
const HEALTH_WRITE_THROUGH_INTERVAL_MS = 5 * 60_000;

interface HealthState {
  lastSuccessfulPollAt: number | null;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  healthUpdatedAt: number | null;
  nextPollAt: number | null;
  reauthCooldownUntil: number | null;
}

function defaultHealth(): HealthState {
  return {
    lastSuccessfulPollAt: null,
    consecutiveFailures: 0,
    lastErrorCode: null,
    healthUpdatedAt: null,
    nextPollAt: null,
    reauthCooldownUntil: null,
  };
}

interface PairingSnapshotState {
  pairingSessionId: string;
  expiresAt: number;
  initiatedByUserId: string;
}

interface RateLimitCounters {
  windowStart: number;
  count: number;
}

function errResult<T>(code: WireErrorCode, retryable: boolean, detail?: string): RpcResult<T> {
  return {
    ok: false,
    error: {
      code,
      retryable,
      ...(detail !== undefined ? { detail: redactString(detail) } : {}),
    },
  };
}

function detailFromError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class ClientSessionDO extends DurableObject implements ClientSessionRpc {
  private readonly ready: Promise<void>;

  private incarnation = 0;
  private clientId: string | undefined;
  private status: ClientStatusState = "disconnected";
  private health: HealthState = defaultHealth();
  private pairingSnapshot: PairingSnapshotState | undefined;
  private rateLimitCounters: RateLimitCounters | null = null;
  /** design-spec §4.1 rule 3 / §5's `get_updates_buf`: the opaque long-poll
   * cursor. This task only reserves and rehydrates the slot — T3.3's alarm
   * loop is what actually advances it after every poll cycle. */
  private pollCursor: string | null = null;

  // Heap-only state (design-spec/wire.ts: cannot survive eviction, and this
  // is deliberate, not a gap — see pairing-registry.ts's header).
  private readonly pairingRegistry = new InMemoryPairingRegistry();
  private latestPairingEvent: PairingEvent | undefined;
  private readonly pairingSubscribers = new Set<(event: PairingEvent) => void>();
  private adapter: PlatformAdapter | undefined;
  private adapterFactory: () => PlatformAdapter = () => {
    throw new Error(
      "ClientSessionDO: no PlatformAdapterFactory registered. Production adapter selection (by clients.platform) " +
        "is a later phase's job (Phase 4/5) — tests must call setAdapterFactoryForTesting() first.",
    );
  };

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const storedIncarnation = (await ctx.storage.get<number>("incarnation")) ?? 0;
      this.incarnation = storedIncarnation + 1;
      await ctx.storage.put("incarnation", this.incarnation);

      this.clientId = await ctx.storage.get<string>("clientId");
      this.status = (await ctx.storage.get<ClientStatusState>("status")) ?? "disconnected";
      this.health = (await ctx.storage.get<HealthState>("health")) ?? defaultHealth();
      this.pairingSnapshot = await ctx.storage.get<PairingSnapshotState>("pairingSnapshot");
      this.rateLimitCounters = (await ctx.storage.get<RateLimitCounters>("rateLimitCounters")) ?? null;
      this.pollCursor = (await ctx.storage.get<string>("pollCursor")) ?? null;
    });
  }

  // ==========================================================================
  // Test-only surface — not part of ClientSessionRpc (C1.5). Mirrors
  // packages/adapters/mock's precedent for a clearly-named, clearly-scoped
  // test seam rather than a constructor-injection hack (Cloudflare calls
  // `new ClientSessionDO(ctx, env)` with a fixed signature at runtime, so
  // there is no other seam for swapping in MockAdapter).
  // ==========================================================================

  setAdapterFactoryForTesting(factory: () => PlatformAdapter): void {
    this.adapterFactory = factory;
    this.adapter = undefined;
  }

  /** Forces a status transition without going through connectClient()'s
   * adapter-driven path — e.g. simulating a needs_reauth transition, which
   * in reality only T3.3's alarm loop drives (an errcode -14 poll result),
   * not any RPC this task builds. */
  async setStatusForTesting(status: ClientStatusState): Promise<void> {
    await this.ready;
    await this.setStatus(status);
  }

  async setRateLimitCountersForTesting(counters: RateLimitCounters): Promise<void> {
    await this.ready;
    this.rateLimitCounters = counters;
    await this.ctx.storage.put("rateLimitCounters", counters);
  }

  async setPollCursorForTesting(cursor: string): Promise<void> {
    await this.ready;
    this.pollCursor = cursor;
    await this.ctx.storage.put("pollCursor", cursor);
  }

  async recordHealthEventForTesting(event: { success: boolean; errorCode?: string }): Promise<void> {
    await this.ready;
    if (event.success) {
      this.health.lastSuccessfulPollAt = Date.now();
      this.health.consecutiveFailures = 0;
      this.health.lastErrorCode = null;
    } else {
      this.health.consecutiveFailures += 1;
      this.health.lastErrorCode = event.errorCode ?? null;
    }
    await this.persistHealth(false);
  }

  async getDebugStateForTesting(): Promise<{
    incarnation: number;
    clientId: string | undefined;
    status: ClientStatusState;
    health: HealthState;
    pairingSnapshot: PairingSnapshotState | undefined;
    rateLimitCounters: RateLimitCounters | null;
    pollCursor: string | null;
  }> {
    await this.ready;
    return {
      incarnation: this.incarnation,
      clientId: this.clientId,
      status: this.status,
      health: { ...this.health },
      pairingSnapshot: this.pairingSnapshot,
      rateLimitCounters: this.rateLimitCounters,
      pollCursor: this.pollCursor,
    };
  }

  // ==========================================================================
  // Internal helpers
  // ==========================================================================

  private getOrCreateAdapter(): PlatformAdapter {
    if (!this.adapter) this.adapter = this.adapterFactory();
    return this.adapter;
  }

  /** Every RPC beyond connectClient()/beginPairing() requires an
   * already-known clientId — those two are the only legitimate "first
   * contact" calls (design-spec: pairing and connecting both originate a
   * DO's identity). */
  private clientIdMismatch<T>(clientId: string): RpcResult<T> | null {
    if (this.clientId !== undefined && this.clientId !== clientId) {
      return errResult<T>(
        "client_not_found",
        false,
        "this Durable Object instance is bound to a different clientId",
      );
    }
    if (this.clientId === undefined) {
      return errResult<T>("client_not_found", false, "no client has ever connected on this DO instance");
    }
    return null;
  }

  private async establishClientId(clientId: string): Promise<void> {
    if (this.clientId === undefined) {
      this.clientId = clientId;
      await this.ctx.storage.put("clientId", clientId);
    }
  }

  private async setStatus(state: ClientStatusState): Promise<void> {
    const changed = state !== this.status;
    this.status = state;
    await this.ctx.storage.put("status", state);
    if (this.clientId) {
      await updateClientStatus(this.env.DB, this.clientId, state, Date.now());
    }
    await this.persistHealth(changed);
  }

  /** DO storage is always updated (cheap, must survive eviction
   * unconditionally); the D1 write-through is throttled per T3.2's own
   * "Tests first" (fires on transition and on interval, not per cycle). */
  private async persistHealth(statusChanged: boolean): Promise<void> {
    await this.ctx.storage.put("health", this.health);
    if (!this.clientId) return;
    const due = shouldWriteThroughHealth({
      statusChanged,
      lastWrittenAt: this.health.healthUpdatedAt,
      now: Date.now(),
      intervalMs: HEALTH_WRITE_THROUGH_INTERVAL_MS,
    });
    if (!due) return;
    this.health.healthUpdatedAt = Date.now();
    await this.ctx.storage.put("health", this.health);
    await updateClientHealth(this.env.DB, this.clientId, {
      last_successful_poll_at: this.health.lastSuccessfulPollAt,
      consecutive_failures: this.health.consecutiveFailures,
      last_error_code: this.health.lastErrorCode,
      health_updated_at: this.health.healthUpdatedAt,
    });
  }

  /** Sole consumer of a PairingSession's events (design-spec §11's SSE
   * resume model requires one durable observer feeding a fan-out, not each
   * subscriber re-reading the same single-pass async iterable — see
   * subscribePairing()'s doc comment). Starts from an already-partially-read
   * iterator: beginPairing() pulls the first event itself before returning,
   * so `latestPairingEvent` is never undefined once a caller can reach
   * subscribePairing() for this session. */
  private async consumePairingEvents(
    pairingSessionId: string,
    iterator: AsyncIterator<PairingEvent>,
  ): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await iterator.next();
        if (done) break;
        this.latestPairingEvent = value;
        for (const subscriber of this.pairingSubscribers) subscriber(value);
        if (value.type === "confirmed") {
          await this.setStatus("connected");
        } else if (value.type === "failed") {
          await this.setStatus("disconnected");
        }
      }
    } catch (e) {
      SafeLogger.error("ClientSessionDO: pairing event stream ended abnormally", {
        detail: detailFromError(e),
      });
    } finally {
      this.pairingRegistry.delete(pairingSessionId);
      this.pairingSnapshot = undefined;
      await this.ctx.storage.delete("pairingSnapshot");
    }
  }

  // ==========================================================================
  // ClientSessionRpc (C1.5)
  // ==========================================================================

  async connectClient(args: ConnectArgs): Promise<RpcResult<ConnectOk>> {
    await this.ready;
    if (this.clientId !== undefined && this.clientId !== args.clientId) {
      return errResult("client_not_found", false, "this Durable Object instance is bound to a different clientId");
    }
    await this.establishClientId(args.clientId);

    const row = await getClient(this.env.DB, args.clientId);
    if (!row) return errResult("client_not_found", false);
    if (!row.credential_blob || !row.key_id) {
      return errResult(
        "client_wrong_state",
        false,
        "client has no stored credentials — pair via beginPairing() first",
      );
    }

    const adapter = this.getOrCreateAdapter();
    const blob: EncryptedBlob = { ciphertext: new Uint8Array(row.credential_blob), keyId: row.key_id };
    let status: ClientStatus;
    try {
      status = await adapter.connect(blob);
    } catch (e) {
      return errResult("platform_rejected", true, detailFromError(e));
    }

    await this.setStatus(status.state);
    return { ok: true, status, incarnation: this.incarnation };
  }

  async disconnect(args: DisconnectArgs): Promise<RpcResult<DisconnectOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<DisconnectOk>(args.clientId);
    if (mismatch) return mismatch;

    if (this.adapter) {
      try {
        await this.adapter.disconnect();
      } catch (e) {
        SafeLogger.warn("ClientSessionDO: adapter.disconnect() threw, proceeding anyway", {
          detail: detailFromError(e),
        });
      }
    }

    // Only a real user-initiated removal changes status — `idle` (§4.2 cost
    // ladder) and `shutdown` are DO-lifecycle events the client stays
    // logically "connected" through (DisconnectArgs's own doc comment).
    if (args.reason === "user_removed") {
      await this.setStatus("disconnected");
    }
    return { ok: true, status: { state: this.status, updatedAt: Date.now() } };
  }

  async send(args: SendArgs): Promise<RpcResult<SendOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<SendOk>(args.clientId);
    if (mismatch) return mismatch;

    if (this.status === "needs_reauth") {
      return errResult("client_needs_reauth", false, "queued sends fail fast during the reauth cooldown (§11)");
    }
    if (this.status !== "connected") {
      return errResult("client_wrong_state", false, `cannot send while client status is "${this.status}"`);
    }

    const existing = await getMessageByIdempotencyKey(this.env.DB, args.clientId, args.idempotencyKey);
    if (existing) {
      return {
        ok: true,
        messageId: existing.id,
        externalId: existing.external_id ?? undefined,
        sentAt: existing.sent_at,
        deduplicated: true,
        queued: existing.status === "queued",
      };
    }

    const conversation = await getConversation(this.env.DB, args.conversationId);
    if (!conversation) return errResult("malformed", false, "unknown conversationId");

    const adapter = this.getOrCreateAdapter();
    const messageId = crypto.randomUUID();
    try {
      const receipt = await adapter.sendMessage(conversation.external_id, args.content, args.idempotencyKey);
      await insertMessage(this.env.DB, {
        id: messageId,
        conversation_id: args.conversationId,
        client_id: args.clientId,
        direction: "outbound",
        content_type: args.content.type,
        body: args.content.type === "text" ? args.content.text : null,
        attachment_id: args.content.type === "text" ? null : (args.content.attachment.id ?? null),
        external_id: receipt.externalId ?? null,
        idempotency_key: args.idempotencyKey,
        sent_at: receipt.sentAt,
        status: "sent",
        created_at: Date.now(),
      });
      return {
        ok: true,
        messageId,
        externalId: receipt.externalId,
        sentAt: receipt.sentAt,
        deduplicated: false,
        queued: false,
      };
    } catch (e) {
      return errResult("platform_rejected", true, detailFromError(e));
    }
  }

  async setTyping(args: SetTypingArgs): Promise<RpcResult<SetTypingOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<SetTypingOk>(args.clientId);
    if (mismatch) return mismatch;

    const adapter = this.getOrCreateAdapter();
    if (!adapter.capabilities.typing) {
      return errResult("capability_unsupported", false, "typing");
    }
    const conversation = await getConversation(this.env.DB, args.conversationId);
    if (!conversation) return errResult("malformed", false, "unknown conversationId");

    try {
      await adapter.setTyping(conversation.external_id, args.on);
    } catch (e) {
      return errResult("platform_rejected", true, detailFromError(e));
    }
    return { ok: true };
  }

  async getHealth(args: { clientId: string }): Promise<RpcResult<GetHealthOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<GetHealthOk>(args.clientId);
    if (mismatch) return mismatch;

    const health: ClientHealth = {
      clientId: args.clientId,
      status: this.status,
      lastSuccessfulPollAt: this.health.lastSuccessfulPollAt,
      consecutiveFailures: this.health.consecutiveFailures,
      lastErrorCode: this.health.lastErrorCode,
      healthUpdatedAt: this.health.healthUpdatedAt,
      nextPollAt: this.health.nextPollAt,
      incarnation: this.incarnation,
      reauthCooldownUntil: this.health.reauthCooldownUntil,
    };
    return { ok: true, health };
  }

  async beginPairing(args: BeginPairingArgs): Promise<RpcResult<BeginPairingOk>> {
    await this.ready;
    if (this.clientId !== undefined && this.clientId !== args.clientId) {
      return errResult("client_not_found", false, "this Durable Object instance is bound to a different clientId");
    }
    await this.establishClientId(args.clientId);

    const adapter = this.getOrCreateAdapter();
    let session;
    try {
      session = await adapter.beginPairing();
    } catch (e) {
      return errResult("platform_rejected", true, detailFromError(e));
    }

    const pairingSessionId = crypto.randomUUID();
    this.pairingRegistry.set(pairingSessionId, session);

    // Pull the first event ourselves before returning, so latestPairingEvent
    // (subscribePairing()'s snapshot source) is never undefined for a
    // caller that subscribes immediately after beginPairing() resolves.
    const iterator = (session.events as AsyncIterable<PairingEvent>)[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (!first.done) {
      this.latestPairingEvent = first.value;
      if (first.value.type === "confirmed") await this.setStatus("connected");
      else if (first.value.type === "failed") await this.setStatus("disconnected");
    }
    // Deliberately NOT ctx.waitUntil(): a verify-code wait can block on
    // human input for up to the full pairing TTL, and waitUntil's contract
    // is "keep this DO alive until this settles" — exactly what would make
    // an eviction mid-pairing (a real, accepted scenario per this file's
    // and wire.ts's own header comments) hang waiting on a promise that may
    // never resolve, instead of the DO simply orphaning the attempt.
    void this.consumePairingEvents(pairingSessionId, iterator);

    const expiresAt = Date.now() + PAIRING_TTL_MS;
    this.pairingSnapshot = { pairingSessionId, expiresAt, initiatedByUserId: args.initiatedByUserId };
    await this.ctx.storage.put("pairingSnapshot", this.pairingSnapshot);
    await this.setStatus("pairing");

    return { ok: true, pairingSessionId, expiresAt };
  }

  async submitVerifyCode(args: SubmitVerifyCodeArgs): Promise<RpcResult<SubmitVerifyCodeOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<SubmitVerifyCodeOk>(args.clientId);
    if (mismatch) return mismatch;
    return forwardSubmitVerifyCode(this.pairingRegistry, args);
  }

  /**
   * design-spec §11 / pairing-events.ts's PAIRING_SSE_RESUME_SEMANTICS:
   * "state-snapshot-on-reconnect, no byte-offset resume." A PairingSession's
   * `events` is a single-pass async iterable (consuming it advances it for
   * every reader), so a second subscriber cannot just re-read the same
   * iterable from the start — consumePairingEvents() is this DO's one
   * durable reader, and every subscriber gets the latest observed event as
   * an immediate snapshot plus a live feed of whatever comes after.
   *
   * NOT implemented here (T5.2's job, the pairing reducer, not this
   * skeleton): TTL-driven auto-close independent of a terminal event
   * (C1.5b's "or at the pairing TTL, whichever is first" close condition).
   * This stream closes on `confirmed`/`failed` only.
   */
  async subscribePairing(args: SubscribePairingArgs): Promise<RpcResult<SubscribePairingOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<SubscribePairingOk>(args.clientId);
    if (mismatch) return mismatch;

    const session = this.pairingRegistry.get(args.pairingSessionId);
    if (!session || !this.latestPairingEvent) {
      return errResult("pairing_session_not_found", false);
    }
    const snapshot = this.latestPairingEvent;

    let unsubscribe: (() => void) | undefined;
    const events = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const onEvent = (event: PairingEvent) => {
          controller.enqueue(encodePairingStreamLine(event));
          if (event.type === "confirmed" || event.type === "failed") {
            controller.close();
            unsubscribe?.();
          }
        };
        this.pairingSubscribers.add(onEvent);
        unsubscribe = () => this.pairingSubscribers.delete(onEvent);
      },
      cancel: () => {
        unsubscribe?.();
      },
    });

    return { ok: true, snapshot, events };
  }

  async listContactsLive(args: {
    clientId: string;
    conversationId: string;
  }): Promise<RpcResult<{ contacts: Contact[] }>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<{ contacts: Contact[] }>(args.clientId);
    if (mismatch) return mismatch;

    const adapter = this.getOrCreateAdapter();
    if (!adapter.capabilities.roster) {
      return errResult("capability_unsupported", false, "roster");
    }
    const conversation = await getConversation(this.env.DB, args.conversationId);
    if (!conversation) return errResult("malformed", false, "unknown conversationId");

    try {
      const contacts = await adapter.listContacts(conversation.external_id);
      return { ok: true, contacts };
    } catch (e) {
      return errResult("platform_rejected", true, detailFromError(e));
    }
  }
}
