/**
 * Chat Gateway — C1.5 queue-envelope sufficiency proof (T3.4, written first)
 *
 * C1.5's "Done when": *"the queue envelopes are proven sufficient by writing
 * T3.4's persistence test against them before either side exists."* This is
 * that test. It is NOT T3.4 — T3.4 runs against real local Queues + D1 and a
 * real DO producer. What it shares with T3.4 is the part that has to be
 * settled at contract time: whether `InboundEventEnvelope` /
 * `OutboundSendEnvelope` / `DeadLetterEnvelope` (wire.ts) carry enough
 * information for T3.4's three assertions to be *implementable at all*
 * against C1.1's schema, with no field the envelope lacks and no schema
 * change to C1.1 (already proposed FINAL).
 *
 * Substitutions, stated plainly so nobody mistakes this for the real thing:
 *   - Cloudflare Queues → `SimQueue` below: at-least-once, unordered
 *     delivery, batched, per-message ack/retry/DLQ, `attempts` counter,
 *     `max_retries` → dead-letter. Modelled on the real semantics
 *     specifically where they make the contract's job harder (reordering
 *     and redelivery), not where they make it easier.
 *   - D1 → `node:sqlite` in-memory, loaded from the real
 *     `contracts/schema.sql`. D1 *is* SQLite, and every mechanism relied on
 *     here (partial unique indexes, `ON CONFLICT … DO UPDATE … RETURNING`,
 *     the guarded `UPDATE`) is plain SQLite, not a D1 extension.
 *   - The DO producer → deterministic synthetic envelope generation.
 *
 * The three T3.4 assertions, restated as what this file checks:
 *   1. 1,000 messages across 20 conversations land exactly once each,
 *      **enforced by C1.1's `UNIQUE(client_id, external_id)`** — the
 *      consumer here does a bare INSERT and catches the constraint
 *      violation; it never pre-SELECTs (see `DEDUP_IS_NOT_A_FAILURE`).
 *   2. A poisoned message reaches the DLQ without blocking the queue.
 *   3. Each conversation's `context_token` reflects its most recent inbound
 *      message — proven under shuffled delivery, with a control assertion
 *      that a naive unguarded write would have failed.
 */

import { describe, it, expect } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { fileURLToPath } from "node:url";
import {
  CONTEXT_TOKEN_RECENCY_RULE,
  DEDUP_CONSTRAINTS,
  DEDUP_IS_NOT_A_FAILURE,
  QUEUE_CONSUMER_ACK_POLICY,
  QUEUE_NAMES,
  WIRE_VERSION,
  type DeadLetterEnvelope,
  type DeadLetterStage,
  type InboundEventEnvelope,
  type OutboundSendEnvelope,
  type QueueName,
  type WireError,
} from "./wire.js";

const SCHEMA_PATH = fileURLToPath(new URL("./schema.sql", import.meta.url));

const CLIENT_ID = "client-0001";
const USER_ID = "user-0001";
const CONVERSATION_COUNT = 20;
const MESSAGE_COUNT = 1000;
const REDELIVERY_COUNT = 60;
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = 3;

// ============================================================================
// Test doubles: the queue, and the D1-shaped database
// ============================================================================

interface SimMessage {
  /** Queue-assigned id, distinct from the envelope's own `envelopeId`. */
  id: string;
  /** The raw body bytes as the consumer receives them — a string, because a
   *  poisoned message is precisely one whose bytes are not a valid envelope
   *  and therefore cannot be modelled as a typed object. */
  body: string;
  attempts: number;
  firstAttemptAt: number;
  lastAttemptAt: number;
}

type Disposition =
  | { kind: "ack" }
  | { kind: "retry" }
  | { kind: "dlq"; stage: DeadLetterStage; failure: WireError };

/**
 * At-least-once, unordered, batched queue with per-message acknowledgement
 * (`QUEUE_CONSUMER_ACK_POLICY`). Retries are appended to the tail, so a
 * retried message is interleaved with fresh traffic exactly as it would be
 * in production — which is what makes assertion 3's guarded write load-
 * bearing rather than decorative.
 */
class SimQueue {
  private pending: SimMessage[] = [];
  private seq = 0;
  readonly dlq: DeadLetterEnvelope[] = [];
  batchesProcessed = 0;

