// T14.2 — D1 is the immediate authorization boundary; the OAuth provider's
// KV is a separate system and may be unavailable. This module first records
// an atomic D1 denial + durable repair job, then retries provider revocation
// later. It never makes D1 access depend on provider availability.
import type { OAuthRevocationReason } from "@chat-gateway/core";
import { denyActiveUserGrants } from "@chat-gateway/core/auth";

const RECONCILE_BATCH_SIZE = 50;
const MAX_RETRY_DELAY_MS = 6 * 60 * 60_000;

export interface OAuthGrantRevocationApi {
  revokeGrant(grantId: string, userId: string): Promise<void>;
}

function retryDelayMs(attempts: number): number {
  // 1m, 2m, 4m … capped at 6h. Attempts is the post-failure value.
  return Math.min(MAX_RETRY_DELAY_MS, 60_000 * 2 ** Math.min(Math.max(0, attempts - 1), 16));
}

/** Bounded scheduled reconciliation. It reads the user id from the retained
 * D1 grant row, so a job cannot point provider revocation at another tenant. */
export async function reconcileOAuthRevocations(
  db: D1Database,
  provider: OAuthGrantRevocationApi,
  now = Date.now(),
): Promise<{ completed: number; failed: number }> {
  const pending = await db.prepare(
    `SELECT oauth_revocation_jobs.grant_id, oauth_grants.user_id,
            oauth_revocation_jobs.reason, oauth_revocation_jobs.attempts
       FROM oauth_revocation_jobs
       JOIN oauth_grants ON oauth_grants.id = oauth_revocation_jobs.grant_id
      WHERE oauth_revocation_jobs.completed_at IS NULL
        AND oauth_revocation_jobs.next_attempt_at <= ?
      ORDER BY oauth_revocation_jobs.next_attempt_at, oauth_revocation_jobs.grant_id
      LIMIT ?`,
  ).bind(now, RECONCILE_BATCH_SIZE).all<{
    grant_id: string;
    user_id: string;
    reason: OAuthRevocationReason;
    attempts: number;
  }>();

  let completed = 0;
  let failed = 0;
  for (const job of pending.results) {
    try {
      await provider.revokeGrant(job.grant_id, job.user_id);
      await db.prepare(
        `UPDATE oauth_revocation_jobs
            SET attempts = attempts + 1, completed_at = ?, last_error_code = NULL
          WHERE grant_id = ? AND completed_at IS NULL`,
      ).bind(now, job.grant_id).run();
      completed += 1;
    } catch {
      const attempts = job.attempts + 1;
      await db.prepare(
        `UPDATE oauth_revocation_jobs
            SET attempts = ?, next_attempt_at = ?, last_error_code = 'provider_revocation_failed'
          WHERE grant_id = ? AND completed_at IS NULL`,
      ).bind(attempts, now + retryDelayMs(attempts), job.grant_id).run();
      failed += 1;
    }
  }
  return { completed, failed };
}
