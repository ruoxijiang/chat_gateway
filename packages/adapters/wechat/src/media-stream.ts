import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import type { CDNMedia } from "@chat-gateway/contracts/adapter-wechat-transport";
import { InboundMediaTooLargeError } from "@chat-gateway/contracts/adapter-wechat-transport";
import { MediaSizeLimitError, MediaSizeMismatchError } from "@chat-gateway/contracts/media";
import { mediaChunks } from "@chat-gateway/core/media";
import { MAX_WECHAT_MEDIA_BYTES, aesEcbPaddedSize, wechatMediaKey } from "./media-crypto.js";

export async function* decryptWechatMediaStream(source: ReadableStream<Uint8Array>, media: Pick<CDNMedia, "aes_key">): AsyncGenerator<Uint8Array> {
  const decipher = createDecipheriv("aes-128-ecb", wechatMediaKey(media), Buffer.alloc(0));
  let ciphertextSize = 0, plaintextSize = 0;
  for await (const bytes of mediaChunks(source)) {
    ciphertextSize += bytes.byteLength;
    if (ciphertextSize > aesEcbPaddedSize(MAX_WECHAT_MEDIA_BYTES)) throw new InboundMediaTooLargeError();
    const output = decipher.update(bytes);
    plaintextSize += output.byteLength;
    if (plaintextSize > MAX_WECHAT_MEDIA_BYTES) throw new InboundMediaTooLargeError();
    if (output.byteLength) yield output;
  }
  const last = decipher.final(); // Invalid padding/truncation prevents R2 complete.
  if (plaintextSize + last.byteLength > MAX_WECHAT_MEDIA_BYTES) throw new InboundMediaTooLargeError();
  if (last.byteLength) yield last;
}

export async function hashWechatMediaStream(source: ReadableStream<Uint8Array>): Promise<{ sizeBytes: number; md5: string }> {
  const hash = createHash("md5"); let sizeBytes = 0;
  for await (const bytes of mediaChunks(source)) {
    sizeBytes += bytes.byteLength;
    if (sizeBytes > MAX_WECHAT_MEDIA_BYTES) throw new MediaSizeLimitError();
    hash.update(bytes);
  }
  return { sizeBytes, md5: hash.digest("hex") };
}

export async function* encryptWechatMediaStream(source: ReadableStream<Uint8Array>, keyHex: string, expected: { sizeBytes: number; md5: string }, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  if (!/^[a-f0-9]{32}$/i.test(keyHex)) throw new Error("Invalid WeChat AES key");
  const cipher = createCipheriv("aes-128-ecb", Buffer.from(keyHex, "hex"), Buffer.alloc(0));
  const hash = createHash("md5"); let total = 0;
  for await (const bytes of mediaChunks(source, signal)) {
    total += bytes.byteLength;
    if (total > MAX_WECHAT_MEDIA_BYTES) throw new MediaSizeLimitError();
    if (total > expected.sizeBytes) throw new MediaSizeMismatchError();
    hash.update(bytes);
    const output = cipher.update(bytes); if (output.byteLength) yield output;
  }
  if (total !== expected.sizeBytes) throw new MediaSizeMismatchError();
  if (hash.digest("hex") !== expected.md5) throw new Error("Stored media changed during preparation");
  const last = cipher.final(); if (last.byteLength) yield last;
}