  constructor(
    private readonly sourceQueue: QueueName,
    private readonly dlqQueue: QueueName,
  ) {}

  send(body: string): void {
    const now = Date.now();
    this.pending.push({
      id: `q-${++this.seq}`,
      body,
      attempts: 0,
      firstAttemptAt: now,
      lastAttemptAt: now,
    });
  }

  /** Drains the queue, handing the consumer batches of `BATCH_SIZE`. */
  drain(consume: (msg: SimMessage) => Disposition): void {
    let guard = 0;
    while (this.pending.length > 0) {
      if (++guard > 100_000) throw new Error("drain did not converge");
      const batch = this.pending.splice(0, BATCH_SIZE);
      this.batchesProcessed++;
      for (const msg of batch) {
        msg.attempts++;
        msg.lastAttemptAt = Date.now();
        const disposition = consume(msg);
        if (disposition.kind === "ack") continue;
        if (disposition.kind === "retry") {
          if (msg.attempts >= MAX_ATTEMPTS) {
            this.deadLetter(msg, "persist", {
              code: "persistence_failed",
              retryable: true,
              detail: "max attempts exhausted",
            });
            continue;
          }
          // Tail, not head — a retried message must not hold up the batch
          // behind it.
          this.pending.push(msg);
          continue;
        }
        this.deadLetter(msg, disposition.stage, disposition.failure);
      }
    }
  }

  private deadLetter(
    msg: SimMessage,
    stage: DeadLetterStage,
    failure: WireError,
  ): void {
    let decoded: InboundEventEnvelope | OutboundSendEnvelope | undefined;
    let originalEnvelopeId: string | undefined;
    let clientId: string | undefined;
    try {
      const parsed = JSON.parse(msg.body) as Partial<InboundEventEnvelope>;
      if (parsed && typeof parsed === "object") {
        decoded = parsed as InboundEventEnvelope;
        originalEnvelopeId = parsed.envelopeId;
        clientId = parsed.clientId;
      }
    } catch {
      // Un-decodable: `raw` is the only recoverable form. This is exactly
      // the case a `{ envelope: T }`-shaped DLQ record could not represent.
    }
    this.dlq.push({
      v: WIRE_VERSION,
      kind: "dead_letter",
      envelopeId: `dl-${msg.id}`,
      sourceQueue: this.sourceQueue,
      dlqQueue: this.dlqQueue,
      deadLetteredAt: Date.now(),
      attempts: msg.attempts,
      firstAttemptAt: msg.firstAttemptAt,
      lastAttemptAt: msg.lastAttemptAt,
      stage,
      failure,
      payload: {
        decoded,
        raw: Buffer.from(msg.body, "utf8").toString("base64"),
        originalEnvelopeId,
        clientId,
      },
    });
  }
}

function openDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(SCHEMA_PATH, "utf8"));
  const now = 1_760_000_000_000;
  db.prepare(
    "INSERT INTO users(id,email,is_admin,created_at,updated_at) VALUES(?,?,0,?,?)",
  ).run(USER_ID, "owner@example.test", now, now);
  db.prepare(
    "INSERT INTO clients(id,user_id,platform,status,created_at,updated_at) VALUES(?,?,?,?,?,?)",
  ).run(CLIENT_ID, USER_ID, "wechat", "connected", now, now);
  return db;
}

/**
 * The only database handle the consumer below is given, and it records every
 * statement prepared through it.
 *
 * This exists because of a real gap found while mutation-testing this file:
 * an alternative consumer that deduplicates with a `SELECT … WHERE
 * client_id=? AND external_id=?` *before* inserting passed every other
 * assertion here, because a single-threaded simulation cannot observe the
 * race that makes a pre-check wrong. T3.4's requirement is about the
 * mechanism — "enforced by C1.1's `UNIQUE(client_id, external_id)`, **not**
 * by application-level best effort" — so the mechanism is what gets
 * asserted, structurally, in `no standalone SELECT against messages`.
 */
interface RecordingDb {
  prepare(sql: string): ReturnType<DatabaseSync["prepare"]>;
  readonly sqlLog: string[];
}

function recording(db: DatabaseSync): RecordingDb {
  const sqlLog: string[] = [];
  return {
    sqlLog,
    prepare(sql) {
      sqlLog.push(sql);
      return db.prepare(sql);
    },
  };
}

