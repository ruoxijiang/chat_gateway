// ClientSessionDO (T3.2) — implements contract C1.5 (RPC shapes).
// design-spec §4 ("one Durable Object per connected platform client... the
// API Worker never talks to a platform directly; it always routes through
// the owning client's DO by ID"), §4.1 rule 3 (persist opaque cursor state
// to the DO's own storage), §10 (DO storage for pairing-flow state and
// rate-limit counters), §13 (per-client health).
//
// Skeleton scope (plan T3.2): the RPC surface, storage layout, and
// constructor rehydration (including the incarnation counter S0.3 relies
// on). Alarm-driven poll loop: T3.3. NOT this task's job: outbound queue
// retry/backoff (T4.4), the
// full pairing state-machine reducer (T5.2) — this class implements just
// enough of `subscribePairing`'s snapshot+live-stream semantics to satisfy
// C1.5b's documented resume model (pairing-events.ts's
// PAIRING_SSE_RESUME_SEMANTICS), not T5.2's fuller reducer. Rate-limit
// counters get a storage slot proven to survive eviction (this task's own
// "Tests first" bullet) but no policy — that's T6.3's job, which the plan
// itself lists as depending on T3.2, not the reverse.
import { DurableObject } from "cloudflare:workers";
import { PlatformSendRejectedError } from "@chat-gateway/contracts/adapter";
import type {
  AttachmentRef,
  ClientStatus,
  ClientStatusState,
  Contact,
  EncryptedBlob,
  InboundMessage,
  OutboundContent,
  Platform,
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
  InboundEventEnvelope,
  MarkOutboundSendFailedArgs,
  MarkOutboundSendFailedOk,
  OutboundSendEnvelope,
  RegisterInterestArgs,
  RegisterInterestOk,
  RetryOutboundSendArgs,
  RetryOutboundSendOk,
  RpcResult,
  SendArgs,
  SendOk,
  SetTypingArgs,
  SetTypingOk,
  SetWebhookInterestArgs,
  SetWebhookInterestOk,
  SubmitVerifyCodeArgs,
  SubmitVerifyCodeOk,
  SubscribePairingArgs,
  SubscribePairingOk,
  WireError,
  UploadMediaArgs,
  UploadMediaOk,
  WireErrorCode,
} from "@chat-gateway/contracts/wire";
import {
  encodePairingStreamLine,
  forwardSubmitVerifyCode,
  WIRE_VERSION,
} from "@chat-gateway/contracts/wire";
import {
  getClient,
  getAttachment,
  getConversation,
  listActiveWebhookSubscriptions,
  getMessageByIdempotencyKey,
  insertMessage,
  markOutboundFailedIfQueued,
  markOutboundSentIfQueued,
  updateClientHealth,
  updateClientStatus,
  updateAttachmentPlatformRef,
} from "../db/repository.js";
import type { ClientRow } from "../db/schema-types.js";
import { decrypt, rotateCredentialKey } from "../crypto/decrypt.js";
import { encryptCredential } from "../crypto/encrypt.js";
import { currentKeyIdFromWorkerSecrets, keyRingFromWorkerSecrets, type KeyRing } from "../crypto/key-ring.js";
import { redactString } from "../redact/redact.js";
import { SafeLogger } from "../redact/safe-logger.js";
import { shouldWriteThroughHealth } from "./health-throttle.js";
import { withMediaTransfer } from "../media/r2-stream.js";
import { MAX_MEDIA_BYTES, MAX_INLINE_MEDIA_BYTES } from "@chat-gateway/contracts/media";
import { InMemoryPairingRegistry } from "./pairing-registry.js";
import { ACTIVE_INTERACTION_TTL_MS, nextPollPlan, type InterestState, type PollSchedulerState } from "./poll-scheduler.js";
import {
  DEFAULT_SEND_RATE_LIMIT,
  takeSendPermit,
  type SendRateLimitCounters,
} from "./send-rate-limiter.js";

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
      /** T3.4: the DO producer side of the inbound event path (§10). Body
       *  is a JSON-stringified `InboundEventEnvelope`, sent with
       *  `contentType: "text"` rather than the default "json" — see
       *  `enqueueInboundEvent`'s comment for why: `DeadLetterEnvelope.
       *  payload.raw` (wire.ts) is specified as "the original body bytes",
       *  which only means something distinct from `JSON.stringify(decoded)`
       *  if the wire body really is bytes/text, not an already-deserialized
       *  object Cloudflare's default JSON content type would hand the
       *  consumer instead. */
      INBOUND_QUEUE: Queue<string>;
      /** T4.4: the DO producer side of the outbound retry/backoff path
       *  (§10). `executeSend()`'s fallback when an inline
       *  `adapter.sendMessage()` attempt fails — the message row is
       *  inserted `status: 'queued'` and an `OutboundSendEnvelope` is
       *  pushed here rather than surfacing `platform_rejected` to the
       *  caller immediately. Same `contentType: "text"` reasoning as
       *  `INBOUND_QUEUE` above. */
      OUTBOUND_QUEUE: Queue<string>;
      /** T5.6 producer for client lifecycle transitions; T6.1 consumes it
       * into subscription-specific signed webhooks. */
      CLIENT_EVENTS_QUEUE: Queue<string>;
      /** T6.1's explicit structured-DLQ destination for lifecycle events. */
      CLIENT_EVENTS_DLQ: Queue<string>;
      /** Absolute origin for T6.1 lifecycle-webhook deep links. */
      UI_ORIGIN: string;
      /** T11.3: compact, queryable alarm-wall-time telemetry. The scheduled
       * monitor queries it to estimate the §4.2 duration trend; it contains
       * only a gateway client ID, a fixed event name, and a duration. */
      OBSERVABILITY: AnalyticsEngineDataset;
      /** The owning DO reads a persisted attachment only when a platform
       * requires recipient-bound media preparation immediately before send.
       * The API worker still owns the initial upload/R2 write. */
      MEDIA: R2Bucket;
    }
  }
}

/** design-spec §11: the overall pairing TTL. */
const PAIRING_TTL_MS = 5 * 60_000;

/** iLink's visible chat-header connection state decays after a few minutes.
 * Refresh it more often than an idle poll without turning idle polling itself
 * into a fixed hot loop. */
const WECHAT_PRESENCE_REFRESH_MS = 2 * 60_000;

/** §13's health write-through interval when no status transition has
 * occurred — a placeholder pending real tuning once T3.3's alarm cadence
 * (§4.2) exists to drive it. Deliberately conservative (infrequent): D1
 * writes are the expensive side of this throttle, not DO storage. */
const HEALTH_WRITE_THROUGH_INTERVAL_MS = 5 * 60_000;
const REAUTH_COOLDOWN_MS = 60 * 60_000;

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

/** A terminal pairing event must outlive the heap-only PairingSession long
 * enough for the browser's post-create/re-pair EventSource to attach. */
interface PersistedPairingEvent {
  pairingSessionId: string;
  event: PairingEvent;
}

type RateLimitCounters = SendRateLimitCounters;

interface PendingReauthEvent {
  eventId: string;
  occurredAt: number;
  clientId: string;
  userId: string;
  platform: "wechat" | "whatsapp" | "telegram";
  lastErrorCode: string | null;
  reauthCooldownUntil: number;
}

function errResult<T>(code: WireErrorCode, retryable: boolean, detail?: string, publicDetail?: string): RpcResult<T> {
  return {
    ok: false,
    error: {
      code,
      retryable,
      ...(detail !== undefined ? { detail: redactString(detail) } : {}),
      ...(publicDetail !== undefined ? { publicDetail: redactString(publicDetail).slice(0, 512) } : {}),
    },
  };
}

function detailFromError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Only provider rejections have a useful user-facing detail. Never expose
 * arbitrary storage/transport exception text or raw upstream `errmsg`
 * through OAuth-readable message history: a provider error may echo opaque
 * request material. The full redacted diagnostic remains in the DLQ. */
function publicOutboundFailureDetail(failure: WireError): string | null {
  if (failure.code !== "platform_rejected" || !failure.publicDetail) return null;
  return redactString(failure.publicDetail).replace(/[\r\n\t]/g, " ").slice(0, 512);
}

/** The `content_type`/`body`/`attachment_id`/`caption` mapping shared by
 * both `insertMessage()` call sites on the outbound path — the immediate-
 * success insert in `executeSend()` and the `status: 'queued'` fallback
 * insert in `enqueueOutboundRetry()` (T4.4) — factored out once both
 * existed, so the two never drift on how an `OutboundContent` maps to
 * `messages` columns. */
function outboundContentFields(
  content: OutboundContent,
): Pick<Parameters<typeof insertMessage>[1], "content_type" | "body" | "attachment_id" | "caption"> {
  if (content.type === "text") {
    return { content_type: "text", body: content.text, attachment_id: null, caption: null };
  }
  return {
    content_type: content.type,
    body: null,
    attachment_id: content.attachment.id ?? null,
    caption: content.caption ?? null,
  };
}

export class ClientSessionDO extends DurableObject implements ClientSessionRpc {
  private readonly ready: Promise<void>;

  private incarnation = 0;
  private clientId: string | undefined;
  /** T3.4: denormalised onto every InboundEventEnvelope so the queue
   * consumer can fan out webhooks without a `clients` lookup (wire.ts's
   * own comment on `InboundEventEnvelope.userId`). Cached here (and
   * persisted) rather than re-read from D1 per inbound message — see
   * `resolveUserId()`. */
  private userId: string | undefined;
  private status: ClientStatusState = "disconnected";
  private health: HealthState = defaultHealth();
  private pairingSnapshot: PairingSnapshotState | undefined;
  private rateLimitCounters: RateLimitCounters | null = null;
  /** Durable FIFO: a distinct transition must never overwrite an earlier
   * undelivered lifecycle event during a queue outage. */
  private pendingReauthEvents: PendingReauthEvent[] = [];
  /** design-spec §4.1 rule 3 / §5's `get_updates_buf`: the opaque long-poll
   * cursor, advanced and persisted after every poll cycle by `alarm()`
   * (T3.3). */
  private pollCursor: string | null = null;
  /** T3.3: design-spec §4.2's interest TTL — `registerInterest()`'s only
   * effect. `null` = no active registration (idle tier applies). */
  private interestExpiresAt: number | null = null;

  /** Monotonically advances only when a connected client's interaction
   * registration has armed an immediate wake. An already-running alarm uses
   * it to avoid overwriting that wake with a stale rearm deadline after an
   * await. Heap-local is sufficient: it protects only concurrent methods in
   * this incarnation; the interest expiry and alarm themselves are durable. */
  private interestWakeGeneration = 0;
  /** T6.2: a durable subscription is an interest source with no TTL. It is
   * maintained only by the API subscription lifecycle service, separately
   * from transient REST/MCP `registerInterest()` leases. */
  private webhookInterest = false;

