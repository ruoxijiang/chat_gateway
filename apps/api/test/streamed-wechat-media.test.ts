import { createHash } from "node:crypto";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { IlinkTransport, encryptWechatMediaStream, hashWechatMediaStream, makeCdnMedia, persistInboundWechatMedia, WechatMediaPreparer } from "@chat-gateway/adapter-wechat";
import type { IlinkTransport as Transport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { MAX_MEDIA_BYTES } from "@chat-gateway/contracts/media";
import { iterableBody, mediaChunks } from "@chat-gateway/core/media";

const key = "00112233445566778899aabbccddeeff";
async function* generated(size: number) { for (let left = size; left > 0; left -= 65536) yield new Uint8Array(Math.min(left, 65536)).fill(7); }
describe("50 MiB real workerd/R2 streaming", () => {
  it("decrypts a generated maximum attachment into R2, then streams encryption through FixedLengthStream to the CDN", async () => {
    const hash = await hashWechatMediaStream(iterableBody(generated(MAX_MEDIA_BYTES)));
    const source = () => iterableBody(encryptWechatMediaStream(iterableBody(generated(MAX_MEDIA_BYTES)), key, hash));
    const clientId = crypto.randomUUID(), attachmentId = crypto.randomUUID(), r2Key = `${clientId}/${attachmentId}`;
    const transport = { downloadStreamFromCdn: async () => source() } as unknown as Transport;
    const stored = await persistInboundWechatMedia(transport, { ...makeCdnMedia("q", key), full_url: "https://cdn.example.test/file" }, { bucket: env.MEDIA, clientId, attachmentId, contentType: "application/pdf" });
    try {
      expect(stored.sizeBytes).toBe(MAX_MEDIA_BYTES);
      expect((await env.MEDIA.head(r2Key))?.size).toBe(MAX_MEDIA_BYTES);
      const object = (await env.MEDIA.get(r2Key))!;
      let uploadedSize = 0, largestChunk = 0; const ciphertextHash = createHash("sha256");
      const fetchImpl = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        if (!(init.body instanceof ReadableStream)) throw new Error("CDN must receive a stream");
        for await (const bytes of mediaChunks(init.body)) { uploadedSize += bytes.byteLength; largestChunk = Math.max(largestChunk, bytes.byteLength); ciphertextHash.update(bytes); }
        return new Response(null, { headers: { "x-encrypted-param": "uploaded-ref" } });
      });
      const cdn = new IlinkTransport({ appId: "test", fetchImpl });
      const getUploadUrl = vi.fn().mockResolvedValue({ upload_full_url: "https://cdn.example.test/upload" });
      const outgoing = { getUploadUrl, uploadToCdn: cdn.uploadToCdn.bind(cdn) } as unknown as Transport;
      const prepared = await new WechatMediaPreparer(outgoing, undefined, env.MEDIA).prepare(
        { conversationType: "direct", conversationExternalId: "observed", replyToUserExternalId: "observed" },
        { id: attachmentId, r2Key, contentType: "application/pdf", sizeBytes: stored.sizeBytes, fileName: "maximum.pdf" }, object.body);
      expect(getUploadUrl).toHaveBeenCalledWith(expect.objectContaining({ rawsize: MAX_MEDIA_BYTES, rawfilemd5: hash.md5, filesize: MAX_MEDIA_BYTES + 16, to_user_id: "observed" }));
      expect(uploadedSize).toBe(MAX_MEDIA_BYTES + 16); expect(largestChunk).toBeLessThanOrEqual(65536);
      expect(ciphertextHash.digest("hex")).toHaveLength(64); expect(prepared.platformRef).toContain("uploaded-ref");
    } finally { await env.MEDIA.delete(r2Key); }
  }, 30000);
  it("cancels a producer when a streamed CDN upload fails before reading its body", async () => {
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ cancel, pull() { /* stalled */ } });
    const cdn = new IlinkTransport({ appId: "test", fetchImpl: vi.fn().mockResolvedValue(new Response(null, { status: 500 })) });
    await expect(cdn.uploadToCdn("https://cdn.example.test/upload", source, 100)).rejects.toThrow("HTTP 500");
    expect(cancel).toHaveBeenCalledOnce();
  });
});
