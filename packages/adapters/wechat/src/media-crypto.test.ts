import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { aesEcbPaddedSize, decryptWechatMedia, encryptWechatMedia, makeCdnMedia } from "./media-crypto.js";

type GoldenVector = {
  label: string;
  sizeBytes: number;
  keyHex: string;
  plaintextMd5: string;
  ciphertextSizeBytes: number;
  ciphertextMd5: string;
};

const goldenPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../spikes/s0.4-crypto-feasibility/fixtures/golden-vectors.json");
const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as {
  vectors: GoldenVector[];
};

function syntheticBytes(length: number): Uint8Array {
  const result = new Uint8Array(length);
  for (let i = 0; i < result.length; i++) result[i] = Math.imul(i, 2_654_435_761) & 0xff;
  return result;
}

describe("WeChat media crypto — S0.4 golden vectors", () => {
  it.each(golden.vectors)("reproduces $label exactly", (vector) => {
    const plaintext = syntheticBytes(vector.sizeBytes);
    const encrypted = encryptWechatMedia(plaintext, vector.keyHex);
    expect(encrypted.plaintextMd5).toBe(vector.plaintextMd5);
    expect(encrypted.ciphertext.byteLength).toBe(vector.ciphertextSizeBytes);
    expect(encrypted.ciphertextMd5).toBe(vector.ciphertextMd5);
    expect(aesEcbPaddedSize(plaintext.byteLength)).toBe(vector.ciphertextSizeBytes);
    // Exact binary equality without a million per-element comparisons.
    expect(Buffer.from(decryptWechatMedia(encrypted.ciphertext, makeCdnMedia("query", vector.keyHex))).equals(Buffer.from(plaintext))).toBe(true);
  });

  it("rejects data beyond S0.4's 10 MiB hard boundary before encryption", () => {
    expect(() => encryptWechatMedia(new Uint8Array(10 * 1024 * 1024 + 1))).toThrow("hard limit");
  });

  it("decrypts an inbound image key encoded as base64 raw AES bytes", () => {
    const plaintext = new TextEncoder().encode("inbound image");
    const encrypted = encryptWechatMedia(plaintext, "00112233445566778899aabbccddeeff");
    expect(decryptWechatMedia(encrypted.ciphertext, {
      aes_key: Buffer.from(encrypted.aesKeyHex, "hex").toString("base64"),
    })).toEqual(plaintext);
  });
});