  // Heap-only state (design-spec/wire.ts: cannot survive eviction, and this
  // is deliberate, not a gap — see pairing-registry.ts's header).
  private readonly pairingRegistry = new InMemoryPairingRegistry();
  /** A synchronous beginPairing reservation exists before adapter.beginPairing
   * can yield a live PairingSession into the registry. It is heap-only on
   * purpose: its absence after eviction is what distinguishes an orphaned
   * persisted snapshot (safe to replace) from a concurrent live start. */
  private pairingStartInFlight: string | undefined;
  private latestPairingEvent: PairingEvent | undefined;
  private latestPairingEventSessionId: string | undefined;
  private readonly pairingSubscribers = new Set<(event: PairingEvent) => void>();
  /** Several RPC continuations can observe an expired snapshot while
   * `session.abort()` is awaiting. Make the terminal timeout transition
   * single-flight so subscribers never receive duplicate `failed` events. */
  private pairingExpiryInFlight: Promise<boolean> | undefined;
  private adapter: PlatformAdapter | undefined;
  /** A capability/health read may create an adapter without decrypting an
   * unhealthy credential so the owner can re-pair. Authenticated operations
   * hydrate it lazily before use. */
  private adapterCredentialsRestored = false;
  /** A credential restore can decrypt asynchronously. A re-pair waits for a
   * pre-existing restore before it installs a replacement token, preventing
   * an older restore from winning that race afterward. */
  private adapterCredentialRestoreInFlight: Promise<void> | undefined;
  private adapterCredentialGeneration = 0;
  /** Async platform selection reads D1. Keep that whole creation path
   * single-flight so concurrent RPC continuations never subscribe two
   * adapters to the same client session. */
  private adapterInitialization: Promise<PlatformAdapter> | undefined;
  /** send()'s single-flight guard (review round 1, T3.2): the DB dedup
   * check, adapter.sendMessage(), and insertMessage() span multiple
   * `await`s, and Workers RPC lets a second call's continuation run while
   * the first is suspended — so two `send()`s carrying the same
   * idempotencyKey (a client retry, exactly the case the key exists to
   * protect against) could otherwise both pass the "no existing row" check
   * and both reach the real platform before either insert lands. Keyed on
   * idempotencyKey alone, not clientId+idempotencyKey, because one DO
   * instance only ever serves one clientId (design-spec §4). */
  private readonly inFlightSends = new Map<string, Promise<RpcResult<SendOk>>>();
  /** `retryOutboundSend()`'s single-flight guard (T4.4) — same reasoning as
   * `inFlightSends` above, a separate map because the two RPCs return
   * different `Ok` shapes and are never in flight for the same
   * idempotencyKey at the same time in practice (a key reaches
   * `retryOutboundSend` only after `send()`'s own attempt already
   * completed and inserted the `queued` row). */
  private readonly inFlightRetries = new Map<string, Promise<RpcResult<RetryOutboundSendOk>>>();
  /** Serializes the read/modify/write permit transaction. DO methods can
   * interleave at awaits, so storage's read-your-writes guarantee alone is
   * insufficient for two different idempotency keys arriving together. */
  private rateLimitUpdateChain: Promise<void> = Promise.resolve();
  /** Status transitions can await adapter/user/outbox work. Serialize the
   * whole transition—not just a storage write—so a stale poll result cannot
   * overwrite a concurrent disconnect or reconnect once it resumes. */
  private statusTransitionChain: Promise<void> = Promise.resolve();
  /** Test seam for the fallible D1 half of a status transition. The durable
   * outbox must be recorded before this writer runs (T6.4). */
  private clientStatusWriter: typeof updateClientStatus = updateClientStatus;
  private adapterFactory: (platform: Platform) => PlatformAdapter = () => {
    throw new Error(
      "ClientSessionDO: no PlatformAdapterFactory registered. A production subclass must call " +
        "configureAdapterFactory() from its own constructor (apps/api/src/client-session-do.ts) " +
        "before any RPC that touches the adapter — tests call the same method directly.",
    );
  };
  /** T3.4: how many inbound events this incarnation has enqueued so far —
   * `EnvelopeProducer.cycle`'s stand-in until T3.3's real alarm-driven poll
   * loop exists to supply an actual poll-cycle number (design-spec §4.1).
   * Deliberately in-memory only and NOT persisted: `cycle` is documented as
   * scoped "within that incarnation" (wire.ts), so resetting it to 0 on
   * every eviction/reincarnation is correct, not a gap — `incarnation`
   * (which IS persisted) is what disambiguates envelopes across an
   * eviction, per that same comment. */
  private inboundEventCycle = 0;
  /** Test-only override for the real `env.INBOUND_QUEUE` binding — same
   * seam pattern as `adapterFactory` above (Cloudflare calls `new
   * ClientSessionDO(ctx, env)` with a fixed signature, so there is no other
   * way to inject a fake collaborator for a unit test). `Pick<Queue<string>,
   * "send">` rather than the full `Queue` interface: nothing here needs
   * `sendBatch`/`metrics`, so a bare `{ send }` object is all
   * `setQueueForTesting()` needs to accept. */
  private queueOverride: Pick<Queue<string>, "send"> | undefined;
  /** T4.4: same seam, for `env.OUTBOUND_QUEUE` — see `queueOverride`'s
   * header. Separate field (not a shared map keyed by queue name) because
   * there are exactly two queues this DO ever produces to and a map would
   * only add an unchecked string key for no benefit. */
  private outboundQueueOverride: Pick<Queue<string>, "send"> | undefined;
  private clientEventsQueueOverride: Pick<Queue<string>, "send"> | undefined;
  /** Test seam for T11.3's compact DO-duration telemetry. */
  private observabilityOverride: Pick<AnalyticsEngineDataset, "writeDataPoint"> | undefined;
  /** Test seam for encrypted attachment-reference assertions. Production uses
   * the Worker secret exclusively; tests must not need to mutate `env`. */
  private mediaKeyRingOverride: KeyRing | undefined;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const storedIncarnation = (await ctx.storage.get<number>("incarnation")) ?? 0;
      this.incarnation = storedIncarnation + 1;
      await ctx.storage.put("incarnation", this.incarnation);

