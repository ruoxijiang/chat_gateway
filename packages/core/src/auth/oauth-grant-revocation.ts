// T14.2 — provider-KV revocation is intentionally outside this core helper.
// It atomically establishes the D1 deny-first boundary plus durable repair
// work, so both the UI Worker (self-service password change) and API Worker
// (admin actions/reconciler) use precisely the same tenant-safe protocol.
import type { OAuthRevocationReason } from "../db/schema-types.js";

/** Atomically deny every grant currently active for `userId`, persist one
 * provider-cleanup job per grant, and append redacted administrative events.
 * `actorUserId` is the already-authorized user/admin principal, never a
 * provider client or untrusted request field. */
export async function denyActiveUserGrants(
  db: D1Database,
  actorUserId: string,
  userId: string,
  reason: OAuthRevocationReason,
  now = Date.now(),
): Promise<readonly string[]> {
  const active = await db.prepare(
    "SELECT id FROM oauth_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY id",
  ).bind(userId).all<{ id: string }>();
  const grantIds = active.results.map((row) => row.id);
  if (grantIds.length === 0) return grantIds;

  await db.batch([
    // The broad UPDATE prevents a still-active mirror even if a grant was
    // concurrently created just before this transaction commits.
    db.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").bind(now, userId),
    // Populate repair work from the post-denial mirror, not only the pre-read
    // IDs. This closes the concurrent-consent window before the transaction.
    db.prepare(
      `INSERT OR IGNORE INTO oauth_revocation_jobs
         (grant_id, reason, requested_at, attempts, next_attempt_at, completed_at, last_error_code)
       SELECT id, ?, ?, 0, ?, NULL, NULL
         FROM oauth_grants
        WHERE user_id = ? AND revoked_at = ?`,
    ).bind(reason, now, now, userId, now),
    ...grantIds.map((grantId) => db.prepare(
      `INSERT INTO admin_events
         (id, actor_user_id, action, target_user_id, target_grant_id, detail, occurred_at)
       VALUES (?, ?, 'oauth_grant_revoked', ?, ?, ?, ?)`,
    ).bind(crypto.randomUUID(), actorUserId, userId, grantId, reason, now)),
  ]);
  return grantIds;
}
