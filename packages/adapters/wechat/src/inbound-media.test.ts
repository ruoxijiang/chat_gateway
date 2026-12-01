import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { aesEcbPaddedSize, MAX_WECHAT_MEDIA_BYTES, encryptWechatMedia, makeCdnMedia } from "./media-crypto.js";
import { persistInboundWechatMedia } from "./inbound-media.js";

describe("persistInboundWechatMedia", () => {
  it("downloads encrypted CDN bytes, decrypts them, and stores plaintext under the gateway R2 key", async () => {
    const plaintext = new TextEncoder().encode("inbound attachment");
    const encrypted = encryptWechatMedia(plaintext, "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6");
    const transport = { downloadFromCdn: vi.fn().mockResolvedValue(encrypted.ciphertext) } as unknown as IlinkTransport;
    const put = vi.fn().mockResolvedValue(undefined);
    const bucket = { put } as unknown as R2Bucket;
    const media = { ...makeCdnMedia("query", encrypted.aesKeyHex), full_url: "https://cdn.example/download" };

    await expect(persistInboundWechatMedia(transport, media, {
      bucket, clientId: "client", attachmentId: "attachment", contentType: "audio/silk",
    })).resolves.toEqual({ r2Key: "client/attachment", sizeBytes: plaintext.byteLength });
    expect(transport.downloadFromCdn).toHaveBeenCalledWith("https://cdn.example/download", aesEcbPaddedSize(MAX_WECHAT_MEDIA_BYTES));
    expect(put).toHaveBeenCalledWith("client/attachment", plaintext, { httpMetadata: { contentType: "audio/silk" } });
  });

  it("rejects oversized ciphertext before decrypting or writing to R2", async () => {
    const transport = { downloadFromCdn: vi.fn().mockResolvedValue(new Uint8Array(10 * 1024 * 1024 + 17)) } as unknown as IlinkTransport;
    const put = vi.fn();
    await expect(persistInboundWechatMedia(transport, {
      ...makeCdnMedia("query", "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"), full_url: "https://cdn.example/download",
    }, { bucket: { put } as unknown as R2Bucket, clientId: "client", attachmentId: "attachment", contentType: "application/octet-stream" })).rejects.toThrow("hard limit");
    expect(put).not.toHaveBeenCalled();
  });
});
