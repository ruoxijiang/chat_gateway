import { describe, it, expect } from "vitest";
import { encryptAesEcb, aesEcbPaddedSize, md5Hex } from "../src/aes-ecb.js";
import goldenFixture from "../fixtures/golden-vectors.json";

/**
 * Cross-validates the checked-in golden-vector fixture (produced by
 * scripts/gen-golden-vectors.mjs running under plain Node) against the same
 * pipeline re-run *inside workerd* via vitest-pool-workers. A pass here means
 * workerd's node:crypto produces byte-identical AES-128-ECB ciphertext and
 * MD5 digests to a real Node.js run for the same input — which is the
 * relevant equivalence, since the openclaw-weixin reference client itself
 * runs on Node.js.
 */
function genPlaintext(size: number): Buffer {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 2654435761) & 0xff;
  return buf;
}

describe("golden vectors reproduce byte-for-byte inside workerd", () => {
  for (const vector of goldenFixture.vectors) {
    it(`${vector.label} (${vector.sizeBytes} bytes)`, () => {
      const key = Buffer.from(vector.keyHex, "hex");
      const plaintext = genPlaintext(vector.sizeBytes);

      expect(md5Hex(plaintext)).toBe(vector.plaintextMd5);

      const ciphertext = encryptAesEcb(plaintext, key);
      expect(ciphertext.length).toBe(vector.ciphertextSizeBytes);
      expect(ciphertext.length).toBe(aesEcbPaddedSize(vector.sizeBytes));
      expect(md5Hex(ciphertext)).toBe(vector.ciphertextMd5);

      if (vector.plaintextHex) {
        expect(plaintext.toString("hex")).toBe(vector.plaintextHex);
      }
      if (vector.ciphertextHex) {
        expect(ciphertext.toString("hex")).toBe(vector.ciphertextHex);
      }
    });
  }
});
