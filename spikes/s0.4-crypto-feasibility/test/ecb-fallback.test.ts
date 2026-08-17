import { describe, it, expect } from "vitest";
import { encryptAesEcbViaSubtleCbc, decryptAesEcbViaSubtleCbc } from "../src/ecb-fallback.js";
import { encryptAesEcb, decryptAesEcb } from "../src/aes-ecb.js";

// Same NIST FIPS-197 AES-128 ECB known-answer vector used in
// native-feasibility.test.ts, tested here against the SubtleCrypto-derived
// fallback instead of node:crypto — this is the "real test against a known
// vector" the task asks for, not just an assertion that CBC(zero IV) == ECB.
const NIST_KEY = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
const NIST_PLAINTEXT = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const NIST_CIPHERTEXT_NO_PADDING = Buffer.from(
  "69c4e0d86a7b0430d8cdb78070b4c55a",
  "hex",
);

describe("SubtleCrypto AES-CBC(zero IV) ECB fallback — S0.4", () => {
  it("single block matches the NIST AES-128 ECB KAT", async () => {
    // encryptAesEcbViaSubtleCbc always PKCS#7-pads; to compare the raw
    // no-padding NIST block we take just the first 16 output bytes, which
    // for a single already-block-aligned input is exactly E(block) — the
    // padding block that follows is additional and doesn't affect it.
    const ct = await encryptAesEcbViaSubtleCbc(NIST_PLAINTEXT, NIST_KEY);
    expect(Buffer.from(ct.subarray(0, 16)).toString("hex")).toBe(
      NIST_CIPHERTEXT_NO_PADDING.toString("hex"),
    );
  });

  it("multi-block encrypt matches node:crypto AES-128-ECB byte-for-byte", async () => {
    const key = Buffer.from("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", "hex");
    const plaintext = Buffer.alloc(1000);
    for (let i = 0; i < plaintext.length; i++) plaintext[i] = (i * 2654435761) & 0xff;

    const nativeCt = encryptAesEcb(plaintext, key);
    const fallbackCt = await encryptAesEcbViaSubtleCbc(plaintext, key);

    expect(Buffer.from(fallbackCt).toString("hex")).toBe(nativeCt.toString("hex"));
  });

  it("round-trips through its own encrypt -> decrypt", async () => {
    const key = Buffer.from("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", "hex");
    const plaintext = Buffer.from("the quick brown fox jumps over the lazy dog, 1234567890!");
    const ct = await encryptAesEcbViaSubtleCbc(plaintext, key);
    const pt = await decryptAesEcbViaSubtleCbc(ct, key);
    expect(Buffer.from(pt).equals(plaintext)).toBe(true);
  });

  it("decrypt matches node:crypto AES-128-ECB decrypt on the same ciphertext", async () => {
    const key = Buffer.from("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", "hex");
    const plaintext = Buffer.alloc(500);
    for (let i = 0; i < plaintext.length; i++) plaintext[i] = (i * 97 + 13) & 0xff;
    const nativeCt = encryptAesEcb(plaintext, key);

    const fallbackPt = await decryptAesEcbViaSubtleCbc(nativeCt, key);
    const nativePt = decryptAesEcb(nativeCt, key);

    expect(Buffer.from(fallbackPt).equals(nativePt)).toBe(true);
    expect(Buffer.from(fallbackPt).equals(plaintext)).toBe(true);
  });
});
