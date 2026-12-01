// Typed D1 data-access layer (T2.4). Structural enforcement of CLAUDE.md §6 /
// design-spec §2's non-goals: this module has no delete for messages or
// contacts_cache, and no update or delete for audit_log — there is simply no
// function here that could do it. A caller cannot bypass that from
// TypeScript; test/architecture.test.ts's real-workspace check plus the
// grep-based guard in db.no-mutation.test.ts back it up structurally too
// (belt and suspenders, not either/or).
import type {
  AttachmentRow,
  AuditLogRow,
  ClientRow,
  ContactRow,
  ConversationRow,
  MessageRow,
  OAuthClientRow,
  OAuthGrantClientRow,
  OAuthGrantRow,
  NewUserRow,
  UserDisclosureAckRow,
  UserRow,
  WebhookSubscriptionRow,
} from "./schema-types.js";

export async function insertUser(db: D1Database, row: NewUserRow): Promise<void> {
  await db
    .prepare(
      "INSERT INTO users (id, email, is_admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(row.id, row.email, row.is_admin, row.created_at, row.updated_at)
    .run();
}

export async function insertClient(db: D1Database, row: ClientRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO clients (
        id, user_id, platform, status, label, send_rate_limit_per_minute, credential_blob, key_id,
        ilink_bot_id, ilink_user_id, base_url, get_updates_buf, allow_from,
        last_successful_poll_at, consecutive_failures, last_error_code, health_updated_at,
        created_at, updated_at, polling_started_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.user_id,
      row.platform,
      row.status,
      row.label,
      row.send_rate_limit_per_minute ?? null,
      row.credential_blob,
      row.key_id,
      row.ilink_bot_id,
      row.ilink_user_id,
      row.base_url,
      row.get_updates_buf,
      row.allow_from,
      row.last_successful_poll_at,
      row.consecutive_failures,
      row.last_error_code,
      row.health_updated_at,
      row.created_at,
      row.updated_at,
      row.status === "connected" ? row.polling_started_at ?? row.created_at : null,
    )
    .run();
}

export async function getClient(db: D1Database, id: string): Promise<ClientRow | null> {
  return db.prepare("SELECT * FROM clients WHERE id = ?").bind(id).first<ClientRow>();
}

/** T4.2: `GET/POST /v1/clients`'s "list the caller's clients", cursor-paginated
 * (design-spec §8, openapi.yaml's `Cursor`/`Limit` params). Ordered by
 * `(created_at, id)` ascending — a stable total order `encodeCursor`/
 * `decodeCursor` (apps/api/src/pagination.ts) key off, since `created_at`
 * alone is not unique enough to resume from mid-page. Scoping to `userId`
 * here is ownership (`clients.user_id`), a separate, narrower filter than
 * the caller's OAuth grant-enumeration (T7.4) applied on top of this by the
 * route handler — see that handler's own comment for why both apply.
 */
export async function listClientsForUser(
  db: D1Database,
  userId: string,
  options: { afterCreatedAt?: number; afterId?: string; limit: number },
): Promise<ClientRow[]> {
  if (options.afterCreatedAt !== undefined && options.afterId !== undefined) {
    const result = await db
      .prepare(
        `SELECT * FROM clients
         WHERE user_id = ? AND (created_at, id) > (?, ?)
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(userId, options.afterCreatedAt, options.afterId, options.limit)
      .all<ClientRow>();
    return result.results;
  }
  const result = await db
    .prepare(`SELECT * FROM clients WHERE user_id = ? ORDER BY created_at ASC, id ASC LIMIT ?`)
    .bind(userId, options.limit)
    .all<ClientRow>();
  return result.results;
}

/** T4.2's `DELETE /v1/clients/{id}` semantics (design-spec §8: "disconnect/
 * remove a client" — openapi.yaml's `deleteClient`: "destroys the credential
 * blob… persisted conversations and messages are not deleted"). This clears
 * ONLY the credential columns, never the row itself: `conversations.client_id`
 * / `messages.client_id` reference `clients(id)` with the default `NO ACTION`
 * FK behavior (no `ON DELETE` clause, schema.sql), so an actual row delete
 * would fail outright the moment any conversation/message exists for the
 * client — and even where it wouldn't, §2 requires persisted history to
 * survive client removal. `status` is set by the DO's own `disconnect()` RPC
 * (`updateClientStatus`, its sole writer per that function's doc comment),
 * not here — this function's only job is destroying the secret.
 */
export async function clearClientCredentials(db: D1Database, id: string, updatedAt: number): Promise<void> {
  await db
    .prepare("UPDATE clients SET credential_blob = NULL, key_id = NULL, updated_at = ? WHERE id = ?")
    .bind(updatedAt, id)
    .run();
}

/** §13's throttled write-through (T3.2: "fires on transition and on
 * interval, not per cycle") — the DO is the sole writer of these columns.
 * No `status`/credential columns here: those go through their own,
 * separate update paths (status transitions are a distinct concern from
 * health telemetry, and credentials never round-trip through the DO's
 * health-write path at all). */
export async function updateClientHealth(
  db: D1Database,
  id: string,
  health: Pick<
    ClientRow,
    "last_successful_poll_at" | "consecutive_failures" | "last_error_code" | "health_updated_at"
  >,
): Promise<void> {
  await db
    .prepare(
      `UPDATE clients SET
        last_successful_poll_at = ?, consecutive_failures = ?, last_error_code = ?, health_updated_at = ?,
        updated_at = ?
      WHERE id = ?`,
    )
    .bind(
      health.last_successful_poll_at,
      health.consecutive_failures,
      health.last_error_code,
      health.health_updated_at,
      health.health_updated_at,
      id,
    )
    .run();
}

/** The DO is also the sole writer of `status` (design-spec §4: "the API
 * Worker never talks to a platform directly; it always routes through the
 * owning client's DO"), on pairing outcomes, connect/disconnect, and
 * reauth transitions. */
export async function updateClientStatus(
  db: D1Database,
  id: string,
  status: ClientRow["status"],
  updatedAt: number,
): Promise<void> {
  await db
    .prepare(`UPDATE clients SET
                polling_started_at = CASE WHEN ? != 'connected' THEN NULL
                  WHEN status != 'connected' OR polling_started_at IS NULL THEN ?
                  ELSE polling_started_at END,
                status = ?, updated_at = ?
                WHERE id = ?
                  AND EXISTS (SELECT 1 FROM users WHERE users.id = clients.user_id AND users.disabled = 0)`)
    .bind(status, updatedAt, status, updatedAt, id)
    .run();
}

export async function insertConversation(db: D1Database, row: ConversationRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO conversations (
        id, client_id, type, external_id, reply_to_user_id, context_token, display_name, participants,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.client_id,
      row.type,
      row.external_id,
      row.reply_to_user_id,
      row.context_token,
      row.display_name,
      row.participants,
      row.created_at,
      row.updated_at,
    )
    .run();
}

export async function getConversation(db: D1Database, id: string): Promise<ConversationRow | null> {
  return db.prepare("SELECT * FROM conversations WHERE id = ?").bind(id).first<ConversationRow>();
}

/** Finds an already-observed platform conversation for an adapter cache read.
 * `external_id` is only unique per client, so both fields are required. */
export async function getConversationByExternalId(
  db: D1Database,
  clientId: string,
  externalId: string,
): Promise<ConversationRow | null> {
  return db.prepare("SELECT * FROM conversations WHERE client_id = ? AND external_id = ?")
    .bind(clientId, externalId)
    .first<ConversationRow>();
}

/** T4.3's `GET /v1/clients/{id}/conversations` — same cursor shape and
 * `(created_at, id)` ordering as `listClientsForUser` (pagination.ts's
 * `Cursor` is shared across both). No `refresh`/live-roster concept here:
 * that is served (or 501'd) entirely off `ClientHealth.capabilities.roster`
 * at the route-handler layer — this function only ever reads the gateway's
 * own upsert-on-observation cache (§6). */
export async function listConversationsForClient(
  db: D1Database,
  clientId: string,
  options: { afterCreatedAt?: number; afterId?: string; limit: number },
): Promise<ConversationRow[]> {
  if (options.afterCreatedAt !== undefined && options.afterId !== undefined) {
    const result = await db
      .prepare(
        `SELECT * FROM conversations
         WHERE client_id = ? AND (created_at, id) > (?, ?)
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(clientId, options.afterCreatedAt, options.afterId, options.limit)
      .all<ConversationRow>();
    return result.results;
  }
  const result = await db
    .prepare(`SELECT * FROM conversations WHERE client_id = ? ORDER BY created_at ASC, id ASC LIMIT ?`)
    .bind(clientId, options.limit)
    .all<ConversationRow>();
  return result.results;
}

/** T3.4's inbound consumer: a conversation is first observed via an inbound
 * message, never created by the gateway (design-spec §5) — this is
 * discovery-by-upsert, not the "creating chats" non-goal (§2), which is
 * about originating conversations on the *platform*, not synchronizing our
 * own read-only cache of one the platform already reported. `ON CONFLICT`
 * targets schema.sql's `UNIQUE (client_id, external_id)`; `RETURNING id`
 * hands back the existing row's id on a redelivery instead of the fresh one
 * this call was prepared to insert, which is what makes this callable
 * unconditionally rather than needing a pre-check SELECT (same reasoning as
 * `getMessageByIdempotencyKey`'s neighbour, `insertMessage`, for the inbound
 * dedup path below). `context_token` is deliberately NOT written here — it
 * has its own guarded update, `updateContextTokenIfNewest`, because a plain
 * upsert can't apply CONTEXT_TOKEN_RECENCY_RULE's ordering guard.
 *
 * **Correction (T3.4 review round 1):** `participants` was originally
 * `excluded.participants` — a blind overwrite. A single `InboundMessage`
 * only ever reveals its own sender (`contracts/adapter.ts`), never a
 * group's full roster, so `row.participants` here is always a one-element
 * "this message's sender" array; a blind overwrite discarded every
 * previously-observed sender on the very next message from someone else in
 * the same group conversation (3-sender group: A messages → `["A"]`, B
 * messages → `["B"]`, A and B both silently lost). The fix is a
 * set-union, computed inside the same atomic statement (SQLite's JSON1
 * `json_each`/`json_group_array`, confirmed available on D1) so two
 * concurrent upserts for different new senders in the same conversation
 * can't race each other the way a read-then-merge-in-JS approach would.
 * `contracts/wire.queue-sufficiency.test.ts`'s reference consumer had the
 * same blind-overwrite SQL — this is a C1.5 sufficiency-proof correction,
 * not a real-vs-reference divergence; see that file's own updated copy. */
export async function upsertConversationOnObservation(
  db: D1Database,
  row: Omit<ConversationRow, "context_token">,
): Promise<{ id: string }> {
  const result = await db
    .prepare(
      `INSERT INTO conversations (id, client_id, type, external_id, reply_to_user_id, display_name, participants, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id, external_id) DO UPDATE SET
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
    )
    .bind(
      row.id,
      row.client_id,
      row.type,
      row.external_id,
      row.reply_to_user_id,
      row.display_name,
      row.participants,
      row.created_at,
      row.updated_at,
    )
    .first<{ id: string }>();
  // RETURNING always yields exactly one row for an INSERT-or-UPDATE that
  // targeted a single conflict key; a null here would mean the statement
  // itself is malformed, not a real "not found" case.
  if (!result) throw new Error("upsertConversationOnObservation: RETURNING produced no row");
  return result;
}

/** T3.4's inbound consumer: contacts_cache is read-only-of-the-platform
 * (design-spec §5, `insertContact`'s own header comment) — this upsert only
 * ever refreshes `updated_at` on a re-observation, never `display_name`
 * (there is currently no inbound field that supplies one; WeChat's
 * `getUpdates` doesn't return contact display names, only ids), so it
 * cannot silently rewrite a display name discovered some other way. Not the
 * §2 "editing contacts" non-goal — same reasoning as
 * `upsertConversationOnObservation` above. */
export async function upsertContactOnObservation(
  db: D1Database,
  row: Pick<ContactRow, "id" | "client_id" | "external_id" | "created_at" | "updated_at">,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO contacts_cache (id, client_id, external_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(client_id, external_id) DO UPDATE SET updated_at = excluded.updated_at`,
    )
    .bind(row.id, row.client_id, row.external_id, row.created_at, row.updated_at)
    .run();
}

/** `CONTEXT_TOKEN_RECENCY_RULE` (wire.ts), verbatim: guarded so a reordered
 * or redelivered inbound message can never overwrite a newer one's token
 * (Cloudflare Queues gives no ordering guarantee). MUST run after the
 * message insert so the row it compares against is present — see
 * wire.ts's own worked example. Returns whether the write actually
 * happened, so a caller can distinguish "applied" from "correctly
 * suppressed" without a second query. */
export async function updateContextTokenIfNewest(
  db: D1Database,
  conversationId: string,
  contextToken: string,
  replyToUserId: string | null,
  updatedAt: number,
  sentAt: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE conversations
          SET context_token = ?, reply_to_user_id = ?, updated_at = ?
        WHERE id = ?
          AND NOT EXISTS (
                SELECT 1 FROM messages m
                 WHERE m.conversation_id = ?
                   AND m.direction = 'inbound'
                   AND m.sent_at > ?
              )`,
    )
    .bind(contextToken, replyToUserId, updatedAt, conversationId, conversationId, sentAt)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** T4.3's `GET /v1/conversations/{id}/contacts`. `contacts_cache` has no
 * `conversation_id` column (§5 — it is scoped to `client_id` only); the link
 * is `conversations.participants`, a JSON array of `contacts_cache.
 * external_id` values. Callers pass that array already parsed. An empty
 * array short-circuits to an empty page — an `IN ()` clause is invalid SQL,
 * and a participant-less conversation legitimately has none to page
 * through.
 *
 * `externalIds.length` is unbounded here (round-1 review, T4.3, disclosed):
 * a conversation with a very large `participants` array binds a matching
 * number of `IN (...)` placeholders, which could hit D1/SQLite's own
 * bound-parameter ceiling. Every value is still bound, never interpolated —
 * no injection risk, purely a scale edge case — and no WeChat group size
 * makes it likely today; worth a cap if a platform with much larger groups
 * lands. */
export async function listContactsByExternalIds(
  db: D1Database,
  clientId: string,
  externalIds: readonly string[],
  options: { afterCreatedAt?: number; afterId?: string; limit: number },
): Promise<ContactRow[]> {
  if (externalIds.length === 0) return [];
  const placeholders = externalIds.map(() => "?").join(", ");
  if (options.afterCreatedAt !== undefined && options.afterId !== undefined) {
    const result = await db
      .prepare(
        `SELECT * FROM contacts_cache
         WHERE client_id = ? AND external_id IN (${placeholders}) AND (created_at, id) > (?, ?)
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .bind(clientId, ...externalIds, options.afterCreatedAt, options.afterId, options.limit)
      .all<ContactRow>();
    return result.results;
  }
  const result = await db
    .prepare(
      `SELECT * FROM contacts_cache
       WHERE client_id = ? AND external_id IN (${placeholders})
       ORDER BY created_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(clientId, ...externalIds, options.limit)
    .all<ContactRow>();
  return result.results;
}

export async function insertContact(db: D1Database, row: ContactRow): Promise<void> {
  await db
    .prepare(
      "INSERT INTO contacts_cache (id, client_id, external_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(row.id, row.client_id, row.external_id, row.display_name, row.created_at, row.updated_at)
    .run();
}
// No deleteContact / updateContact*-that-deletes here — contacts_cache is
// read-only-of-the-platform (design-spec §5): no create/edit/delete path.

export async function insertAttachment(db: D1Database, row: AttachmentRow): Promise<void> {
  await db
    .prepare(
      "INSERT INTO attachments (id, client_id, r2_key, content_type, file_name, size_bytes, platform_ref_blob, key_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      row.id,
      row.client_id,
      row.r2_key,
      row.content_type,
      row.file_name ?? null,
      row.size_bytes,
      row.platform_ref_blob,
      row.key_id,
      row.created_at,
    )
    .run();
}

export async function getAttachment(db: D1Database, id: string): Promise<AttachmentRow | null> {
  return db.prepare("SELECT * FROM attachments WHERE id = ?").bind(id).first<AttachmentRow>();
}

/** Stores a platform-private attachment reference only after the owning DO
 * completed the external CDN side effect. The blob is encrypted before this
 * repository layer receives it; API code must never call this helper. */
export async function updateAttachmentPlatformRef(
  db: D1Database,
  id: string,
  clientId: string,
  platformRefBlob: ArrayBuffer,
  keyId: string,
): Promise<void> {
  await db.prepare(
    "UPDATE attachments SET platform_ref_blob = ?, key_id = ? WHERE id = ? AND client_id = ?",
  ).bind(platformRefBlob, keyId, id, clientId).run();
}

export async function insertMessage(db: D1Database, row: Omit<MessageRow, "failure_code" | "failure_detail">): Promise<void> {
  await db
    .prepare(
      `INSERT INTO messages (
        id, conversation_id, client_id, direction, content_type, body, attachment_id, caption,
        external_id, idempotency_key, sent_at, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.id,
      row.conversation_id,
      row.client_id,
      row.direction,
      row.content_type,
      row.body,
      row.attachment_id,
      row.caption,
      row.external_id,
      row.idempotency_key,
      row.sent_at,
      row.status,
      row.created_at,
    )
    .run();
}

export async function getMessage(db: D1Database, id: string): Promise<MessageRow | null> {
  return db.prepare("SELECT * FROM messages WHERE id = ?").bind(id).first<MessageRow>();
}

/** Resolves the durable inbound dedup row after either a first insert or a
 * Queue redelivery, so downstream webhook fan-out uses the same message id. */
export async function getMessageByClientExternalId(
  db: D1Database,
  clientId: string,
  externalId: string,
): Promise<MessageRow | null> {
  return db.prepare("SELECT * FROM messages WHERE client_id = ? AND external_id = ?")
    .bind(clientId, externalId)
    .first<MessageRow>();
}
// No deleteMessage here (design-spec §2 non-goal, schema.sql's own header).

/** T4.3's `GET /v1/conversations/{id}/messages`. "Ordered newest-first by
 * `sent_at`" (openapi.yaml) — the inverse direction from every other list
 * function in this file, so cursoring walks strictly *older*:
 * `(sent_at, id) < (afterSentAt, afterId)`. `pagination.ts`'s shared
 * `Cursor{createdAt, id}` shape is reused at the handler layer for this too
 * (opaque either way to a caller), just populated with `sent_at`'s value
 * under that field name — not a schema mismatch, just a shared envelope. */
export async function listMessagesForConversation(
  db: D1Database,
  conversationId: string,
  options: { beforeSentAt?: number; beforeId?: string; limit: number },
): Promise<MessageRow[]> {
  if (options.beforeSentAt !== undefined && options.beforeId !== undefined) {
    const result = await db
      .prepare(
        `SELECT * FROM messages
         WHERE conversation_id = ? AND (sent_at, id) < (?, ?)
         ORDER BY sent_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(conversationId, options.beforeSentAt, options.beforeId, options.limit)
      .all<MessageRow>();
    return result.results;
  }
  const result = await db
    .prepare(`SELECT * FROM messages WHERE conversation_id = ? ORDER BY sent_at DESC, id DESC LIMIT ?`)
    .bind(conversationId, options.limit)
    .all<MessageRow>();
  return result.results;
}

/** Backs SendOk.deduplicated (C1.5): a repeated `idempotencyKey` for the
 * same client must return the original row instead of calling
 * adapter.sendMessage() a second time — unlike inbound dedup (which lets
 * the UNIQUE constraint discard a duplicate insert after the fact, since a
 * discarded insert has no side effect), outbound dedup has to happen
 * *before* the send: calling the adapter again would re-send on the real
 * platform. A pre-check SELECT is the correct shape here, not a shortcut
 * around the constraint. */
export async function getMessageByIdempotencyKey(
  db: D1Database,
  clientId: string,
  idempotencyKey: string,
): Promise<MessageRow | null> {
  return db
    .prepare("SELECT * FROM messages WHERE client_id = ? AND idempotency_key = ?")
    .bind(clientId, idempotencyKey)
    .first<MessageRow>();
}

/** T4.4's outbound queue consumer (design-spec §10), backing
 * `RetryOutboundSendArgs`/`RetryOutboundSendOk` (wire.ts). Guarded exactly
 * like `contracts/wire.queue-sufficiency.test.ts`'s "outbound envelope"
 * reference SQL — `WHERE status = 'queued'` is the gate that makes "only
 * the delivery that actually wins this transition performs a platform
 * send" true: the caller must call `PlatformAdapter.sendMessage()` BEFORE
 * this UPDATE, and only treat the send as newly-delivered when it returns
 * `true`. A `false` return is dedup (a concurrent or earlier delivery
 * already won), never an error. Does not touch `sent_at` — same as the
 * sufficiency test's own reference SQL, which never updates it either;
 * `sent_at` keeps the provisional enqueue-time value the row was inserted
 * with. */
export async function markOutboundSentIfQueued(
  db: D1Database,
  clientId: string,
  idempotencyKey: string,
  externalId: string | null,
): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE messages SET status = 'sent', external_id = ? WHERE client_id = ? AND idempotency_key = ? AND status = 'queued'",
    )
    .bind(externalId, clientId, idempotencyKey)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** The consumer's "give up" transition. The DLQ is written before this
 * update so a DLQ outage cannot strand a terminal row without its operator
 * evidence. A bounded, owner-safe summary is also stored here for the owning
 * user's message history. Same guard shape as `markOutboundSentIfQueued`, so a
 * redelivered give-up (this call succeeding once, but the caller's own
 * *subsequent* work then failing and forcing a retry that reaches this
 * function again) is harmless — the second call simply finds no `'queued'`
 * row left to transition. */
export async function markOutboundFailedIfQueued(
  db: D1Database,
  clientId: string,
  idempotencyKey: string,
  failureCode: string,
  failureDetail: string | null,
): Promise<boolean> {
  const result = await db
    .prepare("UPDATE messages SET status = 'failed', failure_code = ?, failure_detail = ? WHERE client_id = ? AND idempotency_key = ? AND status = 'queued'")
    .bind(failureCode, failureDetail, clientId, idempotencyKey)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function insertOAuthClient(db: D1Database, row: OAuthClientRow): Promise<void> {
  await db
    .prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)")
    .bind(row.id, row.name, row.redirect_uris, row.created_at)
    .run();
}

export async function insertOAuthGrant(db: D1Database, row: OAuthGrantRow): Promise<void> {
  await db
    .prepare(
      "INSERT INTO oauth_grants (id, oauth_client_id, user_id, session_version, scopes, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(row.id, row.oauth_client_id, row.user_id, row.session_version, row.scopes, row.created_at, row.revoked_at)
    .run();
}

export async function insertOAuthGrantClient(
  db: D1Database,
  row: OAuthGrantClientRow,
): Promise<void> {
  await db
    .prepare("INSERT INTO oauth_grant_clients (grant_id, client_id) VALUES (?, ?)")
    .bind(row.grant_id, row.client_id)
    .run();
}

export async function insertAuditLogEntry(
  db: D1Database,
  row: Omit<AuditLogRow, "id">,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO audit_log (
        actor_type, actor_id, grant_id, action, target_user_id, target_client_id,
        conversation_id, message_count, occurred_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      row.actor_type,
      row.actor_id,
      row.grant_id,
      row.action,
      row.target_user_id,
      row.target_client_id,
      row.conversation_id,
      row.message_count,
      row.occurred_at,
    )
    .run();
}
// audit_log is append-only (design-spec §12): no update, no delete, anywhere
// in this module — intentionally, not an oversight.

export async function insertWebhookSubscription(
  db: D1Database,
  row: WebhookSubscriptionRow,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO webhook_subscriptions (id, user_id, url, secret, events, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(row.id, row.user_id, row.url, row.secret, row.events, row.active, row.created_at)
    .run();
}

/** T6.1 delivery fan-out reads only active subscriptions. Event filtering is
 * performed after JSON parsing so D1 remains the source of truth and a
 * future index can be added without changing the public row format. */
export async function listActiveWebhookSubscriptions(
  db: D1Database,
  userId: string,
): Promise<WebhookSubscriptionRow[]> {
  const result = await db.prepare(
    "SELECT * FROM webhook_subscriptions WHERE user_id = ? AND active = 1 ORDER BY created_at ASC, id ASC",
  ).bind(userId).all<WebhookSubscriptionRow>();
  return result.results;
}

/** Reads a subscription before its lifecycle changes so the API layer can
 * fan that change to every client owned by the same user. Includes inactive
 * rows deliberately: disabling is idempotent and still needs the owner. */
export async function getWebhookSubscription(
  db: D1Database,
  id: string,
): Promise<WebhookSubscriptionRow | null> {
  return db.prepare("SELECT * FROM webhook_subscriptions WHERE id = ?").bind(id).first<WebhookSubscriptionRow>();
}

/** Disabling is monotonic: a retrying delivery must never re-enable a
 * subscription another worker has already disabled. */
export async function disableWebhookSubscription(db: D1Database, id: string): Promise<void> {
  await db.prepare("UPDATE webhook_subscriptions SET active = 0 WHERE id = ? AND active = 1").bind(id).run();
}

export async function insertUserDisclosureAck(
  db: D1Database,
  row: UserDisclosureAckRow,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO user_disclosure_acks (user_id, disclosure_key, text_version, acked_at) VALUES (?, ?, ?, ?)",
    )
    .bind(row.user_id, row.disclosure_key, row.text_version, row.acked_at)
    .run();
}

/** The pairing gate needs the exact text revision the owner saw — an old
 * acknowledgement must not silently satisfy a materially revised warning. */
export async function getUserDisclosureAck(
  db: D1Database,
  userId: string,
  disclosureKey: string,
): Promise<UserDisclosureAckRow | null> {
  return db.prepare(
    "SELECT * FROM user_disclosure_acks WHERE user_id = ? AND disclosure_key = ?",
  ).bind(userId, disclosureKey).first<UserDisclosureAckRow>();
}

/** Re-showing and accepting the same disclosure is intentionally idempotent;
 * a newer text version replaces the persisted acknowledgement atomically. */
export async function upsertUserDisclosureAck(
  db: D1Database,
  row: UserDisclosureAckRow,
): Promise<void> {
  await db.prepare(
    `INSERT INTO user_disclosure_acks (user_id, disclosure_key, text_version, acked_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, disclosure_key) DO UPDATE SET
       text_version = excluded.text_version,
       acked_at = excluded.acked_at`,
  ).bind(row.user_id, row.disclosure_key, row.text_version, row.acked_at).run();
}
