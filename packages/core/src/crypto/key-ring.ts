// Envelope-encryption key ring (T2.6). A KeyRing maps a versioned key_id
// (schema.sql's clients.key_id / attachments.key_id column — design-spec §12:
// "add a key_id column so keys can be rotated without a data migration") to
// the raw master key material for that version, base64-encoded 256-bit AES
// key bytes. Real deployment sourcing (one Worker secret per version, per
// apps/api/.dev.vars.example's MASTER_KEY convention from T2.2) is an
// operational concern outside this module's scope — it just needs the ring
// handed to it, so the crypto logic is independently testable without a
// Worker runtime.
export type KeyRing = Record<string, string>;

/** The two deployment-secret shapes accepted by the DO. `MASTER_KEY` is the
 * original single-key configuration; `MASTER_KEY_RING_JSON` is its
 * rotation-safe replacement and contains a JSON object of key-id to base64
 * key material. Keep both old and new entries during a staged re-wrap. */
export interface WorkerKeySecrets {
  MASTER_KEY?: string;
  MASTER_KEY_RING_JSON?: string;
  MASTER_KEY_CURRENT_ID?: string;
}

const AES_KEY_LENGTH_BYTES = 32; // 256 bits

/**
 * Reads the versioned key ring from Worker secrets without allowing malformed
 * deployment config to quietly select a different key. The key bytes are
 * still checked by importMasterKey when a particular entry is used.
 */
export function keyRingFromWorkerSecrets(secrets: WorkerKeySecrets): KeyRing {
  if (secrets.MASTER_KEY_RING_JSON !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(secrets.MASTER_KEY_RING_JSON);
    } catch {
      throw new Error("MASTER_KEY_RING_JSON must be a valid JSON object");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("MASTER_KEY_RING_JSON must be a valid JSON object");
    }
    const entries = Object.entries(parsed);
    if (entries.length === 0 || entries.some(([keyId, material]) => !keyId || typeof material !== "string" || !material)) {
      throw new Error("MASTER_KEY_RING_JSON must contain non-empty key IDs and key material");
    }
    return Object.fromEntries(entries) as KeyRing;
  }
  if (secrets.MASTER_KEY) return { v1: secrets.MASTER_KEY };
  throw new Error("MASTER_KEY_RING_JSON or MASTER_KEY is required to encrypt WeChat media references");
}

/** Selects the generation for new envelopes, after ensuring the named secret
 * is actually retained in the ring used to decrypt existing rows. */
export function currentKeyIdFromWorkerSecrets(secrets: WorkerKeySecrets, keyRing = keyRingFromWorkerSecrets(secrets)): string {
  const currentKeyId = secrets.MASTER_KEY_CURRENT_ID ?? "v1";
  if (!keyRing[currentKeyId]) {
    throw new Error(`MASTER_KEY_CURRENT_ID ${currentKeyId} is not present in the configured key ring`);
  }
  return currentKeyId;
}

export async function importMasterKey(base64Key: string): Promise<CryptoKey> {
  const raw = base64ToBytes(base64Key);
  if (raw.byteLength !== AES_KEY_LENGTH_BYTES) {
    throw new Error(`master key must be ${AES_KEY_LENGTH_BYTES} bytes, got ${raw.byteLength}`);
  }
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Generates new master key material — e.g. for a fresh key_id during
 * rotation, or for tests. Matches apps/api/.dev.vars.example's
 * `openssl rand -base64 32` convention. */
export function generateMasterKeyMaterial(): string {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(AES_KEY_LENGTH_BYTES)));
}

export function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
