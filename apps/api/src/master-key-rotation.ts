import { SafeLogger } from "@chat-gateway/core";

interface RotationResult {
  clientCredentialRotated: boolean;
  attachmentReferencesRotated: number;
}

export interface RotationCoordinatorEnv {
  /** An intentionally temporary Worker secret. Removing it stops all work. */
  MASTER_KEY_ROTATION_TARGET_KEY_ID?: string;
  DB: Pick<D1Database, "prepare">;
  CLIENT_SESSION: {
    getByName(name: string): {
      rotateEncryptedBlobs(input: { clientId: string; targetKeyId: string }): Promise<RotationResult>;
    };
  };
}

export interface MasterKeyRotationProgress {
  attemptedClients: number;
  clientCredentialsRotated: number;
  attachmentReferencesRotated: number;
}

/**
 * T12.1: coordinate a bounded, zero-downtime re-wrap through each owning DO.
 * The API Worker never receives or imports the decrypt capability: it only
 * discovers candidate IDs and invokes the DO-local operational RPC. Keeping
 * the target key as a temporary secret makes an otherwise normal cron run a
 * deliberate, reversible operator action.
 */
export async function runMasterKeyRotation(env: RotationCoordinatorEnv): Promise<MasterKeyRotationProgress> {
  const targetKeyId = env.MASTER_KEY_ROTATION_TARGET_KEY_ID;
  if (!targetKeyId) {
    return { attemptedClients: 0, clientCredentialsRotated: 0, attachmentReferencesRotated: 0 };
  }
  const candidates = await env.DB.prepare(
    `SELECT id FROM clients
     WHERE (credential_blob IS NOT NULL AND key_id IS NOT NULL AND key_id != ?)
        OR EXISTS (
          SELECT 1 FROM attachments
          WHERE attachments.client_id = clients.id
            AND platform_ref_blob IS NOT NULL
            AND key_id IS NOT NULL
            AND key_id != ?
        )
     ORDER BY id
     LIMIT 100`,
  ).bind(targetKeyId, targetKeyId).all<{ id: string }>();

  let clientCredentialsRotated = 0;
  let attachmentReferencesRotated = 0;
  for (const { id: clientId } of candidates.results) {
    try {
      const result = await env.CLIENT_SESSION.getByName(clientId).rotateEncryptedBlobs({ clientId, targetKeyId });
      if (result.clientCredentialRotated) clientCredentialsRotated += 1;
      attachmentReferencesRotated += result.attachmentReferencesRotated;
    } catch (error) {
      // Continue the bounded batch: a malformed row or unavailable DO must
      // not strand unrelated clients. The next cron retries this client while
      // the target-key secret remains installed.
      SafeLogger.error("master key rotation failed for client", {
        client_id: clientId,
        key_id: targetKeyId,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    attemptedClients: candidates.results.length,
    clientCredentialsRotated,
    attachmentReferencesRotated,
  };
}