function isUniqueViolation(err: unknown, columns: readonly string[]): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.includes("UNIQUE constraint failed") &&
    columns.every((c) => message.includes(c))
  );
}

// ============================================================================
// Deterministic synthetic traffic
// ============================================================================

/** mulberry32 — a fixed seed, so a failure is reproducible rather than a
 *  flake somebody reruns until it passes. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE_TIME = 1_760_000_000_000;

function makeInboundEnvelope(index: number): InboundEventEnvelope {
  const conversationIndex = index % CONVERSATION_COUNT;
  // Strictly increasing and globally unique, so "most recent" is
  // unambiguous. Ties are a documented last-writer-wins case in
  // CONTEXT_TOKEN_RECENCY_RULE and are deliberately not exercised here.
  const sentAt = BASE_TIME + index * 1000;
  return {
    v: WIRE_VERSION,
    kind: "inbound_message",
    envelopeId: `env-${index}`,
    clientId: CLIENT_ID,
    userId: USER_ID,
    platform: "wechat",
    conversation: {
      externalId: `wx-conv-${conversationIndex}`,
      type: conversationIndex % 4 === 0 ? "group" : "direct",
      displayName: `Conversation ${conversationIndex}`,
      participantExternalIds: [`wx-user-${conversationIndex}`],
    },
    fromContactExternalId: `wx-user-${conversationIndex}`,
    message: {
      externalId: `wx-msg-${index}`,
      contentType: "text",
      body: `message ${index}`,
      sentAt,
    },
    contextToken: `ctx-${conversationIndex}-${index}`,
    receivedAt: sentAt + 25,
    producer: { incarnation: 1, cycle: Math.floor(index / 50), producedAt: sentAt + 30 },
  };
}

/** Two distinct poison shapes, because they exercise different DLQ paths. */
const POISON_UNDECODABLE = '{"v":1,"kind":"inbound_message","clientId":"client-0001"';
const POISON_MALFORMED = JSON.stringify({
  v: WIRE_VERSION,
  kind: "inbound_message",
  envelopeId: "env-poison-malformed",
  clientId: CLIENT_ID,
  userId: USER_ID,
  platform: "wechat",
  conversation: { externalId: "wx-conv-0", type: "direct" },
  fromContactExternalId: "wx-user-0",
  // No `message.externalId` — undedupable by C1.1's partial index, which
  // wire.ts requires the consumer to reject rather than insert.
  message: { contentType: "text", body: "no external id", sentAt: BASE_TIME },
  receivedAt: BASE_TIME,
  producer: { incarnation: 1, cycle: 0, producedAt: BASE_TIME },
});

// ============================================================================
// The consumer under test (the part T3.4 will implement for real)
// ============================================================================

interface ConsumerStats {
  inserted: number;
  dedupedByConstraint: number;
  contextTokenWrites: number;
  contextTokenSuppressed: number;
  transientFailures: number;
}

/**
 * Faults injected to make the at-least-once path real rather than assumed:
 *  - `preInsert`: fails before persisting on its first attempt → retried →
 *    succeeds. Proves a retryable failure does not dead-letter.
 *  - `postInsert`: persists, then fails before acking → redelivered → the
 *    second attempt hits the dedup constraint. This is the actual shape of
 *    at-least-once delivery in production and the reason dedup cannot be an
 *    application-level pre-check.
 */
interface FaultPlan {
  preInsert: Set<string>;
  postInsert: Set<string>;
}

