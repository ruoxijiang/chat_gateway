/** T5.5's WeChat CDN media codec. S0.4 proved these node:crypto operations
 * work in workerd; this production copy deliberately matches its AES-128-ECB
 * / PKCS#7 and MD5 vectors byte-for-byte. */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { CDNMedia } from "@chat-gateway/contracts/adapter-wechat-transport";
import { MAX_MEDIA_BYTES } from "@chat-gateway/contracts/media";

export const MAX_WECHAT_MEDIA_BYTES = MAX_MEDIA_BYTES;

export interface EncryptedWechatMedia {
  plaintextSize: number;
  plaintextMd5: string;
  ciphertext: Uint8Array;
  ciphertextMd5: string;
  aesKeyHex: string;
}

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function md5Hex(bytes: Uint8Array): string {
  return createHash("md5").update(asBuffer(bytes)).digest("hex");
}

export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

function keyBytes(keyHex: string): Buffer {
  if (!/^[0-9a-f]{32}$/i.test(keyHex)) throw new Error("WeChat AES key must be 16 bytes encoded as 32 hex characters");
  return Buffer.from(keyHex, "hex");
}

/** Buffered reference codec for fixtures/compatibility. Full-size production
 * transfers use media-stream.ts; never collect a 50 MiB file for this helper. */
export function encryptWechatMedia(plaintext: Uint8Array, aesKeyHex = Buffer.from(randomBytes(16)).toString("hex")): EncryptedWechatMedia {
  if (plaintext.byteLength > MAX_WECHAT_MEDIA_BYTES) {
    throw new Error(`WeChat media exceeds the ${MAX_WECHAT_MEDIA_BYTES}-byte hard limit`);
  }
  const cipher = createCipheriv("aes-128-ecb", keyBytes(aesKeyHex), Buffer.alloc(0));
  const ciphertext = new Uint8Array(Buffer.concat([cipher.update(asBuffer(plaintext)), cipher.final()]));
  return {
    plaintextSize: plaintext.byteLength,
    plaintextMd5: md5Hex(plaintext),
    ciphertext,
    ciphertextMd5: md5Hex(ciphertext),
    aesKeyHex,
  };
}

/** Reverses both iLink AES-key encodings seen on the wire: outbound-style
 * base64 of a UTF-8 hex string, and inbound-image `image_item.aeskey` after
 * it has been converted to base64 of the raw 16 key bytes. */
export function wechatMediaKey(media: Pick<CDNMedia, "aes_key">): Buffer {
  const decoded = Buffer.from(media.aes_key, "base64");
  const decodedText = decoded.toString("utf8");
  const aesKeyHex = /^[0-9a-f]{32}$/i.test(decodedText) ? decodedText : decoded.toString("hex");
  return keyBytes(aesKeyHex);
}

export function decryptWechatMedia(ciphertext: Uint8Array, media: Pick<CDNMedia, "aes_key">): Uint8Array {
  const decipher = createDecipheriv("aes-128-ecb", wechatMediaKey(media), Buffer.alloc(0));
  return new Uint8Array(Buffer.concat([decipher.update(asBuffer(ciphertext)), decipher.final()]));
}

export function makeCdnMedia(encryptedQueryParam: string, aesKeyHex: string): CDNMedia {
  keyBytes(aesKeyHex);
  return {
    encrypt_query_param: encryptedQueryParam,
    aes_key: Buffer.from(aesKeyHex, "utf8").toString("base64"),
    encrypt_type: 1,
  };
}
