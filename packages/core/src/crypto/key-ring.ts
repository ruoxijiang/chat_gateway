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

const AES_KEY_LENGTH_BYTES = 32; // 256 bits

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