function makeConsumer(db: RecordingDb, faults: FaultPlan) {
  // Correction from an earlier draft (T3.4 review round 1): this reference
  // consumer originally overwrote `participants` with `excluded.participants`
  // on every re-observation. A single InboundEventEnvelope only ever reveals
  // its own sender (wire.ts), so that blind overwrite silently dropped every
  // previously-observed sender in a group conversation the moment a
  // different member sent a message. Fixed here (and in the real consumer,
  // packages/core/src/db/repository.ts's upsertConversationOnObservation) to
  // atomically set-union the old and new participant arrays via SQLite's
  // JSON1 functions, so this proof-of-sufficiency doesn't keep modeling a
  // known-bad pattern as if it were correct.
  const upsertConversation = db.prepare(
    `INSERT INTO conversations(id,client_id,type,external_id,display_name,participants,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(client_id,external_id) DO UPDATE SET
       display_name = excluded.display_name,
       participants = (
         SELECT json_group_array(p) FROM (
           SELECT value AS p FROM json_each(conversations.participants)
           UNION
           SELECT value AS p FROM json_each(excluded.participants)
         )
       ),
       updated_at   = excluded.updated_at
     RETURNING id`,
  );
  const upsertContact = db.prepare(
    `INSERT INTO contacts_cache(id,client_id,external_id,display_name,created_at,updated_at)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(client_id,external_id) DO UPDATE SET updated_at = excluded.updated_at`,
  );
  const insertMessage = db.prepare(
    `INSERT INTO messages(id,conversation_id,client_id,direction,content_type,body,external_id,sent_at,status,created_at)
     VALUES(?,?,?,'inbound',?,?,?,?,'delivered',?)`,
  );
  // CONTEXT_TOKEN_RECENCY_RULE, verbatim from wire.ts's doc comment.
  const updateContextToken = db.prepare(
    `UPDATE conversations
        SET context_token = ?, updated_at = ?
      WHERE id = ?
        AND NOT EXISTS (
              SELECT 1 FROM messages m
               WHERE m.conversation_id = ?
                 AND m.direction = 'inbound'
                 AND m.sent_at > ?
            )`,
  );

  const stats: ConsumerStats = {
    inserted: 0,
    dedupedByConstraint: 0,
    contextTokenWrites: 0,
    contextTokenSuppressed: 0,
    transientFailures: 0,
  };
  const preInsertTripped = new Set<string>();
  const postInsertTripped = new Set<string>();

  function consume(msg: SimMessage): Disposition {
    // 1. Decode.
    let envelope: InboundEventEnvelope;
    try {
      envelope = JSON.parse(msg.body) as InboundEventEnvelope;
    } catch {
      return {
        kind: "dlq",
        stage: "decode",
        failure: { code: "malformed", retryable: false, detail: "body is not JSON" },
      };
    }

    // 2. Version gate (WIRE_FORWARD_COMPAT).
    if (envelope.v > WIRE_VERSION) {
      return {
        kind: "dlq",
        stage: "validate",
        failure: { code: "unsupported_version", retryable: false },
      };
    }

    // 3. Validate. A WeChat inbound message without a platform message id
    //    cannot be deduplicated by C1.1's partial index, so wire.ts
    //    requires it to be rejected, not inserted.
    const externalId = envelope.message?.externalId;
    if (
      envelope.kind !== "inbound_message" ||
      !envelope.clientId ||
      !envelope.conversation?.externalId ||
      typeof envelope.message?.sentAt !== "number" ||
      !externalId
    ) {
      return {
        kind: "dlq",
        stage: "validate",
        failure: {
          code: "malformed",
          retryable: false,
          detail: "missing dedup key or required field",
        },
      };
    }

    // Injected transient failure, before any write.
    if (faults.preInsert.has(externalId) && !preInsertTripped.has(externalId)) {
      preInsertTripped.add(externalId);
      stats.transientFailures++;
      return { kind: "retry" };
    }

    // 4. Persist.
    const now = envelope.receivedAt;
    const conversationRow = upsertConversation.get(
      `conv-${envelope.conversation.externalId}`,
      envelope.clientId,
      envelope.conversation.type,
      envelope.conversation.externalId,
      envelope.conversation.displayName ?? null,
      JSON.stringify(envelope.conversation.participantExternalIds ?? []),
      now,
      now,
    ) as { id: string };
    const conversationId = conversationRow.id;

    upsertContact.run(
      `contact-${envelope.fromContactExternalId}`,
      envelope.clientId,
      envelope.fromContactExternalId,
      null,
      now,
      now,
    );

    let deduplicated = false;
    try {
      insertMessage.run(
        // A fresh random id per delivery, deliberately: if the id were
        // derived from the envelope, a redelivery would collide on the
        // PRIMARY KEY and the test would "pass" without ever exercising
        // C1.1's UNIQUE(client_id, external_id) at all.
        crypto.randomUUID(),
        conversationId,
        envelope.clientId,
        envelope.message.contentType,
        envelope.message.body ?? null,
        externalId,
        envelope.message.sentAt,
        now,
      );
      stats.inserted++;
    } catch (err) {
      if (isUniqueViolation(err, ["client_id", "external_id"])) {
        // DEDUP_IS_NOT_A_FAILURE — a success, acked, never retried.
        stats.dedupedByConstraint++;
        deduplicated = true;
      } else {
        return {
          kind: "retry",
        };
      }
    }

    // 5. context_token, guarded (CONTEXT_TOKEN_RECENCY_RULE).
    if (envelope.contextToken !== undefined) {
      const result = updateContextToken.run(
        envelope.contextToken,
        now,
        conversationId,
        conversationId,
        envelope.message.sentAt,
      );
      if (result.changes > 0) stats.contextTokenWrites++;
      else stats.contextTokenSuppressed++;
    }

    // Injected crash after persisting, before acking → redelivery.
    if (
      faults.postInsert.has(externalId) &&
      !postInsertTripped.has(externalId) &&
      !deduplicated
    ) {
      postInsertTripped.add(externalId);
      stats.transientFailures++;
      return { kind: "retry" };
    }

    return { kind: "ack" };
  }

  return { consume, stats };
}

