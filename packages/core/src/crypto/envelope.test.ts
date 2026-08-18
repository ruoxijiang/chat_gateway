import { describe, expect, it } from "vitest";
import { encryptCredential } from "./encrypt.js";
import { decrypt, rotateCredentialKey } from "./decrypt.js";
import { generateMasterKeyMaterial, type KeyRing } from "./key-ring.js";
import { parseEnvelope } from "./envelope-format.js";

// T2.6: "round-trip encrypt/decrypt across two key_id generations; a
// rotation test re-wrapping all blobs to a new key_id with no schema
// change." T2.1's architecture fixture proving apps/api cannot reach the
// decrypt path is exercised separately — test/architecture.test.ts, real
// workspace check — and re-verified passing after this task in the commit
// that lands this file, not re-implemented here.

function freshKeyRing(...keyIds: string[]): KeyRing {
  const ring: KeyRing = {};
  for (const id of keyIds) ring[id] = generateMasterKeyMaterial();
  return ring;
}

describe("round-trip encrypt/decrypt across two key_id generations", () => {
  it("v1: encrypts and decrypts back to the original plaintext", async () => {
    const keyRing = freshKeyRing("v1");
    const plaintext = "bot_token_abc123_v1";
    const { blob, keyId } = await encryptCredential(plaintext, keyRing, "v1");
    expect(keyId).toBe("v1");
    await expect(decrypt(blob, keyId, keyRing)).resolves.toBe(plaintext);
  });

  it("v2 (a second, independent generation): also encrypts and decrypts correctly", async () => {
    const keyRing = freshKeyRing("v1", "v2");
    const plaintext = "bot_token_xyz789_v2";
    const { blob, keyId } = await encryptCredential(plaintext, keyRing, "v2");
    expect(keyId).toBe("v2");
    await expect(decrypt(blob, keyId, keyRing)).resolves.toBe(plaintext);
  });

  it("a v1 blob cannot be decrypted under v2's key material (generations are independent)", async () => {
    const keyRing = freshKeyRing("v1", "v2");
    const { blob } = await encryptCredential("secret", keyRing, "v1");
    // Wrong key_id for this blob — GCM auth tag on the wrapped DEK fails.
    await expect(decrypt(blob, "v2", keyRing)).rejects.toThrow();
  });

  it("decrypting with an unregistered key_id fails clearly, not silently", async () => {
    const keyRing = freshKeyRing("v1");
    const { blob } = await encryptCredential("secret", keyRing, "v1");
    await expect(decrypt(blob, "v99-does-not-exist", keyRing)).rejects.toThrow(/unknown key_id/);
  });

  it("tampering with the ciphertext is detected (AES-GCM authentication)", async () => {
    const keyRing = freshKeyRing("v1");
    const { blob, keyId } = await encryptCredential("secret", keyRing, "v1");
    const envelope = parseEnvelope(blob);
    const tampered = new TextEncoder().encode(
      JSON.stringify({ ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -4)}AAAA` }),
    );
    await expect(decrypt(tampered, keyId, keyRing)).rejects.toThrow();
  });
});

describe("rotation: re-wraps a blob to a new key_id, no schema change", () => {
  it("a blob encrypted under v1, rotated to v2, decrypts to the original plaintext under v2", async () => {
    const keyRing = freshKeyRing("v1", "v2");
    const plaintext = "bot_token_to_rotate";
    const original = await encryptCredential(plaintext, keyRing, "v1");

    const rotated = await rotateCredentialKey(original.blob, "v1", "v2", keyRing);
    expect(rotated.keyId).toBe("v2");
    await expect(decrypt(rotated.blob, "v2", keyRing)).resolves.toBe(plaintext);
  });

  it("the rotated blob no longer decrypts under the old key_id", async () => {
    const keyRing = freshKeyRing("v1", "v2");
    const original = await encryptCredential("secret", keyRing, "v1");
    const rotated = await rotateCredentialKey(original.blob, "v1", "v2", keyRing);
    await expect(decrypt(rotated.blob, "v1", keyRing)).rejects.toThrow();
  });

  it("rotation re-wraps only the DEK — the underlying content ciphertext/iv are byte-identical", async () => {
    // This is the actual efficiency point of envelope encryption: rotating
    // the master key never touches the DEK-encrypted payload. Same D1 row
    // shape either way (credential_blob, key_id) — no migration implied by
    // a rotation, which is the "no schema change" half of this task.
    const keyRing = freshKeyRing("v1", "v2");
    const original = await encryptCredential("secret", keyRing, "v1");
    const rotated = await rotateCredentialKey(original.blob, "v1", "v2", keyRing);

    const originalEnvelope = parseEnvelope(original.blob);
    const rotatedEnvelope = parseEnvelope(rotated.blob);
    expect(rotatedEnvelope.iv).toBe(originalEnvelope.iv);
    expect(rotatedEnvelope.ciphertext).toBe(originalEnvelope.ciphertext);
    // Only the wrapping changes.
    expect(rotatedEnvelope.wrapIv).not.toBe(originalEnvelope.wrapIv);
    expect(rotatedEnvelope.wrappedDek).not.toBe(originalEnvelope.wrappedDek);
  });

  it("rotating with an unregistered new key_id fails clearly, not silently", async () => {
    const keyRing = freshKeyRing("v1");
    const original = await encryptCredential("secret", keyRing, "v1");
    await expect(
      rotateCredentialKey(original.blob, "v1", "v99-does-not-exist", keyRing),
    ).rejects.toThrow(/unknown key_id/);
  });

  it("rotating many blobs to a new key_id in one pass all decrypt correctly under it (the real rotation shape)", async () => {
    const keyRing = freshKeyRing("v1", "v2");
    const plaintexts = ["cred-a", "cred-b", "cred-c", "cred-d", "cred-e"];
    const originals = await Promise.all(
      plaintexts.map((p) => encryptCredential(p, keyRing, "v1")),
    );

    const rotated = await Promise.all(
      originals.map((o) => rotateCredentialKey(o.blob, "v1", "v2", keyRing)),
    );

    const recovered = await Promise.all(rotated.map((r) => decrypt(r.blob, "v2", keyRing)));
    expect(recovered).toEqual(plaintexts);
    expect(rotated.every((r) => r.keyId === "v2")).toBe(true);
  });
});

describe("parseEnvelope rejects malformed blobs with a clear error (T2.8 coverage: ad hoc-verified during T2.6 review, made permanent here)", () => {
  it("rejects non-JSON bytes", () => {
    expect(() => parseEnvelope(new TextEncoder().encode("not json at all"))).toThrow(
      /not valid JSON/,
    );
  });

  it("rejects valid JSON missing a required field", () => {
    const blob = new TextEncoder().encode(JSON.stringify({ v: 1, wrapIv: "x", wrappedDek: "y", iv: "z" }));
    expect(() => parseEnvelope(blob)).toThrow(/missing or invalid field/);
  });

  it("rejects a wrong-typed field", () => {
    const blob = new TextEncoder().encode(
      JSON.stringify({ v: 1, wrapIv: 123, wrappedDek: "y", iv: "z", ciphertext: "w" }),
    );
    expect(() => parseEnvelope(blob)).toThrow(/missing or invalid field/);
  });

  it("rejects an unrecognized envelope version", () => {
    const blob = new TextEncoder().encode(
      JSON.stringify({ v: 2, wrapIv: "x", wrappedDek: "y", iv: "z", ciphertext: "w" }),
    );
    expect(() => parseEnvelope(blob)).toThrow(/missing or invalid field/);
  });
});