      this.clientId = await ctx.storage.get<string>("clientId");
      this.userId = await ctx.storage.get<string>("userId");
      this.status = (await ctx.storage.get<ClientStatusState>("status")) ?? "disconnected";
      this.health = (await ctx.storage.get<HealthState>("health")) ?? defaultHealth();
      this.pairingSnapshot = await ctx.storage.get<PairingSnapshotState>("pairingSnapshot");
      const latestPairingEvent = await ctx.storage.get<PersistedPairingEvent>("pairingLatestEvent");
      this.latestPairingEvent = latestPairingEvent?.event;
      this.latestPairingEventSessionId = latestPairingEvent?.pairingSessionId;
      this.rateLimitCounters = (await ctx.storage.get<RateLimitCounters>("rateLimitCounters")) ?? null;
      this.pendingReauthEvents = (await ctx.storage.get<PendingReauthEvent[]>("pendingReauthEvents")) ?? [];
      this.pollCursor = (await ctx.storage.get<string>("pollCursor")) ?? null;
      this.interestExpiresAt = (await ctx.storage.get<number>("interestExpiresAt")) ?? null;
      this.webhookInterest = (await ctx.storage.get<boolean>("webhookInterest")) ?? false;
    });
  }

  /**
   * The adapter-selection seam — used by both a production subclass and
   * tests, not "test-only" despite this method having originally been named
   * `setAdapterFactoryForTesting` (T4.2 review: Cloudflare calls `new
   * ClientSessionDO(ctx, env)` with a fixed signature at runtime, so there is
   * no constructor-injection point from outside this class — but a *subclass*
   * IS a real seam, and is exactly what apps/api/src/client-session-do.ts
   * uses this method for: its constructor calls this once, immediately after
   * `super()`, to select the concrete adapter from the persisted client
   * platform. Core deliberately does not import any adapter package.
   * `packages/core` cannot default to `MockAdapter` itself:
   * `@chat-gateway/adapter-mock` already depends on `@chat-gateway/core`
   * (its own package.json), so the reverse edge would be a circular
   * workspace dependency — the subclass, in `apps/api` (which can depend on
   * both), is the only place this composition can live without restructuring
   * package boundaries.
   */
  configureAdapterFactory(factory: (platform: Platform) => PlatformAdapter): void {
    this.adapterFactory = factory;
    this.adapter = undefined;
    this.adapterCredentialsRestored = false;
    this.adapterCredentialRestoreInFlight = undefined;
    this.adapterCredentialGeneration += 1;
    this.adapterInitialization = undefined;
  }

  // ==========================================================================
  // Test-only surface — not part of ClientSessionRpc (C1.5), and (unlike
  // configureAdapterFactory above) genuinely never called by production code.
  // ==========================================================================

  /** T3.4: overrides `env.INBOUND_QUEUE` for a test — see `queueOverride`'s
   * header. */
  setQueueForTesting(queue: Pick<Queue<string>, "send">): void {
    this.queueOverride = queue;
  }

  /** T4.4: overrides `env.OUTBOUND_QUEUE` for a test — see
   * `outboundQueueOverride`'s header. */
  setOutboundQueueForTesting(queue: Pick<Queue<string>, "send">): void {
    this.outboundQueueOverride = queue;
  }

  setClientEventsQueueForTesting(queue: Pick<Queue<string>, "send">): void {
    this.clientEventsQueueOverride = queue;
  }

  setClientStatusWriterForTesting(writer: typeof updateClientStatus): void {
    this.clientStatusWriter = writer;
  }

  setMediaKeyRingForTesting(keyRing: KeyRing): void {
    this.mediaKeyRingOverride = keyRing;
  }

  /** Forces a status transition without going through connectClient()'s
   * adapter-driven path — e.g. simulating a needs_reauth transition, which
   * in reality only T3.3's alarm loop drives (an errcode -14 poll result),
   * not any RPC this task builds. */
  async setStatusForTesting(status: ClientStatusState): Promise<void> {
    await this.ready;
    // Existing tests use this to place a client in a state without
    // synthesising the real upstream transition prerequisites (notably the
    // reauth cooldown). Production calls retain the required outbox event.
    await this.setStatus(status, { emitReauthEvent: false });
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

  /** Sets the interest TTL directly, without registerInterest()'s
   * "wake the alarm right now" side effect (deliberately, unlike the real
   * RPC — an alarm armed at `Date.now()` fires almost immediately via
   * Miniflare's own background alarm delivery, racing any test that wants
   * to control exactly when `alarm()` runs via `runDurableObjectAlarm()`).
   * Lets a test select the hot/idle tier deterministically. */
  async setInterestForTesting(expiresAt: number | null): Promise<void> {
    await this.ready;
    this.interestExpiresAt = expiresAt;
    await this.ctx.storage.put("interestExpiresAt", expiresAt);
  }

  /** Forces a (possibly already-expired) pairing snapshot into place without
   * going through beginPairing() — lets a test reach beginPairing()'s
   * TTL-expiry/abandoned-snapshot branch without waiting out the real
   * 5-minute TTL (review round 2, T3.2). */
  async setPairingSnapshotForTesting(snapshot: PairingSnapshotState): Promise<void> {
    await this.ready;
    this.pairingSnapshot = snapshot;
    await this.ctx.storage.put("pairingSnapshot", snapshot);
  }

  /** Places the DO in the narrow terminal-observed/cleanup-pending window
   * so the reconnect contract can be tested without pausing a real DO RPC
   * midway through its status transition. */
  async setLatestPairingEventForTesting(event: PairingEvent): Promise<void> {
    await this.ready;
    this.latestPairingEvent = event;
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

  async retryPendingClientEventsForTesting(): Promise<void> {
    await this.ready;
    await this.flushNeedsReauthEvent();
  }

  async getDebugStateForTesting(): Promise<{
    incarnation: number;
    clientId: string | undefined;
    status: ClientStatusState;
    health: HealthState;
    pairingSnapshot: PairingSnapshotState | undefined;
    rateLimitCounters: RateLimitCounters | null;
    pollCursor: string | null;
    interestExpiresAt: number | null;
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
      interestExpiresAt: this.interestExpiresAt,
    };
  }

  // ==========================================================================
  // Internal helpers
  // ==========================================================================

  /** Persist a bounded transient-interest lease and promptly re-plan a live
   * client. Shared by the public registration RPC and the accepted-inbound
   * callback so both sources have identical wake-up semantics. */
  private async setInterestExpiry(ttlMs: number): Promise<void> {
    const now = Date.now();
    this.interestExpiresAt = now + ttlMs;
    await this.ctx.storage.put("interestExpiresAt", this.interestExpiresAt);
    // Wake a currently-idle client onto hot cadence right away rather
    // than waiting out whatever (possibly multi-minute) alarm is already
    // armed. A no-op if the client isn't connected — setStatus() owns
    // arming/cancelling the alarm for that case.
    if (this.status === "connected") {
      // A WeChat presence refresh runs before any poll while nextPollAt is
      // still in the future. Mark the existing idle deadline due as part of
      // the same durable transition, otherwise an immediate wake merely
      // refreshes presence and re-arms the old idle poll deadline.
      this.health.nextPollAt = now;
      await this.persistHealth(false);
      this.interestWakeGeneration += 1;
      await this.ctx.storage.setAlarm(now);
    }
  }

  /** `nextPollPlan`'s two mutable inputs, read live off DO state every time
   * — never snapshotted and reused across an `await` (review round 1,
   * T3.3: a snapshot taken before `alarm()`'s cycle loop went stale by the
   * time the loop's own rearm plan needed it, since another RPC can run to
   * completion on this instance while the loop is suspended on an await).
   * Also the single place these two object shapes get constructed, so
   * `poll-scheduler.ts`'s own claim to be "the executable form of the
   * table, not a second source of truth" has one real call-site pattern to
   * back it, not three ad hoc ones. */
  private schedulerState(): PollSchedulerState {
    return { consecutiveFailures: this.health.consecutiveFailures };
  }

  private interestState(): InterestState {
    // `nextPollPlan` intentionally understands only an expiry timestamp.
    // A webhook attachment is durable until explicitly detached, so map it
    // to the largest safe future timestamp rather than inventing a second
    // ladder implementation or a lease that can quietly expire.
    return { expiresAt: this.webhookInterest ? Number.MAX_SAFE_INTEGER : this.interestExpiresAt };
  }

  /** Atomically takes a platform-send permit. The override lives on the
   * client row so an operator can lower a problematic account without a
   * deploy; absence deliberately means the conservative global default. */
  private async takeOutboundSendPermit(): Promise<WireError | undefined> {
    let error: WireError | undefined;
    const transaction = this.rateLimitUpdateChain.then(async () => {
      if (!this.clientId) throw new Error("send rate-limit requested before a client id was established");
      const client = await getClient(this.env.DB, this.clientId);
      if (!client) throw new Error("send rate-limit requested for a client that does not exist");
      const decision = takeSendPermit(this.rateLimitCounters, {
        ...DEFAULT_SEND_RATE_LIMIT,
        maxSends: client.send_rate_limit_per_minute ?? DEFAULT_SEND_RATE_LIMIT.maxSends,
      }, Date.now());
      // Persist both a permitted and rejected decision: the latter may have
      // crossed a window boundary, and recovery/eviction must calculate the
      // same Retry-After from the current window state.
      this.rateLimitCounters = decision.counters;
      await this.ctx.storage.put("rateLimitCounters", decision.counters);
      if (!decision.allowed) {
        error = {
          code: "rate_limited",
          retryable: true,
          retryAfterMs: decision.retryAfterMs,
          detail: "per-client outbound send limit reached",
        };
      }
    });
    this.rateLimitUpdateChain = transaction.catch(() => undefined);
    await transaction;
    return error;
  }

  /**
   * Webhook lifecycle fan-out is deliberately eager so a subscription change
   * takes effect immediately. D1 nevertheless remains the source of truth:
   * a worker can commit the subscription mutation and then lose its RPC to
   * this DO. Reconcile at the durable boundaries below so that partial
   * fan-out failure converges instead of leaving a client hot (or idle)
   * indefinitely.
   */
  private async reconcileWebhookInterestFromD1(): Promise<boolean> {
    const userId = await this.resolveUserId();
    if (!userId) return false;
    const attached = (await listActiveWebhookSubscriptions(this.env.DB, userId)).length > 0;
    if (attached === this.webhookInterest) return false;

    this.webhookInterest = attached;
    await this.ctx.storage.put("webhookInterest", attached);
    SafeLogger.info("ClientSessionDO: reconciled webhook subscription interest", {
      clientId: this.clientId,
      attached,
    });
    return true;
  }

  /** Reconcile before an externally-observable health read and immediately
   * re-plan the durable alarm at the corrected cadence. The connected
   * transition and an already-firing alarm each own their normal scheduling,
   * so they call the lower-level reconciliation directly. */
  private async reconcileWebhookInterestAndRearm(): Promise<void> {
    if (!await this.reconcileWebhookInterestFromD1() || this.status !== "connected") return;
    const nextPollAt = Date.now() + nextPollPlan(
      this.schedulerState(),
      Date.now(),
      this.interestState(),
    ).cadenceMs;
    this.health.nextPollAt = nextPollAt;
    await this.persistHealth(false);
    if (this.status === "connected") await this.ctx.storage.setAlarm(this.nextWakeAt(nextPollAt));
  }

  private nextWakeAt(nextPollAt: number): number {
    return this.isWechatPresenceRefresher(this.adapter)
      ? Math.min(nextPollAt, Date.now() + WECHAT_PRESENCE_REFRESH_MS)
      : nextPollAt;
  }

  private isWechatPresenceRefresher(adapter: PlatformAdapter | undefined): adapter is PlatformAdapter & { refreshPresence: () => Promise<void> } {
    return adapter?.platform === "wechat" && typeof (adapter as { refreshPresence?: unknown }).refreshPresence === "function";
  }

  private async refreshWechatPresence(adapter: PlatformAdapter): Promise<void> {
    if (!this.isWechatPresenceRefresher(adapter)) return;
    await adapter.refreshPresence();
  }

  /** Select from the client row's persisted platform, never from a route
   * parameter or a default. This is the composition boundary that prevents a
   * future platform row from silently speaking WeChat's protocol. */
  private async getOrCreateAdapter(options: { restoreCredentials?: boolean } = {}): Promise<PlatformAdapter> {
    let adapter: PlatformAdapter;
    if (this.adapter) {
      adapter = this.adapter;
    } else if (this.adapterInitialization) {
      adapter = await this.adapterInitialization;
    } else {
      const initializing = this.initializeAdapter();
      this.adapterInitialization = initializing;
      try {
        adapter = await initializing;
      } finally {
        if (this.adapterInitialization === initializing) this.adapterInitialization = undefined;
      }
    }
    if (options.restoreCredentials ?? true) await this.ensureAdapterCredentialsRestored(adapter);
    return adapter;
  }

  private async initializeAdapter(): Promise<PlatformAdapter> {
    if (!this.clientId) throw new Error("adapter requested before a client id was established");
    const client = await getClient(this.env.DB, this.clientId);
    if (!client) throw new Error("adapter requested for a client that does not exist");
    if (client.platform !== "wechat" && client.platform !== "whatsapp" && client.platform !== "telegram") {
      throw new Error(`client has an unsupported platform value: ${client.platform}`);
    }
    const adapter = this.adapterFactory(client.platform);
    this.adapter = adapter;
    // T3.4: wired once per fresh adapter instance, not per RPC call — an
    // adapter created via connectClient() or beginPairing() may go on to
    // deliver inbound messages any time afterward (in production, driven
    // by T3.3's alarm loop; today, whenever the adapter's own transport
    // decides to), and this is the DO's one persistent subscription to
    // that stream for as long as this incarnation holds the adapter.
    adapter.onInboundMessage(async (message) => {
      await this.enqueueInboundEvent(message);
    });
    adapter.onStatusChange((status) => {
      // Adapter lifecycle notifications (e.g. WeChat notifystop) arrive
      // outside an RPC. Persisting through the same transition path keeps
      // D1 health/status coherent with explicit connect/disconnect calls.
      void this.setStatus(status.state).catch((error: unknown) => {
        SafeLogger.error("ClientSessionDO: failed to persist adapter status", { detail: detailFromError(error) });
      });
    });
    return adapter;
  }

  private async ensureAdapterCredentialsRestored(adapter: PlatformAdapter): Promise<void> {
    if (this.adapterCredentialsRestored) return;
    if (this.adapterCredentialRestoreInFlight) return this.adapterCredentialRestoreInFlight;
    if (!this.clientId) throw new Error("adapter credential restore requested before a client id was established");
    const generation = this.adapterCredentialGeneration;
    const restoring = (async () => {
      const client = await getClient(this.env.DB, this.clientId!);
      if (!client) throw new Error("adapter credential restore requested for an unknown client");
      // A new pairing has no persisted token until confirmation. Leave the
      // flag clear so the first authenticated operation after confirmation
      // reads the fresh durable token instead of assuming this empty state.
      if (!client.credential_blob || !client.key_id) return;
      const restored = await this.restoreAdapterCredentials(adapter, client, generation);
      if (restored && generation === this.adapterCredentialGeneration) this.adapterCredentialsRestored = true;
    })();
    this.adapterCredentialRestoreInFlight = restoring;
    try {
      await restoring;
    } finally {
      if (this.adapterCredentialRestoreInFlight === restoring) this.adapterCredentialRestoreInFlight = undefined;
    }
  }

  private async restoreAdapterCredentials(
    adapter: PlatformAdapter,
    client: ClientRow,
    generation: number,
  ): Promise<boolean> {
    if (!adapter.restoreStoredCredentials) return true;
    if (!client.credential_blob || !client.key_id) return false;
    const blob: EncryptedBlob = { ciphertext: new Uint8Array(client.credential_blob), keyId: client.key_id };
    const secret = await decrypt(blob.ciphertext, blob.keyId, this.mediaKeyRing());
    if (generation !== this.adapterCredentialGeneration) return false;
    let allowFrom: string[] = [];
    try {
      const parsed: unknown = JSON.parse(client.allow_from);
      if (Array.isArray(parsed)) allowFrom = parsed.filter((value): value is string => typeof value === "string");
    } catch {
      throw new Error("client allow_from is malformed");
    }
    await adapter.restoreStoredCredentials({ secret, baseUrl: client.base_url ?? undefined, allowFrom });
    return generation === this.adapterCredentialGeneration;
  }

  private async invalidateAdapterCredentialRestoreForPairing(): Promise<void> {
    this.adapterCredentialsRestored = false;
    this.adapterCredentialGeneration += 1;
    // Re-pair is a recovery path. A failed old-key restore must not block it,
    // but a successful one must finish before pairing can put a new token in
    // this adapter's transport.
    await this.adapterCredentialRestoreInFlight?.catch(() => undefined);
  }

  /** T3.4: `InboundEventEnvelope.userId` is denormalised onto every
   * envelope so the queue consumer can fan out webhooks without a
   * `clients` lookup (wire.ts). Cached after the first resolution — see
   * the `userId` field's header — because `connectClient()` doesn't run in
   * every path that precedes an inbound message reaching this DO (a client
   * confirmed via `beginPairing()`'s pairing flow never calls
   * connectClient() at all). Returns undefined only if `this.clientId`
   * itself is unset or D1 has no row for it — both of which are invariant
   * violations this deep into the RPC surface, not expected traffic.
   *
   * Benign TOCTOU: two inbound messages arriving back-to-back before either
   * `await` resolves can both read `this.userId === undefined` and both
   * issue the D1 read + `ctx.storage.put`. Both fetch the same row (a
   * client's `user_id` never changes post-pairing) and both writes are
   * idempotent, so the race produces one redundant read, never a wrong
   * value — not worth a single-flight guard like `send()`'s. */
  private async resolveUserId(): Promise<string | undefined> {
    if (this.userId !== undefined) return this.userId;
    if (!this.clientId) return undefined;
    const row = await getClient(this.env.DB, this.clientId);
    if (!row) return undefined;
    this.userId = row.user_id;
    await this.ctx.storage.put("userId", row.user_id);
    return this.userId;
  }

  /** T3.4's DO producer half of design-spec §10's inbound event path:
   * `PlatformAdapter.onInboundMessage` → `InboundEventEnvelope` →
   * `env.INBOUND_QUEUE`. The consumer half (apps/api's queue handler,
   * persisting to conversations/messages/contacts_cache) is a separate
   * Worker — this DO's only job is producing a well-formed envelope. A
   * malformed message is logged and dropped, but an enqueue failure is
   * logged and rethrown: pull adapters await this handler before committing
   * their upstream cursor, so swallowing that failure would permanently lose
   * the platform message. */
  private async enqueueInboundEvent(message: InboundMessage): Promise<void> {
    // Both call sites that can create an adapter (connectClient(),
    // beginPairing()) call establishClientId() before getOrCreateAdapter(),
    // so this.clientId is always set by the time an adapter exists to fire
    // onInboundMessage — this check can't currently trigger. Kept anyway: it
    // sits at an adapter-callback trust boundary (nothing in
    // PlatformAdapter's contract forbids a future adapter firing early),
    // and the cost of being wrong here — an envelope built with an
    // undefined clientId typed as a required string — is worse than one
    // cheap guard.
    if (!this.clientId) {
      SafeLogger.error("ClientSessionDO: inbound message arrived with no established clientId");
      return;
    }
    const userId = await this.resolveUserId();
    if (!userId) {
      SafeLogger.error("ClientSessionDO: inbound message dropped — no user_id resolvable for this client");
      return;
    }

    if (message.rejectedMedia) {
      if (!message.externalId) throw new Error("rejected inbound media requires a stable platform message id");
      const result = await this.env.DB.prepare(
        "INSERT INTO inbound_media_rejections (client_id, external_id, content_type, reason, detected_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(client_id, external_id) DO NOTHING",
      ).bind(this.clientId, message.externalId, message.rejectedMedia.originalType, message.rejectedMedia.reason, Date.now()).run();
      if (result.meta.changes) SafeLogger.warn("Inbound media rejected", {
        clientId: this.clientId, platform: "wechat", reason: message.rejectedMedia.reason,
      });
    }

    const cycle = this.inboundEventCycle;
    this.inboundEventCycle += 1;

    // getOrCreateAdapter() is already memoized (only ever constructs once),
    // and by construction this callback only runs for an adapter that
    // exists — capture it once rather than re-invoking the getter purely
    // for its `.platform` field below.
    const adapter = await this.getOrCreateAdapter();
    const content = message.content;
    const envelope: InboundEventEnvelope = {
      v: WIRE_VERSION,
      kind: "inbound_message",
      envelopeId: crypto.randomUUID(),
      clientId: this.clientId,
      userId,
      platform: adapter.platform,
      conversation: {
        externalId: message.conversationExternalId,
        type: message.conversationType,
        replyToUserExternalId: message.replyToUserExternalId,
        participantExternalIds: [message.fromContactExternalId],
      },
      fromContactExternalId: message.fromContactExternalId,
      message: {
        externalId: message.externalId,
        contentType: content.type,
        body: content.type === "text" ? content.text : content.caption,
        attachment:
          content.type === "text"
            ? undefined
            : {
                attachmentId: content.attachment.id,
                contentType: content.attachment.contentType,
                sizeBytes: content.attachment.sizeBytes,
                r2Key: content.attachment.r2Key,
              },
        // No platform-side timestamp exists on InboundMessage (C1.3) for
        // any phase-1 adapter — WeChat's getUpdates wire shape
        // (adapter-wechat-transport.ts WeixinMessageItem) carries none
        // either — so this always takes envelope.message.sentAt's
        // documented fallback ("receivedAt otherwise"), never the
        // "platform's own timestamp" branch. Not a gap: the envelope's own
        // doc comment anticipates exactly this case.
        sentAt: message.receivedAt,
      },
      contextToken: message.contextToken,
      receivedAt: message.receivedAt,
      producer: { incarnation: this.incarnation, cycle, producedAt: Date.now() },
    };

    try {
      const queue = this.queueOverride ?? this.env.INBOUND_QUEUE;
      // contentType: "text", not the default "json" — see the INBOUND_QUEUE
      // binding's own doc comment (declare global block above) for why.
      await queue.send(JSON.stringify(envelope), { contentType: "text" });

      // An inbound message that has reached the durable queue represents an
      // active user↔gateway conversation. Renew only after queue acceptance:
      // when the enqueue fails, the upstream cursor must remain retryable and
      // we must not bill a ten-minute hot window for work we did not accept.
      // This is best-effort after acceptance: a storage/alarm failure must
      // not make the pull adapter replay an event the queue already owns.
      try {
        await this.setInterestExpiry(ACTIVE_INTERACTION_TTL_MS);
      } catch (e) {
        SafeLogger.warn("ClientSessionDO: failed to renew inbound interaction interest", {
          detail: detailFromError(e),
        });
      }
    } catch (e) {
      SafeLogger.error("ClientSessionDO: failed to enqueue inbound event", {
        detail: detailFromError(e),
      });
      // The long-poll adapter awaits this handler before advancing its
      // upstream cursor. Swallowing a queue failure here would acknowledge
      // and permanently skip the platform message (T5.3 review round 3).
      throw e;
    }
  }

  /** Shared by every RPC: a DO instance, once bound to a clientId, must
   * never act on behalf of a different one (review round 1, T3.2 — was
   * duplicated inline at connectClient()/beginPairing() as well, which risks
   * the two copies' wording drifting apart). connectClient()/beginPairing()
   * use this alone (an undefined clientId is expected — first contact);
   * every other RPC layers clientIdMismatch()'s extra "must already be
   * established" check on top. */
  private clientIdConflict<T>(clientId: string): RpcResult<T> | null {
    if (this.clientId !== undefined && this.clientId !== clientId) {
      return errResult<T>(
        "client_not_found",
        false,
        "this Durable Object instance is bound to a different clientId",
      );
    }
    return null;
  }

  /** Every RPC beyond connectClient()/beginPairing() requires an
   * already-known clientId — those two are the only legitimate "first
   * contact" calls (design-spec: pairing and connecting both originate a
   * DO's identity). */
  private clientIdMismatch<T>(clientId: string): RpcResult<T> | null {
    const conflict = this.clientIdConflict<T>(clientId);
    if (conflict) return conflict;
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

  private async setStatus(
    state: ClientStatusState,
    options: { emitReauthEvent?: boolean } = {},
  ): Promise<void> {
    const transition = this.statusTransitionChain.then(() => this.applyStatusTransition(state, options));
    this.statusTransitionChain = transition.catch(() => undefined);
    await transition;
  }

  private async applyStatusTransition(
    state: ClientStatusState,
    options: { emitReauthEvent?: boolean },
  ): Promise<void> {
    // Account deactivation is a durable lifecycle fence, not merely a
    // best-effort disconnect request. A late pairing confirmation must not
    // resurrect a warm object after the owner was disabled.
    if ((state === "connected" || state === "pairing") && !await this.clientOwnerIsActive()) {
      state = "disconnected";
      if (this.pairingSnapshot) this.pairingRegistry.delete(this.pairingSnapshot.pairingSessionId);
      this.pairingSnapshot = undefined;
      await this.ctx.storage.delete("pairingSnapshot");
      if (this.adapter) {
        try { await this.adapter.disconnect(); } catch { /* D1 denial remains authoritative. */ }
      }
    }
    const changed = state !== this.status;
    const wasConnected = this.status === "connected";
    const reauthEvent = options.emitReauthEvent !== false && changed && state === "needs_reauth"
      ? await this.prepareNeedsReauthEvent()
      : undefined;
    const nextPendingEvents = reauthEvent
      ? [...this.pendingReauthEvents, reauthEvent]
      : this.pendingReauthEvents;
    // Status + outbox are one durable fact. Never commit `needs_reauth`
    // without its matching notification event: an eviction in the gap would
    // otherwise leave future alarms no way to discover the missing event.
    await this.ctx.storage.transaction(async (txn) => {
      await txn.put("status", state);
      if (reauthEvent) await txn.put("pendingReauthEvents", nextPendingEvents);
    });
    this.status = state;
    this.pendingReauthEvents = nextPendingEvents;
    if (state === "connected") this.health.reauthCooldownUntil = null;
    // The event is now durable before D1's denormalised status write: a D1
    // outage must not turn an already committed transition into silence.
    if (reauthEvent) await this.flushNeedsReauthEvent();
    if (this.clientId) {
      await this.clientStatusWriter(this.env.DB, this.clientId, state, Date.now());
    }
    await this.persistHealth(changed);
    // T3.3: the alarm loop only makes sense for a connected client — there
    // is no adapter session to poll otherwise (design-spec §4.1/§4.2).
    // Deliberately NOT `setAlarm(Date.now())` — the first firing follows
    // the same nextPollPlan cadence as every other one (idle by default,
    // since no interest is registered yet), not a free immediate hot poll
    // that would bypass the ladder. This also matters for test hygiene:
    // an immediate alarm would race real Miniflare alarm delivery against
    // whatever the calling test does next (round-1-equivalent finding,
    // caught by this task's own eviction-survival regression run, not a
    // reviewer — `apps/api/test/client-session-do.test.ts`'s eviction test
    // failed nondeterministically until this was changed from `Date.now()`
    // to a computed delay).
    if (state === "connected" && !wasConnected) {
      await this.reconcileWebhookInterestFromD1();
      const plan = nextPollPlan(this.schedulerState(), Date.now(), this.interestState());
      const nextPollAt = Date.now() + plan.cadenceMs;
      this.health.nextPollAt = nextPollAt;
      // persistHealth() awaits (storage.put, sometimes a D1 write too) — a
      // concurrent setStatus() call (e.g. a racing disconnect()) can
      // complete during this specific await and null out
      // this.health.nextPollAt (round-3 review, T3.3: the identical gap
      // already found and fixed in alarm()'s final setAlarm() call, left
      // unaddressed here in its sibling). Use the pre-await local, and
      // re-check the LIVE this.status (not the `state`/`wasConnected`
      // parameters, which describe this call's own intent, not what may
      // have happened since) immediately before the call — never pass a
      // possibly-nulled value to a DO storage API typed to reject it.
      await this.persistHealth(false);
      if (this.status === "connected") {
        await this.ctx.storage.setAlarm(this.nextWakeAt(nextPollAt));
      }
    } else if (state !== "connected" && wasConnected) {
      if (this.pendingReauthEvents.length === 0) await this.ctx.storage.deleteAlarm();
      this.health.nextPollAt = null;
      await this.persistHealth(false);
    }
    // A lifecycle notification is an outbox concern, not a polling concern:
    // continue retrying it even if the client re-pairs or is removed before
    // the queue comes back.
    if (this.pendingReauthEvents.length > 0) await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }

  private async prepareNeedsReauthEvent(): Promise<PendingReauthEvent> {
    if (!this.clientId || !this.health.reauthCooldownUntil) {
      throw new Error("cannot enter needs_reauth without an established client and cooldown");
    }
    const userId = await this.resolveUserId();
    if (!userId) throw new Error("cannot enter needs_reauth without a resolved user");
    const adapter = await this.getOrCreateAdapter();
    return {
      eventId: crypto.randomUUID(), clientId: this.clientId, userId,
      platform: adapter.platform, occurredAt: Date.now(), lastErrorCode: this.health.lastErrorCode,
      reauthCooldownUntil: this.health.reauthCooldownUntil,
    };
  }

  private async flushNeedsReauthEvent(): Promise<void> {
    const event = this.pendingReauthEvents[0];
    if (!event) return;
    try {
      const queue = this.clientEventsQueueOverride ?? this.env.CLIENT_EVENTS_QUEUE;
      await queue.send(JSON.stringify({
        v: WIRE_VERSION,
        kind: "client_needs_reauth",
        ...event,
      }), { contentType: "text" });
      this.pendingReauthEvents.shift();
      await this.ctx.storage.put("pendingReauthEvents", this.pendingReauthEvents);
    } catch (error) {
      // Status/cooldown are authoritative and must never roll back because
      // an asynchronous notification path is unavailable. T6.1 retries the
      // queue delivery; this log exposes an infrastructure failure meanwhile.
      SafeLogger.error("ClientSessionDO: failed to enqueue needs_reauth event", { detail: detailFromError(error) });
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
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
    try {
      if (await this.consumeT124D1HealthWriteFault()) throw new Error("T12.4 injected D1 health-write failure");
      await updateClientHealth(this.env.DB, this.clientId, {
        last_successful_poll_at: this.health.lastSuccessfulPollAt,
        consecutive_failures: this.health.consecutiveFailures,
        last_error_code: this.health.lastErrorCode,
        health_updated_at: this.health.healthUpdatedAt,
      });
    } catch (error) {
      // Durable state is already persisted. A denormalised health write must
      // not strand the polling alarm or cause a platform-message retry.
      SafeLogger.error("ClientSessionDO: failed to write through client health", { clientId: this.clientId, detail: detailFromError(error) });
    }
  }

  private async consumeT124D1HealthWriteFault(): Promise<boolean> {
    const env = this.env as Cloudflare.Env & { ALERT_ENVIRONMENT?: string; T12_4_FAULT_MODE?: string };
    if (String(env.ALERT_ENVIRONMENT) !== "staging" || env.T12_4_FAULT_MODE !== "d1_health_write_once") return false;
    const key = "t12_4_d1_health_write_fault_consumed";
    if (await this.ctx.storage.get<boolean>(key)) return false;
    await this.ctx.storage.put(key, true);
    return true;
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
        // A stale iterator can finish after a later attempt replaced an
        // abandoned snapshot. Its events must never leak into the newer
        // attempt's SSE subscribers or alter its status.
        if (this.pairingSnapshot?.pairingSessionId !== pairingSessionId) break;
        await this.recordPairingEvent(pairingSessionId, value);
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
      // Do not erase a newer attempt if this iterator belonged to an expired
      // one that was superseded while it was still unwinding.
      if (this.pairingSnapshot?.pairingSessionId === pairingSessionId) {
        this.pairingSnapshot = undefined;
        await this.ctx.storage.delete("pairingSnapshot");
        // A platform stream ending without a terminal event must not leave a
        // client in pairing forever. Terminal paths have already selected
        // connected/disconnected above, so this only covers abnormal ends.
        if (this.status === "pairing") await this.setStatus("disconnected");
        // A terminal failure begins from `pairing`, not `connected`, so
        // setStatus() intentionally has no previous polling alarm to cancel.
        // Remove the pairing-TTL alarm here once there is no notification
        // retry that legitimately needs the shared DO alarm.
        if (this.status !== "connected" && this.pendingReauthEvents.length === 0) {
          await this.ctx.storage.deleteAlarm();
        }
      }
    }
  }

  /** Fan out a state transition from the single adapter consumer. Callers
   * must first establish that it belongs to the current pairing snapshot. */
  /** Persist the current event before exposing it. PairingSession itself is
   * intentionally heap-only, but a terminal event commonly arrives in the
   * short redirect-to-EventSource window and must be resumable there. */
  private async recordPairingEvent(pairingSessionId: string, event: PairingEvent): Promise<void> {
    this.latestPairingEvent = event;
    this.latestPairingEventSessionId = pairingSessionId;
    await this.ctx.storage.put("pairingLatestEvent", { pairingSessionId, event } satisfies PersistedPairingEvent);
    for (const subscriber of this.pairingSubscribers) subscriber(event);
  }

  /**
   * Pairing is deliberately short-lived. The Durable Object alarm is the
   * authoritative expiry mechanism: it survives a quiet browser, aborts the
   * heap-only adapter session, sends a terminal event to every current SSE
   * subscriber, and removes the live handle. This is intentionally owned by
   * the DO rather than a browser timer or an adapter-specific callback.
   */
  private async expirePairingIfDue(): Promise<boolean> {
    if (this.pairingExpiryInFlight) return this.pairingExpiryInFlight;
    const snapshot = this.pairingSnapshot;
    if (!snapshot || snapshot.expiresAt > Date.now()) return false;

    const expiry = (async () => {
      const session = this.pairingRegistry.get(snapshot.pairingSessionId);
      // `abort()` intentionally does not require every adapter to manufacture
      // a synthetic event. The DO supplies the platform-neutral timeout event
      // so the public lifecycle has one reliable terminal outcome. Do this
      // before best-effort adapter cleanup: C1.5b's five-minute bound is a
      // server-side deadline, not something a slow transport/storage abort
      // is allowed to extend.
      await this.recordPairingEvent(snapshot.pairingSessionId, { type: "failed", reason: "timeout" });
      this.pairingRegistry.delete(snapshot.pairingSessionId);
      if (this.pairingSnapshot?.pairingSessionId === snapshot.pairingSessionId) {
        this.pairingSnapshot = undefined;
        await this.ctx.storage.delete("pairingSnapshot");
      }
      await this.setStatus("disconnected");
      if (this.pendingReauthEvents.length === 0) await this.ctx.storage.deleteAlarm();
      if (session) {
        void session.abort().catch((error: unknown) => {
          SafeLogger.warn("ClientSessionDO: failed to abort expired pairing session", { detail: detailFromError(error) });
        });
      }
      return true;
    })();
    this.pairingExpiryInFlight = expiry;
    try {
      return await expiry;
    } finally {
      if (this.pairingExpiryInFlight === expiry) this.pairingExpiryInFlight = undefined;
    }
  }

  // ==========================================================================
  // ClientSessionRpc (C1.5)
  // ==========================================================================

  async connectClient(args: ConnectArgs): Promise<RpcResult<ConnectOk>> {
    await this.ready;
    const conflict = this.clientIdConflict<ConnectOk>(args.clientId);
    if (conflict) return conflict;
    await this.establishClientId(args.clientId);

    const row = await getClient(this.env.DB, args.clientId);
    if (!row) return errResult("client_not_found", false);
    if (!await this.clientOwnerIsActive()) {
      return errResult("client_wrong_state", false, "client owner is deactivated and must be reactivated before pairing");
    }
    if (!row.credential_blob || !row.key_id) {
      return errResult(
        "client_wrong_state",
        false,
        "client has no stored credentials — pair via beginPairing() first",
      );
    }
    // Cheap eager cache — resolveUserId()'s lazy fallback exists for the
    // beginPairing()-only path, where this D1 read never otherwise happens.
    if (this.userId === undefined) {
      this.userId = row.user_id;
      await this.ctx.storage.put("userId", row.user_id);
    }

    const blob: EncryptedBlob = { ciphertext: new Uint8Array(row.credential_blob), keyId: row.key_id };
    let status: ClientStatus;
    try {
      const adapter = await this.getOrCreateAdapter();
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

    const inFlight = this.inFlightSends.get(args.idempotencyKey);
    if (inFlight) return inFlight;

    const attempt = this.executeSend(args);
    this.inFlightSends.set(args.idempotencyKey, attempt);
    try {
      return await attempt;
    } finally {
      this.inFlightSends.delete(args.idempotencyKey);
    }
  }

  private async executeSend(args: SendArgs): Promise<RpcResult<SendOk>> {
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
    if (!conversation.context_token || !conversation.reply_to_user_id) {
      return errResult("malformed", false, "conversation has no observed reply context");
    }

    const rateLimitError = await this.takeOutboundSendPermit();
    if (rateLimitError) return { ok: false, error: rateLimitError };

    const adapter = await this.getOrCreateAdapter();
    const messageId = crypto.randomUUID();
    try {
      const target = {
        conversationExternalId: conversation.external_id,
        conversationType: conversation.type,
        contextToken: conversation.context_token,
        replyToUserExternalId: conversation.reply_to_user_id,
      } as const;
      const receipt = await adapter.sendMessage(target, await this.prepareOutboundAttachment(adapter, target, args.content), args.idempotencyKey);
      await insertMessage(this.env.DB, {
        id: messageId,
        conversation_id: args.conversationId,
        client_id: args.clientId,
        direction: "outbound",
        ...outboundContentFields(args.content),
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
      // T4.4: design-spec §10 decouples "API accepted the send" from
      // "platform actually delivered it" — an inline adapter failure no
      // longer surfaces as `platform_rejected` to the caller (SendOk's own
      // `queued` field anticipated this: "Set when the DO enqueued the send
      // for the outbound queue rather than completing it inline"). Falls
      // back to the outbound queue's retry/backoff instead.
      return this.enqueueOutboundRetry(args, messageId, detailFromError(e));
    }
  }

  /** `executeSend()`'s fallback path (T4.4, design-spec §10). Inserts the
   * `messages` row as `status: 'queued'` — the ONLY insert on the outbound
   * retry path; `retryOutboundSend()` below only ever transitions this row,
   * never creates a second one — and pushes an `OutboundSendEnvelope` onto
   * `env.OUTBOUND_QUEUE` for the API Worker's outbound-queue consumer to
   * redeliver through this same DO.
   *
   * Two distinct accepted-gap failure modes past the insert, not one — a
   * reviewer should not conflate them (round-2 review, T4.4: an earlier
   * draft of this comment claimed "never throws" unconditionally, which was
   * false):
   *  - A `queue.send()` failure (below) degrades gracefully: caught,
   *    logged, and this method still returns `{ok:true, queued:true}` — the
   *    row is `'queued'` with no envelope to redeliver it, discoverable by
   *    an operator via `status = 'queued'` with no matching queue traffic.
   *  - `resolveUserId()` (below) is NOT wrapped — a transient D1 failure
   *    there, or its own explicit invariant-violation throw, propagates
   *    uncaught out of this method (and `send()`) to the RPC caller,
   *    matching `RpcResult`'s documented "thrown exceptions mean bug or
   *    infrastructure failure" contract. The row is still left `'queued'`
   *    with no envelope, same as the graceful case, but the caller sees a
   *    bare exception instead of `{ok:true, queued:true}`.
   *
   * Both are real, accepted gaps for phase 1 (same class `enqueueInboundEvent`'s
   * own header accepts for a dropped inbound message), not gaps this task
   * closes — automatic reconciliation of an orphaned `'queued'` row is not
   * in this task's scope. */
  private async enqueueOutboundRetry(
    args: SendArgs,
    messageId: string,
    detail: string,
  ): Promise<RpcResult<SendOk>> {
    const now = Date.now();
    await insertMessage(this.env.DB, {
      id: messageId,
      conversation_id: args.conversationId,
      client_id: args.clientId,
      direction: "outbound",
      ...outboundContentFields(args.content),
      external_id: null,
      idempotency_key: args.idempotencyKey,
      sent_at: now,
      status: "queued",
      created_at: now,
    });

    // The DO's own resolved user_id (same field `enqueueInboundEvent` uses
    // for InboundEventEnvelope.userId) stands in for `requestedBy` until
    // T7.4/T7.6 give this path real OAuth-actor/grant identity to record —
    // the original phase-4 authentication slice modeled only `userId` +
    // which clients a grant enumerates, nothing finer. A
    // missing resolvable user_id at this point is an invariant violation
    // (this.clientId is already established, and a client without a D1 row
    // could not have reached this far) — thrown, not swallowed, matching
    // RpcResult's own documented "thrown exceptions mean bug or
    // infrastructure failure" contract.
    const userId = await this.resolveUserId();
    if (!userId) {
      throw new Error("ClientSessionDO: enqueueOutboundRetry could not resolve user_id for an established clientId");
    }

    const envelope: OutboundSendEnvelope = {
      v: WIRE_VERSION,
      kind: "outbound_send",
      envelopeId: crypto.randomUUID(),
      clientId: args.clientId,
      userId,
      messageId,
      conversationId: args.conversationId,
      idempotencyKey: args.idempotencyKey,
      content: args.content,
      enqueuedAt: now,
      requestedBy: { actorType: "user", actorId: userId },
    };

    try {
      const queue = this.outboundQueueOverride ?? this.env.OUTBOUND_QUEUE;
      await queue.send(JSON.stringify(envelope), { contentType: "text" });
    } catch (e) {
      SafeLogger.error("ClientSessionDO: failed to enqueue outbound retry", {
        detail: detailFromError(e),
      });
    }

    SafeLogger.warn("ClientSessionDO: inline send failed, falling back to outbound queue retry", { detail });

    return {
      ok: true,
      messageId,
      sentAt: now,
      deduplicated: false,
      queued: true,
    };
  }

  /** Attempts one delivery of an already-`queued` outbound send —
   * `retryOutboundSend`, C1.5 — see its own doc comment (wire.ts) for the
   * full split between this method's job ("attempt once, report the
   * outcome") and the consumer's ("count attempts, decide when to give
   * up"). Never inserts; only a guarded `queued -> sent` transition on
   * success.
   *
   * Single-flight-guarded on `idempotencyKey`, same reasoning and same
   * shape as `send()`'s `inFlightSends` (review round 1, T3.2): two
   * genuinely concurrent deliveries of the same envelope reaching this same
   * DO instance — a real possibility, since a queue message can be
   * redelivered before this method's own `await`s resolve — would otherwise
   * both pass the "still queued" pre-check below and both reach the real
   * platform before either guarded `UPDATE` lands, duplicating the send on
   * the platform itself (the guarded `UPDATE` alone only prevents a
   * duplicate *D1 status flip*, not a duplicate *adapter call* — those are
   * different things, and `wire.queue-sufficiency.test.ts`'s single-step
   * "send-and-mark" reference SQL is a simulation shortcut that elides this
   * distinction because it has no real adapter that can be called twice). */
  async retryOutboundSend(args: RetryOutboundSendArgs): Promise<RpcResult<RetryOutboundSendOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<RetryOutboundSendOk>(args.clientId);
    if (mismatch) return mismatch;

    const inFlight = this.inFlightRetries.get(args.idempotencyKey);
    if (inFlight) return inFlight;

    const attempt = this.attemptRetryOutboundSend(args);
    this.inFlightRetries.set(args.idempotencyKey, attempt);
    try {
      return await attempt;
    } finally {
      this.inFlightRetries.delete(args.idempotencyKey);
    }
  }

  private async attemptRetryOutboundSend(args: RetryOutboundSendArgs): Promise<RpcResult<RetryOutboundSendOk>> {
    // Sequential-redelivery guard: a delivery that already resolved the row
    // (an earlier call's guarded UPDATE won, or `markOutboundSendFailed`
    // already gave up on it) must never re-call the adapter — dedup, not a
    // failure. This is a plain pre-check (not the guarded UPDATE itself),
    // which is safe here specifically because `inFlightRetries` above
    // already closes the concurrent-call race this same shape would be
    // wrong for on `send()`'s brand-new-row path (see that method's own
    // comment on why a pre-check is wrong there).
    const existing = await getMessageByIdempotencyKey(this.env.DB, args.clientId, args.idempotencyKey);
    if (existing && existing.status !== "queued") {
      return { ok: true, delivered: false, externalId: existing.external_id ?? undefined };
    }

    if (this.status === "needs_reauth") {
      return errResult("client_needs_reauth", false, "queued send fails fast during the reauth cooldown (§11)");
    }
    if (this.status !== "connected") {
      // Retryable, unlike needs_reauth's fixed cooldown: the client could
      // reconnect (finish pairing, recover from a transient disconnect)
      // before the consumer's next delivery.
      return errResult(
        "client_wrong_state",
        true,
        `cannot deliver a queued send while client status is "${this.status}"`,
      );
    }

    const conversation = await getConversation(this.env.DB, args.conversationId);
    if (!conversation) return errResult("malformed", false, "unknown conversationId");
    if (!conversation.context_token || !conversation.reply_to_user_id) {
      return errResult("malformed", false, "conversation has no observed reply context");
    }

    const rateLimitError = await this.takeOutboundSendPermit();
    if (rateLimitError) return { ok: false, error: rateLimitError };

    const adapter = await this.getOrCreateAdapter();
    let externalId: string | undefined;
    try {
      const target = {
        conversationExternalId: conversation.external_id,
        conversationType: conversation.type,
        contextToken: conversation.context_token,
        replyToUserExternalId: conversation.reply_to_user_id,
      } as const;
      const receipt = await adapter.sendMessage(target, await this.prepareOutboundAttachment(adapter, target, args.content), args.idempotencyKey);
      externalId = receipt.externalId;
    } catch (e) {
      return errResult(
        "platform_rejected",
        true,
        detailFromError(e),
        e instanceof PlatformSendRejectedError ? e.publicDetail : undefined,
      );
    }

    // A D1 failure after a successful platform call is not a platform
    // rejection. Preserve that distinction in the retry/DLQ evidence while
    // retaining the same wire idempotency key for any subsequent attempt.
    let delivered: boolean;
    try {
      delivered = await markOutboundSentIfQueued(this.env.DB, args.clientId, args.idempotencyKey, externalId ?? null);
    } catch (e) {
      return errResult("persistence_failed", true, detailFromError(e));
    }

    // A retry that actually wins the queued -> sent transition is a real
    // gateway message, even though its original API request was earlier.
    // This is deliberately outside the delivery try/catch: a storage/alarm
    // problem after the platform send and guarded D1 transition must never
    // report a retryable platform error or cause a duplicate resend.
    if (delivered) {
      try {
        await this.setInterestExpiry(ACTIVE_INTERACTION_TTL_MS);
      } catch (e) {
        SafeLogger.warn("ClientSessionDO: failed to renew delivered retry interaction interest", {
          detail: detailFromError(e),
        });
      }
    }
    return { ok: true, delivered, externalId };
  }

  /** The consumer's "give up" action — `markOutboundSendFailed`, C1.5. */
  async markOutboundSendFailed(args: MarkOutboundSendFailedArgs): Promise<RpcResult<MarkOutboundSendFailedOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<MarkOutboundSendFailedOk>(args.clientId);
    if (mismatch) return mismatch;

    await markOutboundFailedIfQueued(
      this.env.DB,
      args.clientId,
      args.idempotencyKey,
      args.failure.code,
      publicOutboundFailureDetail(args.failure),
    );
    return { ok: true };
  }

  async setTyping(args: SetTypingArgs): Promise<RpcResult<SetTypingOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<SetTypingOk>(args.clientId);
    if (mismatch) return mismatch;

    // T4.3 fix: openapi.yaml's setTyping route declares 423 (ClientNeedsReauth)
    // as a possible response — this method never produced it before, meaning
    // that response code was unreachable in practice. §11's fail-fast rule
    // ("queued outbound sends... fail fast rather than silently holding for
    // the cooldown period") reads as being about sends specifically, but a
    // platform call is a platform call during the cooldown regardless of
    // which RPC makes it; mirrors send()'s identical check just above.
    if (this.status === "needs_reauth") {
      return errResult("client_needs_reauth", false, "typing calls fail fast during the reauth cooldown (§11)");
    }

    const adapter = await this.getOrCreateAdapter();
    if (!adapter.capabilities.typing) {
      return errResult("capability_unsupported", false, "typing");
    }
    const conversation = await getConversation(this.env.DB, args.conversationId);
    if (!conversation) return errResult("malformed", false, "unknown conversationId");

    try {
      await adapter.setTyping({
        conversationExternalId: conversation.external_id,
        conversationType: conversation.type,
        contextToken: conversation.context_token ?? undefined,
        replyToUserExternalId: conversation.reply_to_user_id ?? undefined,
      }, args.on);
    } catch (e) {
      return errResult("platform_rejected", true, detailFromError(e));
    }
    return { ok: true };
  }

  async getHealth(args: { clientId: string }): Promise<RpcResult<GetHealthOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<GetHealthOk>(args.clientId);
    if (mismatch) return mismatch;
    await this.reconcileWebhookInterestAndRearm();

    const health: ClientHealth = {
      clientId: args.clientId,
      status: this.status,
      lastSuccessfulPollAt: this.health.lastSuccessfulPollAt,
      consecutiveFailures: this.health.consecutiveFailures,
      lastErrorCode: this.health.lastErrorCode,
      healthUpdatedAt: this.health.healthUpdatedAt,
      nextPollAt: this.health.nextPollAt,
      pollTier: nextPollPlan(this.schedulerState(), Date.now(), this.interestState()).tier,
      incarnation: this.incarnation,
      reauthCooldownUntil: this.health.reauthCooldownUntil,
      // Correction (T4.2, wire.ts): read live off the adapter, never
      // cached — a capability set is a property of the platform+adapter,
      // not connection state (openapi.yaml's ClientCapabilities: "Not a D1
      // column — read from the adapter at request time").
      // Health is deliberately readable while a credential is stale or
      // unavailable: the dashboard needs this response to expose Re-pair.
      // Capability inspection itself performs no authenticated platform I/O.
      capabilities: (await this.getOrCreateAdapter({ restoreCredentials: false })).capabilities,
      // Correction (T4.2, wire.ts): the DO's own live pairing-attempt
      // handle, cleared (undefined) once a terminal event lands
      // (consumePairingEvents' finally block) — null on the wire whenever
      // there is nothing to submit a verify-code into.
      pairingSessionId: this.pairingSnapshot?.pairingSessionId ?? null,
    };
    return { ok: true, health };
  }

  async registerInterest(args: RegisterInterestArgs): Promise<RpcResult<RegisterInterestOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<RegisterInterestOk>(args.clientId);
    if (mismatch) return mismatch;

    await this.setInterestExpiry(args.ttlMs);
    return { ok: true };
  }

  async setWebhookInterest(args: SetWebhookInterestArgs): Promise<RpcResult<SetWebhookInterestOk>> {
    await this.ready;
    // A subscription can be attached before a particular client has ever
    // been awakened/connected, so this internal lifecycle RPC is a valid
    // first contact for the DO (like connectClient/beginPairing). The caller
    // got the id from the owner's D1 rows; once bound, never accept another.
    const mismatch = this.clientIdConflict<SetWebhookInterestOk>(args.clientId);
    if (mismatch) return mismatch;
    await this.establishClientId(args.clientId);

    if (this.webhookInterest === args.attached) return { ok: true };
    this.webhookInterest = args.attached;
    await this.ctx.storage.put("webhookInterest", args.attached);
    SafeLogger.info("ClientSessionDO: webhook subscription interest changed", {
      clientId: args.clientId,
      attached: args.attached,
      pollTier: nextPollPlan(this.schedulerState(), Date.now(), this.interestState()).tier,
    });
    // Re-plan immediately; it turns an idle schedule hot (and
    // vice versa) without waiting for the previously armed interval.
    if (this.status === "connected") await this.ctx.storage.setAlarm(Date.now());
    return { ok: true };
  }

  // ==========================================================================
  // DurableObject lifecycle
  // ==========================================================================

  /**
   * T3.3 — design-spec §4.1's alarm-driven poll loop. Not part of
   * `ClientSessionRpc`: Cloudflare calls this directly when an armed alarm
   * fires, never via RPC.
   *
   * Follows §4.1's four rules exactly: (1) an alarm firing, not a
   * background loop, drives polling — this method IS that firing; (2) runs
   * a *bounded* number of `pollOnce` cycles (`nextPollPlan`'s
   * `cyclesThisFiring`, a plain finite `for` loop — never `while (true)` or
   * `for (;;)`, the anti-pattern rule 1 exists to forbid) before re-arming;
   * (3) persists the cursor after **every** cycle, not just on return, so a
   * mid-loop eviction cannot lose it; (4) does not apply here — WebSocket
   * hibernation is a different adapter shape entirely.
   *
   * A failed `pollOnce` cycle stops this firing's loop immediately (no
   * point running cycle N+1 against a platform that just rejected cycle
   * N) and is recorded as one failure for `nextPollPlan`'s backoff — the
   * *next* firing, not this one, is what actually backs off.
   */
  async alarm(): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.runAlarm();
    } finally {
      this.recordAlarmDuration(Date.now() - startedAt);
    }
  }

  private recordAlarmDuration(durationMs: number): void {
    // A pairing expiry can fire before the DO has a persisted client identity.
    // It is not a client polling cost signal, so omit it rather than placing
    // it in a shared "unknown" bucket that would make the alert un-actionable.
    if (!this.clientId || durationMs < 0) return;
    (this.observabilityOverride ?? this.env.OBSERVABILITY).writeDataPoint({
      indexes: [this.clientId],
      blobs: ["do_alarm_duration"],
      doubles: [durationMs],
    });
  }

  /** Test-only sink injection; production always writes to the Worker binding. */
  setObservabilityForTesting(sink: Pick<AnalyticsEngineDataset, "writeDataPoint">): void {
    this.observabilityOverride = sink;
  }

  private async runAlarm(): Promise<void> {
    await this.ready;
    if (await this.expirePairingIfDue()) return;
    if (this.pendingReauthEvents.length > 0) {
      await this.flushNeedsReauthEvent();
      if (this.pendingReauthEvents.length > 0 && this.status !== "connected") {
        // One DO has one alarm. Retrying a durable notification must not
        // postpone pairing expiry, and pairing expiry must not postpone the
        // retry: wake for whichever deadline arrives first.
        const retryAt = Date.now() + 60_000;
        await this.ctx.storage.setAlarm(this.pairingSnapshot
          ? Math.min(this.pairingSnapshot.expiresAt, retryAt)
          : retryAt);
        return;
      }
    }
    // A pairing attempt arms its own durable expiry alarm. It does not poll
    // the platform through the normal connected-client loop, so preserve
    // that alarm when a stale polling alarm happens to fire before expiry.
    if (this.pairingSnapshot && this.status !== "connected") {
      await this.ctx.storage.setAlarm(this.pairingSnapshot.expiresAt);
      return;
    }
    if (this.status === "needs_reauth") {
      return;
    }
    if (this.status !== "connected") {
      // Nothing to poll — no adapter session, and setStatus() already
      // cancelled the alarm on the transition out of "connected". Defensive
      // only: a stale alarm firing after eviction/reincarnation racing a
      // status change should not itself try to poll.
      return;
    }

    const adapter = await this.getOrCreateAdapter();
    // WeChat's chat header has a separate, short-lived presence signal. An
    // idle `getupdates` poll may be a minute away, so use the same DO
    // alarm to refresh presence without performing an early platform poll.
    const pollDueAt = this.health.nextPollAt;
    const presenceWakeGeneration = this.interestWakeGeneration;
    if (pollDueAt !== null && Date.now() < pollDueAt && this.isWechatPresenceRefresher(adapter)) {
      try {
        await this.refreshWechatPresence(adapter);
      } catch (error) {
        // Presence is UX state, not connection authority. Keep the regular
        // poll schedule intact and retry the refresh at the next short wake.
        SafeLogger.error("ClientSessionDO: failed to refresh WeChat presence", { detail: detailFromError(error) });
      }
      // A concurrent interaction registration has already armed its own
      // immediate alarm. Never replace it with this branch's stale presence
      // refresh deadline after awaiting refreshWechatPresence().
      if (this.status === "connected" && this.interestWakeGeneration === presenceWakeGeneration) {
        await this.ctx.storage.setAlarm(this.nextWakeAt(pollDueAt));
      }
      return;
    }
    await this.reconcileWebhookInterestFromD1();
    // Deliberately NOT captured once and reused for both the firing plan
    // and the rearm plan below (review round 1, T3.3): `pollOnce` awaits
    // real I/O, and Workers RPC lets another method (registerInterest(),
    // disconnect()) run to completion on this same instance while this
    // await is suspended — DO methods are not mutually exclusive across
    // await points, the same reasoning `send()`'s inFlightSends guard
    // exists for. If the rearm plan used a snapshot taken before the loop,
    // a registerInterest() call that lands mid-firing (exactly what T6.2's
    // future webhook/MCP wiring will do — a listener attaching right as a
    // scheduled poll happens to fire) would have its "wake up immediately"
    // effect silently overwritten by this method's own end-of-firing
    // re-arm, computed against stale (pre-registration) interest state.
    // Re-reading `this.interestExpiresAt` fresh for the rearm plan — the
    // same treatment `consecutiveFailures` already got — closes that.
    const firingPlan = nextPollPlan(this.schedulerState(), Date.now(), this.interestState());
    let platformLongPollTimeoutMs: number | undefined;

    for (let cycle = 0; cycle < firingPlan.cyclesThisFiring; cycle++) {
      // The firing plan is an upper bound, not permission to keep polling
      // hot for the entire batch after an interaction lease expires. A
      // pollOnce() already in flight can finish, but re-read live interest
      // before starting each subsequent cycle (T15.14 review regression).
      if (cycle > 0 && (this.status !== "connected" ||
        nextPollPlan(this.schedulerState(), Date.now(), this.interestState()).tier !== "hot")) break;
      try {
        const result = await adapter.pollOnce(this.pollCursor);
        this.pollCursor = result.cursor;
        if (result.longPollingTimeoutMs !== undefined) platformLongPollTimeoutMs = result.longPollingTimeoutMs;
        this.health.lastSuccessfulPollAt = Date.now();
        this.health.consecutiveFailures = 0;
        this.health.lastErrorCode = null;
      } catch (e) {
        this.health.consecutiveFailures += 1;
        const reauth = this.isReauthError(e);
        this.health.lastErrorCode = reauth ? "-14" : detailFromError(e);
        SafeLogger.error("Client poll failed", {
          clientId: this.clientId, platform: adapter.platform,
          consecutiveFailures: this.health.consecutiveFailures,
          reason: reauth ? "session_expired" : "poll_failed",
        });
        if (reauth) {
          // Edge-triggered: a transition only occurs once, so T6.1's later
          // webhook publisher has exactly one state transition to publish
          // no matter how many failing poll cycles follow it.
          this.health.reauthCooldownUntil = Date.now() + REAUTH_COOLDOWN_MS;
          await this.setStatus("needs_reauth");
        }
        // Rule 3: persist immediately, every cycle — not batched, not
        // deferred to this method's return. Cursor AND the health fields
        // that just changed (review round 1, T3.3: an eviction between
        // this cycle and the loop's natural end must not silently reset
        // backoff progress against a platform that is actively failing).
        await this.ctx.storage.put("pollCursor", this.pollCursor);
        await this.ctx.storage.put("health", this.health);
        break;
      }
      await this.ctx.storage.put("pollCursor", this.pollCursor);
      await this.ctx.storage.put("health", this.health);
    }

    // Re-check status: a concurrent disconnect()/setStatus() transition
    // could have run (and cancelled the alarm) while this firing's loop
    // was suspended on an await above (review round 1, T3.3) — re-arming
    // here would undo that cancellation for a client with nothing left to
    // poll. Bounded either way (the next firing's guard above would just
    // no-op), but not arming it at all is strictly more correct.
    if (this.status !== "connected") return;

    const rearmPlan = nextPollPlan(this.schedulerState(), Date.now(), this.interestState());
    // A long-poll platform tells us how long the preceding call was allowed
    // to block. Never schedule the next alarm faster than that upstream
    // cadence: doing so only queues redundant DO work while the provider
    // cannot produce an earlier answer (T5.3, design-spec §4.1).
    const nextPollAt = Date.now() + Math.max(rearmPlan.cadenceMs, platformLongPollTimeoutMs ?? 0);
    const rearmWakeGeneration = this.interestWakeGeneration;
    this.health.nextPollAt = nextPollAt;
    // persistHealth() awaits (a storage.put, sometimes a D1 write too) —
    // another concurrent disconnect() can still complete during THIS await
    // and null out this.health.nextPollAt (round-2 review, T3.3: the
    // status re-check above narrows but does not close this window, since
    // it happens before persistHealth's own await, not after). Re-check
    // status once more and use the local `nextPollAt`, not the
    // (concurrently-mutable) `this.health.nextPollAt`, for the actual
    // setAlarm call — never pass a possibly-nulled value to a DO storage
    // API typed to reject it.
    await this.persistHealth(false);
    if (this.status !== "connected") return;
    // setInterestExpiry() may have run while persistHealth() yielded, put
    // nextPollAt at "now", and armed an immediate hot wake. This older alarm
    // must not clobber that correct wake with its stale local rearm time.
    if (this.interestWakeGeneration !== rearmWakeGeneration) return;
    await this.ctx.storage.setAlarm(this.nextWakeAt(nextPollAt));
  }

  /** Deliberately structural: core cannot import the WeChat adapter without
   * creating a package cycle, but IlinkPollError exposes this stable protocol
   * field and no other adapter error is treated as a credential expiry. */
  private isReauthError(error: unknown): boolean {
    return typeof error === "object" && error !== null && (error as { errcode?: unknown }).errcode === -14;
  }

  async beginPairing(args: BeginPairingArgs): Promise<RpcResult<BeginPairingOk>> {
    await this.ready;
    const conflict = this.clientIdConflict<BeginPairingOk>(args.clientId);
    if (conflict) return conflict;
    await this.establishClientId(args.clientId);
    if (!await this.clientOwnerIsActive()) {
      return errResult("client_wrong_state", false, "client owner is deactivated and must be reactivated before pairing");
    }
    await this.invalidateAdapterCredentialRestoreForPairing();

    // Clear a prior attempt through the same terminal path an alarm uses.
    // This await is safe: after it settles the synchronous reservation below
    // still gives concurrent beginPairing() calls exactly one winner.
    await this.expirePairingIfDue();

    // pairing-events.ts: pairing is "a short-lived (≤5 min),
    // single-attempt-at-a-time flow per client" — enforce it. This check
    // AND the reservation write below it must happen with NO `await`
    // between them (review round 2, T3.2: the original guard checked
    // `this.pairingSnapshot` synchronously but only *wrote* it after two
    // further awaits — adapter.beginPairing() and iterator.next() — so two
    // genuinely concurrent beginPairing() calls both observed it unset and
    // both proceeded, empirically reproduced by the round-2 reviewer). This
    // now mirrors send()'s inFlightSends guard: check-then-reserve in one
    // synchronous stretch, so a second concurrent call sees the reservation
    // before it can race past this point. A snapshot past its TTL is
    // treated as abandoned — no terminal event ever arrived to clean it up
    // (T5.2's job, not this skeleton's) — and is superseded so a fresh
    // attempt can start.
    const activePairingSession = this.pairingSnapshot
      ? this.pairingRegistry.get(this.pairingSnapshot.pairingSessionId)
      : undefined;
    if (
      this.pairingSnapshot
      && this.pairingSnapshot.expiresAt > Date.now()
      && (activePairingSession || this.pairingStartInFlight === this.pairingSnapshot.pairingSessionId)
    ) {
      return errResult(
        "client_wrong_state",
        false,
        "a pairing attempt is already in progress for this client",
      );
    }
    // PairingSession is deliberately heap-only. After a DO eviction its
    // serialisable snapshot remains, but its registry entry does not; treat
    // that snapshot as abandoned so the owner can re-pair immediately instead
    // of being locked out until the old five-minute TTL elapses.
    const abandonedSnapshot = this.pairingSnapshot;
    const pairingSessionId = crypto.randomUUID();
    const expiresAt = Date.now() + PAIRING_TTL_MS;
    this.pairingSnapshot = { pairingSessionId, expiresAt, initiatedByUserId: args.initiatedByUserId };
    this.pairingStartInFlight = pairingSessionId;
    // --- everything above this line is synchronous; the reservation is now
    // visible to any concurrent beginPairing() call before this one's first
    // `await` below. ---

    if (abandonedSnapshot) {
      this.pairingRegistry.delete(abandonedSnapshot.pairingSessionId);
      // An expired snapshot or an eviction-orphaned live session must not
      // leave its single-pass iterator waiting while the replacement attempt
      // is active.
      void activePairingSession?.abort();
    }
    // A prior terminal result belongs only to its old session ID. Clear it
    // before the new attempt can be observed, so a stale failure cannot be
    // replayed to this attempt's EventSource.
    this.latestPairingEvent = undefined;
    this.latestPairingEventSessionId = undefined;
    await this.ctx.storage.delete("pairingLatestEvent");
    await this.ctx.storage.put("pairingSnapshot", this.pairingSnapshot);

    const adapter = await this.getOrCreateAdapter({ restoreCredentials: false });
    let session;
    try {
      session = await adapter.beginPairing();
    } catch (e) {
      // Release the reservation — a failed attempt must not permanently
      // block retries.
      this.pairingSnapshot = undefined;
      await this.ctx.storage.delete("pairingSnapshot");
      if (this.pairingStartInFlight === pairingSessionId) this.pairingStartInFlight = undefined;
      return errResult("platform_rejected", true, detailFromError(e));
    }

    this.pairingRegistry.set(pairingSessionId, session);
    if (this.pairingStartInFlight === pairingSessionId) this.pairingStartInFlight = undefined;

    // Pull the first event ourselves before returning, so latestPairingEvent
    // (subscribePairing()'s snapshot source) is never undefined for a
    // caller that subscribes immediately after beginPairing() resolves.
    const iterator = (session.events as AsyncIterable<PairingEvent>)[Symbol.asyncIterator]();
    const first = await iterator.next();
    let firstWasTerminal = false;
    if (!first.done) {
      await this.recordPairingEvent(pairingSessionId, first.value);
      if (first.value.type === "confirmed") {
        firstWasTerminal = true;
        await this.setStatus("connected");
      } else if (first.value.type === "failed") {
        firstWasTerminal = true;
        await this.setStatus("disconnected");
      }
    }
    // Deliberately NOT ctx.waitUntil(): it is a no-op on Durable Objects.
    // The pending iterator I/O keeps this incarnation active while a live
    // session exists; an eviction can still happen and is handled by the
    // persisted snapshot/re-pair recovery path above.
    void this.consumePairingEvents(pairingSessionId, iterator);

    // A transport can fail between issuing the QR and the browser attaching
    // its EventSource. Do not overwrite that terminal state with `pairing`.
    if (!firstWasTerminal) {
      await this.setStatus("pairing");
    }
    // The alarm is the expiry backstop even when nobody has an SSE stream
    // open. The adapter may also schedule this timestamp; setting the same
    // one here makes the DO-level lifecycle contract explicit and generic.
    await this.ctx.storage.setAlarm(this.pendingReauthEvents.length > 0
      ? Math.min(expiresAt, Date.now() + 60_000)
      : expiresAt);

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
   * NOT implemented here either (review round 1, T3.2 — flagged, not fixed,
   * pending T5.2): no explicit signal to a live subscriber when the DO
   * itself is evicted mid-consumption. The `ReadableStream` simply stops
   * emitting (its `controller` is never closed or errored), which reads to a
   * consumer as a stall rather than a clean end — the DO-eviction case needs
   * its own documented behavior once T5.2's reducer exists to drive it.
   */
  async subscribePairing(args: SubscribePairingArgs): Promise<RpcResult<SubscribePairingOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<SubscribePairingOk>(args.clientId);
    if (mismatch) return mismatch;

    const session = this.pairingRegistry.get(args.pairingSessionId);
    const snapshot = this.latestPairingEvent;
    // The terminal event is persisted separately from the live heap-only
    // session. This covers an immediate upstream failure between a successful
    // create/re-pair response and the browser's first SSE request; the user
    // sees the real outcome rather than a misleading `no_pairing_in_progress`.
    if (
      !session
      && snapshot
      && this.latestPairingEventSessionId === args.pairingSessionId
      && (snapshot.type === "confirmed" || snapshot.type === "failed")
    ) {
      return { ok: true, snapshot, events: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }) };
    }
    if (!session || !snapshot) {
      return errResult("pairing_session_not_found", false);
    }

    let unsubscribe: (() => void) | undefined;
    const events = new ReadableStream<Uint8Array>({
      start: (controller) => {
        // A reconnect can land in the narrow interval after the consumer has
        // observed a terminal event but before it has removed the heap-only
        // handle. The snapshot already tells the browser the outcome; leave
        // no dangling stream or subscriber behind.
        if (snapshot.type === "confirmed" || snapshot.type === "failed") {
          controller.close();
          return;
        }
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

    const adapter = await this.getOrCreateAdapter();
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

  /** Added T4.3 — see `UploadMediaArgs`'s doc comment (wire.ts) for why this
   *  exists. A thin relay: the handler already buffered and size-capped the
   *  upload, so this method's only job is reaching the adapter.
   *
   *  No reauth-cooldown gating, unlike `send`/`setTyping`. Round-1 review
   *  (T4.3): §11's rule ("pauses all API calls for that client for an hour")
   *  reads as covering this too — `adapter.uploadMedia` is exactly as much
   *  a platform call as `adapter.setTyping`, and the earlier framing here
   *  ("the gateway's own R2 copy and the platform CDN push are independent
   *  concerns") didn't actually engage with that. The real reason this is
   *  left ungated is narrower: `openapi.yaml`'s `uploadMedia` route (C1.2,
   *  FINAL) declares no `423` response, so gating it now would mean either
   *  returning an error shape no caller is contractually told to expect, or
   *  reopening C1.2 to add one — both bigger than this review round's
   *  scope. Left as a known, disclosed gap rather than silently
   *  "independent concerns" reasoning that doesn't hold up. */
  async uploadMedia(args: UploadMediaArgs): Promise<RpcResult<UploadMediaOk>> {
    await this.ready;
    const mismatch = this.clientIdMismatch<UploadMediaOk>(args.clientId);
    if (mismatch) return mismatch;

    const adapter = await this.getOrCreateAdapter();
    try {
      if (!await this.clientOwnerIsActive()) return errResult("client_not_found", false, "Client owner is unavailable");
      let stream: ReadableStream<Uint8Array>;
      if (args.stored) {
        const object = await this.env.MEDIA.get(`${args.clientId}/${args.attachmentId}`);
        if (!object) throw new Error("Stored media is missing from R2");
        if (object.size > MAX_MEDIA_BYTES || object.httpMetadata?.contentType !== args.mime) {
          await object.body.cancel().catch(() => undefined); throw new Error("Invalid stored media metadata");
        }
        stream = object.body;
      } else {
        // Compatibility for trusted legacy callers only. Full-size public
        // uploads use the stored variant and never send payloads over RPC.
        if (args.bytes.byteLength > MAX_INLINE_MEDIA_BYTES) throw new Error("Use the stored-media RPC for large uploads");
        stream = new Response(args.bytes).body!;
      }
      let ref: AttachmentRef;
      try { ref = await adapter.uploadMedia(stream, args.mime, args.attachmentId); }
      finally { if (!stream.locked) await stream.cancel().catch(() => undefined); }
      if (!ref.platformRef) return { ok: true, contentType: ref.contentType, sizeBytes: ref.sizeBytes };
      const keyRing = this.mediaKeyRing();
      const encrypted = await encryptCredential(ref.platformRef, keyRing, this.currentMediaKeyId(keyRing));
      return {
        ok: true,
        contentType: ref.contentType,
        sizeBytes: ref.sizeBytes,
        platformRefBlob: Uint8Array.from(encrypted.blob).buffer,
        platformRefKeyId: encrypted.keyId,
      };
    } catch (e) {
      return errResult("platform_rejected", true, detailFromError(e));
    }
  }

  /**
   * T12.1's operational-only RPC. It is intentionally absent from C1.5 and
   * has no HTTP route: the scheduled rotation coordinator is its sole caller.
   * The owning DO retains the decrypt capability, while the API Worker only
   * chooses which client DO to invoke. Retaining both key generations before
   * calling this makes row-by-row progress safe with no downtime.
   */
  async rotateEncryptedBlobs(args: {
    clientId: string;
    targetKeyId: string;
  }): Promise<{ clientCredentialRotated: boolean; attachmentReferencesRotated: number }> {
    await this.ready;
    const keyRing = this.mediaKeyRing();
    if (!keyRing[args.targetKeyId]) throw new Error(`target key_id ${args.targetKeyId} is not present in the configured key ring`);

    const client = await this.env.DB.prepare(
      "SELECT credential_blob, key_id FROM clients WHERE id = ?",
    ).bind(args.clientId).first<{ credential_blob: ArrayBuffer | null; key_id: string | null }>();
    if (!client) throw new Error(`cannot rotate unknown client ${args.clientId}`);
    if ((client.credential_blob === null) !== (client.key_id === null)) {
      throw new Error(`client ${args.clientId} has inconsistent credential encryption columns`);
    }

    const attachments = await this.env.DB.prepare(
      "SELECT id, platform_ref_blob, key_id FROM attachments WHERE client_id = ? AND (platform_ref_blob IS NOT NULL OR key_id IS NOT NULL)",
    ).bind(args.clientId).all<{ id: string; platform_ref_blob: ArrayBuffer | null; key_id: string | null }>();
    if (attachments.results.some((attachment) => (attachment.platform_ref_blob === null) !== (attachment.key_id === null))) {
      throw new Error(`client ${args.clientId} has inconsistent attachment encryption columns`);
    }

    const writes: D1PreparedStatement[] = [];
    let clientCredentialRotated = false;
    if (client.credential_blob && client.key_id && client.key_id !== args.targetKeyId) {
      const rotated = await rotateCredentialKey(new Uint8Array(client.credential_blob), client.key_id, args.targetKeyId, keyRing);
      writes.push(this.env.DB.prepare(
        "UPDATE clients SET credential_blob = ?, key_id = ?, updated_at = ? WHERE id = ? AND key_id = ?",
      ).bind(Uint8Array.from(rotated.blob).buffer, rotated.keyId, Date.now(), args.clientId, client.key_id));
      clientCredentialRotated = true;
    }

    let attachmentReferencesRotated = 0;
    for (const attachment of attachments.results) {
      if (!attachment.platform_ref_blob || !attachment.key_id) continue;
      if (attachment.key_id === args.targetKeyId) continue;
      const rotated = await rotateCredentialKey(
        new Uint8Array(attachment.platform_ref_blob),
        attachment.key_id,
        args.targetKeyId,
        keyRing,
      );
      writes.push(this.env.DB.prepare(
        "UPDATE attachments SET platform_ref_blob = ?, key_id = ? WHERE id = ? AND client_id = ? AND key_id = ?",
      ).bind(Uint8Array.from(rotated.blob).buffer, rotated.keyId, attachment.id, args.clientId, attachment.key_id));
      attachmentReferencesRotated += 1;
    }
    if (writes.length > 0) await this.env.DB.batch(writes);
    return { clientCredentialRotated, attachmentReferencesRotated };
  }

  private mediaKeyRing(): KeyRing {
    if (this.mediaKeyRingOverride) return this.mediaKeyRingOverride;
    return keyRingFromWorkerSecrets(this.env as unknown as {
      MASTER_KEY?: string;
      MASTER_KEY_RING_JSON?: string;
    });
  }

  /** New envelopes use the configured current key while existing rows remain
   * decryptable through every entry retained in the ring during rotation. */
  private currentMediaKeyId(keyRing: KeyRing): string {
    return currentKeyIdFromWorkerSecrets(this.env as unknown as {
      MASTER_KEY?: string;
      MASTER_KEY_RING_JSON?: string;
      MASTER_KEY_CURRENT_ID?: string;
    }, keyRing);
  }

  /** Protected composition-root seams. They keep encryption/decryption in
   * core while allowing apps/api to construct a concrete transport with the
   * durable callbacks it needs, without importing crypto internals. */
  protected requireAdapterClientId(): string {
    if (!this.clientId) throw new Error("adapter requested before a client id was established");
    return this.clientId;
  }

  protected async saveAdapterState(key: string, value: unknown): Promise<void> {
    await this.ctx.storage.put(key, value);
  }

  protected async clearAdapterState(key: string): Promise<void> {
    await this.ctx.storage.delete(key);
  }

  protected async setAdapterAlarm(at: number): Promise<void> {
    await this.ctx.storage.setAlarm(at);
  }

  protected async clearAdapterAlarm(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
  }

  protected async encryptAdapterSecret(secret: string): Promise<{ blob: Uint8Array; keyId: string }> {
    const keyRing = this.mediaKeyRing();
    return encryptCredential(secret, keyRing, this.currentMediaKeyId(keyRing));
  }

  protected async persistIlinkTransportCredentials(state: { baseUrl: string; botToken?: string }): Promise<void> {
    const clientId = this.requireAdapterClientId();
    if (state.botToken) {
      const encrypted = await this.encryptAdapterSecret(state.botToken);
      const result = await this.env.DB.prepare(
        `UPDATE clients SET base_url = ?, credential_blob = ?, key_id = ?, updated_at = ?
          WHERE id = ? AND EXISTS (SELECT 1 FROM users WHERE users.id = clients.user_id AND users.disabled = 0)`,
      ).bind(state.baseUrl, Uint8Array.from(encrypted.blob).buffer, encrypted.keyId, Date.now(), clientId).run();
      if ((result.meta?.changes ?? 0) !== 1) throw new Error("cannot persist credentials for a deactivated client owner");
      return;
    }
    const result = await this.env.DB.prepare(
      `UPDATE clients SET base_url = ?, updated_at = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM users WHERE users.id = clients.user_id AND users.disabled = 0)`,
    ).bind(state.baseUrl, Date.now(), clientId).run();
    if ((result.meta?.changes ?? 0) !== 1) throw new Error("cannot persist transport state for a deactivated client owner");
  }

  protected async persistConfirmedIlinkPairing(input: {
    encryptedToken: Uint8Array;
    keyId: string;
    ilinkBotId: string;
    ownerIlinkUserId: string;
    allowFrom: string[];
  }): Promise<void> {
    const clientId = this.requireAdapterClientId();
    const result = await this.env.DB.prepare(
      `UPDATE clients SET credential_blob = ?, key_id = ?, ilink_bot_id = ?, ilink_user_id = ?, allow_from = ?, updated_at = ?
        WHERE id = ? AND EXISTS (SELECT 1 FROM users WHERE users.id = clients.user_id AND users.disabled = 0)`,
    ).bind(
      Uint8Array.from(input.encryptedToken).buffer,
      input.keyId,
      input.ilinkBotId,
      input.ownerIlinkUserId,
      JSON.stringify(input.allowFrom),
      Date.now(),
      clientId,
    ).run();
    if ((result.meta?.changes ?? 0) !== 1) throw new Error("cannot persist pairing credentials for a deactivated client owner");
  }

  /** Every credential or connected-state write consults the durable user
   * lifecycle flag. This is deliberately a D1 check, not cached DO state:
   * account deactivation is allowed to race pairing and must win. */
  private async clientOwnerIsActive(): Promise<boolean> {
    if (!this.clientId) return false;
    const row = await this.env.DB.prepare(
      "SELECT users.disabled FROM clients JOIN users ON users.id = clients.user_id WHERE clients.id = ?",
    ).bind(this.clientId).first<{ disabled: 0 | 1 }>();
    return row?.disabled === 0;
  }

  private async resolveAttachmentPlatformRef(
    content: OutboundContent,
    target?: Parameters<PlatformAdapter["sendMessage"]>[0],
  ): Promise<OutboundContent> {
    if (content.type === "text" || !content.attachment.id) return content;
    const attachment = await getAttachment(this.env.DB, content.attachment.id);
    if (!attachment?.platform_ref_blob || !attachment.key_id) return content;
    const decrypted = await decrypt(new Uint8Array(attachment.platform_ref_blob), attachment.key_id, this.mediaKeyRing());
    // `getuploadurl` binds the CDN reference to its `to_user_id`. The
    // encrypted attachment record therefore holds a tiny per-recipient map,
    // never one global reference that could be replayed into a different
    // conversation. Older non-WeChat/global references remain usable when
    // no reply target is supplied (the generic uploadMedia path).
    const platformRef = target ? this.referenceForTarget(decrypted, target) : decrypted;
    if (!platformRef) return content;
    return { ...content, attachment: { ...content.attachment, platformRef } };
  }

  private referenceForTarget(
    serialized: string,
    target: Parameters<PlatformAdapter["sendMessage"]>[0],
  ): string | undefined {
    try {
      const parsed: unknown = JSON.parse(serialized);
      if (!parsed || typeof parsed !== "object") return undefined;
      const store = parsed as { v?: unknown; refs?: unknown };
      if (store.v !== 1 || !store.refs || typeof store.refs !== "object") return undefined;
      const reference = (store.refs as Record<string, unknown>)[target.replyToUserExternalId ?? ""];
      return typeof reference === "string" ? reference : undefined;
    } catch {
      return undefined;
    }
  }

  private async persistReferenceForTarget(
    stored: NonNullable<Awaited<ReturnType<typeof getAttachment>>>,
    target: Parameters<PlatformAdapter["sendMessage"]>[0],
    platformRef: string,
  ): Promise<void> {
    const replyToUserId = target.replyToUserExternalId;
    if (!replyToUserId) throw new Error("cannot persist a media reference without a reply target");
    let refs: Record<string, string> = {};
    if (stored.platform_ref_blob && stored.key_id) {
      const previous = await decrypt(new Uint8Array(stored.platform_ref_blob), stored.key_id, this.mediaKeyRing());
      try {
        const parsed: unknown = JSON.parse(previous);
        if (parsed && typeof parsed === "object") {
          const candidate = parsed as { v?: unknown; refs?: unknown };
          if (candidate.v === 1 && candidate.refs && typeof candidate.refs === "object") {
            refs = Object.fromEntries(Object.entries(candidate.refs).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
          }
        }
      } catch {
        // An older/global reference cannot safely be assigned to a target.
        // Replace it rather than risk replaying it to the wrong recipient.
      }
    }
    refs[replyToUserId] = platformRef;
    const keyRing = this.mediaKeyRing();
    const encrypted = await encryptCredential(JSON.stringify({ v: 1, refs }), keyRing, this.currentMediaKeyId(keyRing));
    await updateAttachmentPlatformRef(
      this.env.DB,
      stored.id,
      stored.client_id,
      Uint8Array.from(encrypted.blob).buffer,
      encrypted.keyId,
    );
  }

  /** Resolves the D1 attachment record rather than trusting a caller's R2
   * metadata, lets the adapter perform a recipient-bound CDN upload, then
   * commits the encrypted reference before the actual platform send. This
   * ordering is what makes an outbound Queue retry reuse the same CDN object.
   */
  private async prepareOutboundAttachment(
    adapter: PlatformAdapter,
    target: Parameters<PlatformAdapter["sendMessage"]>[0],
    content: OutboundContent,
  ): Promise<OutboundContent> {
    if (content.type === "text" || !content.attachment.id) return content;
    const stored = await getAttachment(this.env.DB, content.attachment.id);
    if (!stored || stored.client_id !== this.clientId) throw new Error("unknown attachment for this client");

    const resolved = await this.resolveAttachmentPlatformRef({
      ...content,
      attachment: {
        id: stored.id,
        contentType: stored.content_type,
        sizeBytes: stored.size_bytes,
        ...(stored.file_name ? { fileName: stored.file_name } : {}),
        r2Key: stored.r2_key,
      },
    }, target);
    // `resolveAttachmentPlatformRef` is intentionally generic because its
    // retry caller also handles text. This path began with an attachment;
    // retain that discriminant after the await for TypeScript and as a guard
    // against a future resolver regression.
    if (resolved.type === "text") throw new Error("attachment resolution returned text content");
    const prepared = await withMediaTransfer(async () => {
      const object = await this.env.MEDIA.get(stored.r2_key);
      if (!object) throw new Error("attachment bytes are missing from R2");
      try { return await adapter.prepareAttachment!(target, resolved.attachment, object.body); }
      finally { if (!object.body.locked) await object.body.cancel().catch(() => undefined); }
    });
    if (!prepared.platformRef || prepared.platformRef === resolved.attachment.platformRef) {
      return { ...resolved, attachment: prepared };
    }
    await this.persistReferenceForTarget(stored, target, prepared.platformRef);
    return { ...resolved, attachment: prepared };
  }
}
