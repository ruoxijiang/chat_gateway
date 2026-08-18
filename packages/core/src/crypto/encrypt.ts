// Encrypts a new credential into an envelope (T2.6). Deliberately not
// restricted the way decrypt.ts is — encrypting fresh plaintext into an
// envelope never requires unwrapping an *existing* one, so it doesn't carry
// the same "decrypt capability" risk CLAUDE.md §6 scopes to the DO package.
// (In practice this still runs inside the client DO, since that's what
// drives WeChat pairing per design-spec §11 and is where fresh credential
// material first arrives — but nothing here structurally requires that.)
import { serializeEnvelope, type EnvelopeBlob } from "./envelope-format.js";
import { bytesToBase64, importMasterKey, type KeyRing } from "./key-ring.js";

export interface EncryptedCredential {
  blob: Uint8Array;
  keyId: string;
}

export async function encryptCredential(
  plaintext: string,
  keyRing: KeyRing,
  currentKeyId: string,
): Promise<EncryptedCredential> {
  const masterKeyMaterial = keyRing[currentKeyId];
  if (masterKeyMaterial === undefined) throw new Error(`unknown key_id: ${currentKeyId}`);
  const masterKey = await importMasterKey(masterKeyMaterial);

  // AES-GCM key generation always returns a single CryptoKey, never a
  // CryptoKeyPair (that overload is for RSA/ECDSA) — TS's overload
  // resolution can't narrow that from the algorithm name alone.
  const dek = (await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ])) as CryptoKey;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, dek, new TextEncoder().encode(plaintext)),
  );

  // "raw" format always returns an ArrayBuffer, never JsonWebKey (that's
  // "jwk") — same overload-resolution gap as generateKey above.
  const rawDek = new Uint8Array((await crypto.subtle.exportKey("raw", dek)) as ArrayBuffer);
  const wrapIv = crypto.getRandomValues(new Uint8Array(12));
  const wrappedDek = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: wrapIv }, masterKey, rawDek),
  );

  const envelope: EnvelopeBlob = {
    v: 1,
    wrapIv: bytesToBase64(wrapIv),
    wrappedDek: bytesToBase64(wrappedDek),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ciphertext),
  };
  return { blob: serializeEnvelope(envelope), keyId: currentKeyId };
}
