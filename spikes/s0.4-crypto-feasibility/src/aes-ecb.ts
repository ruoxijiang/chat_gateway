/**
 * Reproduction of Tencent/openclaw-weixin's `src/cdn/aes-ecb.ts` at commit
 * cef0bfc3 (2026-06-25) — verbatim logic, so golden vectors produced here
 * are directly comparable to what the reference client would produce.
 *
 * THROWAWAY SPIKE CODE (task S0.4). Not for production import.
 */
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";

/** Encrypt buffer with AES-128-ECB. PKCS#7 padding is `createCipheriv`'s default. */
export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, Buffer.alloc(0));
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

/** Decrypt buffer with AES-128-ECB (PKCS#7 padding). */
export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, Buffer.alloc(0));
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * AES-128-ECB/PKCS#7 ciphertext size for a given plaintext size.
 * PKCS#7 always adds between 1 and 16 padding bytes (never zero, even for
 * inputs that are already a multiple of 16) — verbatim from the reference.
 */
export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/** MD5 hex digest, matching the reference client's `rawfilemd5` field. */
export function md5Hex(data: Buffer): string {
  return createHash("md5").update(data).digest("hex");
}
