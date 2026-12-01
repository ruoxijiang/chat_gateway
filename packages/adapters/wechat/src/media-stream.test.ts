import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MAX_MEDIA_BYTES } from "@chat-gateway/contracts/media";
import { iterableBody } from "@chat-gateway/core/media";
import { decryptWechatMediaStream, encryptWechatMediaStream, hashWechatMediaStream } from "./media-stream.js";
import { encryptWechatMedia, makeCdnMedia } from "./media-crypto.js";

const key = "00112233445566778899aabbccddeeff";
async function* chunks(bytes: Uint8Array, step = 7) { for (let i = 0; i < bytes.length; i += step) yield bytes.subarray(i, i + step); }
async function collect(source: AsyncIterable<Uint8Array>) { const out = []; for await (const chunk of source) out.push(chunk); return Buffer.concat(out); }
async function* generated(size: number) { for (let left = size; left > 0; left -= 65536) yield new Uint8Array(Math.min(left, 65536)).fill(13); }

describe("streamed WeChat cryptography", () => {
  it.each([0, 1, 15, 16, 17, 65537])("matches reference vectors at %i bytes across arbitrary chunk boundaries", async size => {
    const plain = new Uint8Array(size).fill(13), reference = encryptWechatMedia(plain, key);
    const hash = await hashWechatMediaStream(iterableBody(chunks(plain)));
    expect(hash).toEqual({ sizeBytes: size, md5: reference.plaintextMd5 });
    const cipher = await collect(encryptWechatMediaStream(iterableBody(chunks(plain)), key, hash));
    expect(cipher).toEqual(Buffer.from(reference.ciphertext));
    expect(await collect(decryptWechatMediaStream(iterableBody(chunks(cipher)), makeCdnMedia("q", key)))).toEqual(Buffer.from(plain));
  });
  it("processes exactly 50 MiB without collecting it, and rejects one more byte", async () => {
    const hash = await hashWechatMediaStream(iterableBody(generated(MAX_MEDIA_BYTES)));
    const digest = createHash("md5"); let total = 0, peak = 0;
    const encrypted = iterableBody(encryptWechatMediaStream(iterableBody(generated(MAX_MEDIA_BYTES)), key, hash));
    for await (const chunk of decryptWechatMediaStream(encrypted, makeCdnMedia("q", key))) {
      digest.update(chunk); total += chunk.byteLength; peak = Math.max(peak, chunk.byteLength);
    }
    expect(total).toBe(MAX_MEDIA_BYTES); expect(digest.digest("hex")).toBe(hash.md5); expect(peak).toBeLessThanOrEqual(65552);
    await expect(hashWechatMediaStream(iterableBody(generated(MAX_MEDIA_BYTES + 1)))).rejects.toThrow("50 MiB");
  });
  it("rejects truncation, invalid padding, changed content, and invalid keys", async () => {
    const source = new Uint8Array([1, 2, 3]); const encrypted = encryptWechatMedia(source, key);
    await expect(collect(decryptWechatMediaStream(iterableBody(chunks(encrypted.ciphertext.subarray(0, 15))), makeCdnMedia("q", key)))).rejects.toThrow();
    const bad = encrypted.ciphertext.slice(); bad[15] = bad[15]! ^ 255;
    await expect(collect(decryptWechatMediaStream(iterableBody(chunks(bad)), makeCdnMedia("q", key)))).rejects.toThrow();
    for (const expected of [{ sizeBytes: 4, md5: encrypted.plaintextMd5 }, { sizeBytes: 2, md5: encrypted.plaintextMd5 }, { sizeBytes: 3, md5: "wrong" }]) {
      await expect(collect(encryptWechatMediaStream(iterableBody(chunks(source)), key, expected))).rejects.toThrow();
    }
    await expect(collect(encryptWechatMediaStream(iterableBody(chunks(source)), "invalid", { sizeBytes: 3, md5: "wrong" }))).rejects.toThrow("Invalid");
  });
});