// ============================================================================
// Assertion 1 + 2 + 3
// ============================================================================

describe("C1.5 — inbound queue envelopes are sufficient for T3.4", () => {
  const db = openDatabase();
  const queue = new SimQueue(QUEUE_NAMES.inbound, QUEUE_NAMES.inboundDlq);
  const random = rng(20260817);

  const envelopes = Array.from({ length: MESSAGE_COUNT }, (_, i) =>
    makeInboundEnvelope(i),
  );

  // Deliberate duplicates: the same platform message re-enqueued with a
  // fresh envelopeId, i.e. what at-least-once delivery actually looks like.
  const redeliveries: InboundEventEnvelope[] = [];
  for (let i = 0; i < REDELIVERY_COUNT; i++) {
    const source = envelopes[Math.floor(random() * MESSAGE_COUNT)]!;
    redeliveries.push({ ...source, envelopeId: `${source.envelopeId}-redelivery-${i}` });
  }

  // Fault targets are chosen from messages that were NOT redelivered, so the
  // dedup arithmetic below is exact rather than probabilistic.
  const redeliveredExternalIds = new Set(
    redeliveries.map((e) => e.message.externalId!),
  );
  const faultTargets = envelopes
    .filter((e) => !redeliveredExternalIds.has(e.message.externalId!))
    .map((e) => e.message.externalId!);
  const faults: FaultPlan = {
    preInsert: new Set([faultTargets[7]!, faultTargets[513]!]),
    postInsert: new Set([faultTargets[42]!, faultTargets[faultTargets.length - 1]!]),
  };

  // Shuffle, so the newest message in a conversation frequently arrives
  // before older ones (Queues gives no ordering guarantee).
  const bodies = [
    ...envelopes.map((e) => JSON.stringify(e)),
    ...redeliveries.map((e) => JSON.stringify(e)),
    POISON_UNDECODABLE,
    POISON_MALFORMED,
  ];
  for (let i = bodies.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [bodies[i], bodies[j]] = [bodies[j]!, bodies[i]!];
  }
  for (const body of bodies) queue.send(body);

  const consumerDb = recording(db);
  const { consume, stats } = makeConsumer(consumerDb, faults);
  queue.drain(consume);

  it("lands exactly 1000 distinct messages across 20 conversations", () => {
    const messageCount = db.prepare("SELECT COUNT(*) AS n FROM messages").get() as {
      n: number;
    };
    const distinctExternal = db
      .prepare("SELECT COUNT(DISTINCT external_id) AS n FROM messages")
      .get() as { n: number };
    const conversationCount = db
      .prepare("SELECT COUNT(*) AS n FROM conversations")
      .get() as { n: number };

    expect(messageCount.n).toBe(MESSAGE_COUNT);
    expect(distinctExternal.n).toBe(MESSAGE_COUNT);
    expect(conversationCount.n).toBe(CONVERSATION_COUNT);
    // Every conversation was discovered by upsert from an inbound envelope
    // (design-spec §5: never created by the gateway).
    const perConversation = db
      .prepare(
        "SELECT conversation_id, COUNT(*) AS n FROM messages GROUP BY conversation_id",
      )
      .all() as { conversation_id: string; n: number }[];
    expect(perConversation).toHaveLength(CONVERSATION_COUNT);
    expect(perConversation.every((r) => r.n === MESSAGE_COUNT / CONVERSATION_COUNT)).toBe(
      true,
    );
    // Contacts were cached from the envelope's fromContactExternalId.
    const contacts = db
      .prepare("SELECT COUNT(*) AS n FROM contacts_cache")
      .get() as { n: number };
    expect(contacts.n).toBe(CONVERSATION_COUNT);
  });

  it("dedups via C1.1's UNIQUE(client_id, external_id), not application-level pre-checks", () => {
    // Every duplicate delivery reached the INSERT and was rejected by the
    // database: 60 injected redeliveries + the 2 post-insert crash retries.
    expect(stats.dedupedByConstraint).toBe(REDELIVERY_COUNT + faults.postInsert.size);
    expect(stats.inserted).toBe(MESSAGE_COUNT);
    expect(stats.transientFailures).toBe(faults.preInsert.size + faults.postInsert.size);
    // The named index is what enforces it (C1.1 idx_messages_client_external).
    expect(DEDUP_CONSTRAINTS.inbound).toBe("idx_messages_client_external");
    const indexRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?")
      .get(DEDUP_CONSTRAINTS.inbound);
    expect(indexRow).toBeDefined();
    expect(DEDUP_IS_NOT_A_FAILURE).toBe("unique-constraint-violation-means-ack");
  });

  it("issues no standalone SELECT against messages — dedup is the constraint, not a pre-check", () => {
    // Structural, for the reason given on `RecordingDb`: a pre-check-based
    // consumer is indistinguishable from a constraint-based one by row
    // counts alone, and this assertion is what separates them.
    const standaloneSelects = consumerDb.sqlLog.filter(
      (sql) => /^\s*SELECT/i.test(sql) && /\bmessages\b/i.test(sql),
    );
    expect(standaloneSelects).toEqual([]);
    // The insert really is a bare INSERT with no ON CONFLICT clause — an
    // `ON CONFLICT DO NOTHING` here would silently swallow the violation and
    // make the dedup count above unobservable.
    const messageInserts = consumerDb.sqlLog.filter((sql) =>
      /INSERT INTO messages/i.test(sql),
    );
    expect(messageInserts).toHaveLength(1);
    expect(messageInserts[0]).not.toMatch(/ON CONFLICT/i);
    // The recency guard's subquery is not a pre-check: it is inside a single
    // atomic UPDATE, which is precisely why it is safe where a separate
    // SELECT would not be.
    expect(
      consumerDb.sqlLog.some(
        (sql) => /^\s*UPDATE conversations/i.test(sql) && /NOT EXISTS/i.test(sql),
      ),
    ).toBe(true);
  });

  it("the constraint, not the consumer, is what rejects a duplicate (asserted directly against C1.1)", () => {
    // A fresh database so this cannot perturb the counts above. Proves the
    // rejection lives in schema.sql: no consumer code is involved at all.
    const fresh = openDatabase();
    fresh
      .prepare(
        `INSERT INTO conversations(id,client_id,type,external_id,participants,created_at,updated_at)
         VALUES(?,?,?,?,'[]',?,?)`,
      )
      .run("conv-x", CLIENT_ID, "direct", "wx-conv-x", BASE_TIME, BASE_TIME);
    const insert = fresh.prepare(
      `INSERT INTO messages(id,conversation_id,client_id,direction,content_type,body,external_id,sent_at,status,created_at)
       VALUES(?,?,?,'inbound','text',?,?,?,'delivered',?)`,
    );
    insert.run("m-a", "conv-x", CLIENT_ID, "hi", "wx-dup", BASE_TIME, BASE_TIME);
    let violated = false;
    try {
      insert.run("m-b", "conv-x", CLIENT_ID, "hi", "wx-dup", BASE_TIME, BASE_TIME);
    } catch (err) {
      violated = isUniqueViolation(err, ["client_id", "external_id"]);
    }
    expect(violated).toBe(true);
  });

  it("routes both poison shapes to the DLQ without blocking the queue", () => {
    expect(queue.dlq).toHaveLength(2);

    const undecodable = queue.dlq.find((d) => d.stage === "decode")!;
    expect(undecodable).toBeDefined();
    expect(undecodable.failure.code).toBe("malformed");
    expect(undecodable.failure.retryable).toBe(false);
    // The un-decodable body survives verbatim in `raw` — the case a
    // `{ envelope: T }`-shaped DLQ record could not carry at all.
    expect(undecodable.payload.decoded).toBeUndefined();
    expect(Buffer.from(undecodable.payload.raw, "base64").toString("utf8")).toBe(
      POISON_UNDECODABLE,
    );
    expect(undecodable.sourceQueue).toBe(QUEUE_NAMES.inbound);
    expect(undecodable.dlqQueue).toBe(QUEUE_NAMES.inboundDlq);

    const malformed = queue.dlq.find((d) => d.stage === "validate")!;
    expect(malformed).toBeDefined();
    expect(malformed.payload.decoded).toBeDefined();
    expect(malformed.payload.originalEnvelopeId).toBe("env-poison-malformed");
    expect(malformed.payload.clientId).toBe(CLIENT_ID);
    // Non-retryable, so it did NOT consume max_retries first — the DLQ
    // record's own `attempts` is the evidence.
    expect(malformed.attempts).toBe(1);

    // No head-of-line block, and no undedupable row slipped in: the
    // malformed poison targeted wx-conv-0, which still received its full
    // share of healthy messages, and no message row exists with a NULL
    // external_id (which is what inserting the poison would have produced —
    // a row C1.1's partial index cannot dedup, so a redelivery would have
    // duplicated it).
    const nullExternal = db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE external_id IS NULL")
      .get() as { n: number };
    expect(nullExternal.n).toBe(0);
    const poisonedConversation = db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
          WHERE c.external_id = 'wx-conv-0'`,
      )
      .get() as { n: number };
    expect(poisonedConversation.n).toBe(MESSAGE_COUNT / CONVERSATION_COUNT);
    // And the queue really did keep going after the poison, rather than the
    // drain loop ending early.
    expect(queue.batchesProcessed).toBeGreaterThan(
      (MESSAGE_COUNT + REDELIVERY_COUNT) / BATCH_SIZE,
    );
  });

  it("leaves each conversation's context_token reflecting its most recent inbound message", () => {
    // Independently computed expectation from the source envelopes.
    const expected = new Map<string, { sentAt: number; token: string }>();
    for (const envelope of envelopes) {
      const key = envelope.conversation.externalId;
      const current = expected.get(key);
      if (!current || envelope.message.sentAt > current.sentAt) {
        expected.set(key, {
          sentAt: envelope.message.sentAt,
          token: envelope.contextToken!,
        });
      }
    }

    const rows = db
      .prepare("SELECT external_id, context_token FROM conversations")
      .all() as { external_id: string; context_token: string | null }[];
    expect(rows).toHaveLength(CONVERSATION_COUNT);
    for (const row of rows) {
      expect(row.context_token).toBe(expected.get(row.external_id)!.token);
    }
    expect(CONTEXT_TOKEN_RECENCY_RULE).toBe(
      "guarded-update-no-newer-inbound-sent-at",
    );
  });

  it("would have failed under a naive unguarded write (the control)", () => {
    // Recompute what an unguarded `SET context_token = :envelope.contextToken`
    // on every delivery would have left behind, given the actual (shuffled)
    // delivery order. If this matched the correct answer, the previous test
    // would prove nothing.
    const naive = new Map<string, string>();
    const correct = new Map<string, { sentAt: number; token: string }>();

    for (const body of bodies) {
      let envelope: InboundEventEnvelope | undefined;
      try {
        envelope = JSON.parse(body) as InboundEventEnvelope;
      } catch {
        continue;
      }
      if (!envelope.message?.externalId || envelope.contextToken === undefined) continue;
      // Naive: last delivery wins, in the actual shuffled delivery order.
      naive.set(envelope.conversation.externalId, envelope.contextToken);
    }
    for (const envelope of envelopes) {
      const key = envelope.conversation.externalId;
      const current = correct.get(key);
      if (!current || envelope.message.sentAt > current.sentAt) {
        correct.set(key, {
          sentAt: envelope.message.sentAt,
          token: envelope.contextToken!,
        });
      }
    }

    let divergent = 0;
    for (const [key, expected] of correct) {
      if (naive.get(key) !== expected.token) divergent++;
    }
    expect(divergent).toBeGreaterThan(0);
    expect(stats.contextTokenSuppressed).toBeGreaterThan(0);
    expect(QUEUE_CONSUMER_ACK_POLICY).toBe("per-message-ack-never-batch");
  });
});

// ============================================================================
// Outbound: idempotency_key propagation (design-spec §5/§10)
// ============================================================================

describe("C1.5 — outbound envelope's idempotency_key survives queue retries", () => {
  const db = openDatabase();
  const now = BASE_TIME;
  const conversation = db
    .prepare(
      `INSERT INTO conversations(id,client_id,type,external_id,participants,created_at,updated_at)
       VALUES(?,?,?,?,'[]',?,?) RETURNING id`,
    )
    .get("conv-out", CLIENT_ID, "direct", "wx-conv-out", now, now) as { id: string };

  const envelope: OutboundSendEnvelope = {
    v: WIRE_VERSION,
    kind: "outbound_send",
    envelopeId: "out-env-1",
    clientId: CLIENT_ID,
    userId: USER_ID,
    messageId: "msg-out-1",
    conversationId: conversation.id,
    idempotencyKey: "idem-abc-123",
    content: { type: "text", text: "hello" },
    enqueuedAt: now,
    requestedBy: { actorType: "oauth_client", actorId: "oc-1", grantId: "grant-1" },
  };

  const insertQueued = db.prepare(
    `INSERT INTO messages(id,conversation_id,client_id,direction,content_type,body,idempotency_key,sent_at,status,created_at)
     VALUES(?,?,?,'outbound','text',?,?,?,'queued',?)`,
  );
  const markSent = db.prepare(
    `UPDATE messages SET status='sent', external_id=?
      WHERE client_id=? AND idempotency_key=? AND status='queued'`,
  );

  it("a replayed API send is rejected by UNIQUE(client_id, idempotency_key), not by a pre-check", () => {
    insertQueued.run(
      envelope.messageId,
      envelope.conversationId,
      envelope.clientId,
      "hello",
      envelope.idempotencyKey,
      now,
      now,
    );
    let rejected = false;
    try {
      insertQueued.run(
        "msg-out-1-replay",
        envelope.conversationId,
        envelope.clientId,
        "hello",
        envelope.idempotencyKey,
        now,
        now,
      );
    } catch (err) {
      rejected = isUniqueViolation(err, ["client_id", "idempotency_key"]);
    }
    expect(rejected).toBe(true);
    expect(DEDUP_CONSTRAINTS.outbound).toBe("idx_messages_client_idempotency");
    const rows = db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE idempotency_key=?")
      .get(envelope.idempotencyKey) as { n: number };
    expect(rows.n).toBe(1);
  });

  it("three queue deliveries of the same envelope produce exactly one platform send", () => {
    const queue = new SimQueue(QUEUE_NAMES.outbound, QUEUE_NAMES.outboundDlq);
    // The same envelope delivered three times — what a Queues retry after an
    // ambiguous platform response looks like. The key is reused because the
    // envelope is redelivered, not regenerated (design-spec §10).
    for (let i = 0; i < 3; i++) queue.send(JSON.stringify(envelope));

    const adapterSends: string[] = [];
    queue.drain((msg) => {
      const decoded = JSON.parse(msg.body) as OutboundSendEnvelope;
      const result = markSent.run(
        `plat-msg-1`,
        decoded.clientId,
        decoded.idempotencyKey,
      );
      // The guarded UPDATE is the gate: only the delivery that actually
      // transitioned the row out of 'queued' performs the platform send.
      if (result.changes > 0) adapterSends.push(decoded.idempotencyKey);
      return { kind: "ack" };
    });

    expect(adapterSends).toEqual([envelope.idempotencyKey]);
    expect(queue.dlq).toHaveLength(0);
    const row = db
      .prepare("SELECT status, external_id FROM messages WHERE id=?")
      .get(envelope.messageId) as { status: string; external_id: string };
    expect(row.status).toBe("sent");
    expect(row.external_id).toBe("plat-msg-1");
  });
});
