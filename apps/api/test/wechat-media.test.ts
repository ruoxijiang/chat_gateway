// T5.5 L1: the adapter's node:crypto ECB path runs inside the real workerd
// test runtime, and decrypted inbound bytes reach the configured R2 bucket.
import { env } from "cloudflare:workers";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { encryptWechatMedia, makeCdnMedia, persistInboundWechatMedia } from "@chat-gateway/adapter-wechat";
import { describe, expect, it, vi } from "vitest";

describe("WeChat inbound media persistence (L1)", () => {
  it("decrypts a CDN payload and writes plaintext to real R2", async () => {
    const plaintext = new TextEncoder().encode("workerd media round-trip");
    const encrypted = encryptWechatMedia(plaintext, "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6");
    const transport = { downloadFromCdn: vi.fn().mockResolvedValue(encrypted.ciphertext) } as unknown as IlinkTransport;
    const clientId = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const media = { ...makeCdnMedia("download-query", encrypted.aesKeyHex), full_url: "https://cdn.example.test/download" };

    const result = await persistInboundWechatMedia(transport, media, {
      bucket: env.MEDIA, clientId, attachmentId, contentType: "audio/silk",
    });

    expect(result).toEqual({ r2Key: `${clientId}/${attachmentId}`, sizeBytes: plaintext.byteLength });
    expect(await (await env.MEDIA.get(result.r2Key))!.arrayBuffer()).toEqual(plaintext.buffer);
  });
});
