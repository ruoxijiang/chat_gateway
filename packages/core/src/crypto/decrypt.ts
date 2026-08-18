// Credential decrypt capability. Stays in the DO package, never the API
// Worker (CLAUDE.md §6). Not part of this package's "." export map, so a
// bare-specifier import from apps/api is rejected by Node's package-exports
// encapsulation; test/architecture.test.ts additionally guards against the
// monorepo-relative-path workaround.
//
// rotateCredentialKey lives here too, not in its own file, deliberately:
// re-wrapping a DEK under a new master key still requires unwrapping it
// under the old one first (crypto.subtle.decrypt on wrappedDek) — the same
// "can unwrap key material on demand" risk CLAUDE.md §6 scopes to the DO
// package, even though rotation never recovers the actual plaintext
// credential. One restricted file, one architecture rule, covers both.
import { parseEnvelope, serializeEnvelope, type EnvelopeBlob } from "./envelope-format.js";
import { base64ToBytes, bytesToBase64, importMasterKey, type KeyRing } from "./key-ring.js";

export async function decrypt(blob: Uint8Array, keyId: string, keyRing: KeyRing): Promise<string> {
  const masterKey = await importMasterKey(requireKey(keyRing, keyId));
  const envelope = parseEnvelope(blob);

  const rawDek = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(envelope.wrapIv) },
      masterKey,
      base64ToBytes(envelope.wrappedDek),
    ),
  );
  const dek = await crypto.subtle.importKey("raw", rawDek, "AES-GCM", false, ["decrypt"]);

  const plaintextBytes = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(envelope.iv) },
    dek,
    base64ToBytes(envelope.ciphertext),
  );
  return new TextDecoder().decode(plaintextBytes);
}

export interface RotatedCredential {
  blob: Uint8Array;
  keyId: string;
}

/** Re-wraps a credential's DEK under a new master key. The DEK-encrypted
 * plaintext (iv/ciphertext) is copied through unchanged — this is the whole
 * efficiency point of envelope encryption: rotating the wrapping key never
 * requires touching the encrypted payload, and no D1 schema change either
 * (implementation-plan.md T2.6 — same credential_blob/key_id columns). */
export async function rotateCredentialKey(
  blob: Uint8Array,
  oldKeyId: string,
  newKeyId: string,
  keyRing: KeyRing,
): Promise<RotatedCredential> {
  const oldMasterKey = await importMasterKey(requireKey(keyRing, oldKeyId));
  const newMasterKey = await importMasterKey(requireKey(keyRing, newKeyId));
  const envelope = parseEnvelope(blob);

  const rawDek = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(envelope.wrapIv) },
    oldMasterKey,
    base64ToBytes(envelope.wrappedDek),
  );

  const newWrapIv = crypto.getRandomValues(new Uint8Array(12));
  const newWrappedDek = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: newWrapIv }, newMasterKey, rawDek),
  );

  const rotated: EnvelopeBlob = {
    v: 1,
    wrapIv: bytesToBase64(newWrapIv),
    wrappedDek: bytesToBase64(newWrappedDek),
    iv: envelope.iv,
    ciphertext: envelope.ciphertext,
  };
  return { blob: serializeEnvelope(rotated), keyId: newKeyId };
}

function requireKey(keyRing: KeyRing, keyId: string): string {
  const material = keyRing[keyId];
  if (material === undefined) throw new Error(`unknown key_id: ${keyId}`);
  return material;
}
