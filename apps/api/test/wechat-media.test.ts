// T5.5 L1: the adapter's node:crypto ECB path runs inside the real workerd
// test runtime, and decrypted inbound bytes reach the configured R2 bucket.
import { env } from "cloudflare:workers";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { encryptWechatMedia, makeCdnMedia, persistInboundWechatMedia, WechatAdapter } from "@chat-gateway/adapter-wechat";
import { describe, expect, it, vi } from "vitest";

describe("WeChat inbound media persistence (L1)", () => {
  it("decrypts a CDN payload and writes plaintext to real R2", async () => {
    const plaintext = new TextEncoder().encode("workerd media round-trip");
    const encrypted = encryptWechatMedia(plaintext, "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6");
    const transport = { downloadStreamFromCdn: vi.fn().mockImplementation(async () => new Response(encrypted.ciphertext).body!) } as unknown as IlinkTransport;
    const clientId = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const media = { ...makeCdnMedia("download-query", encrypted.aesKeyHex), full_url: "https://cdn.example.test/download" };

    const result = await persistInboundWechatMedia(transport, media, {
      bucket: env.MEDIA, clientId, attachmentId, contentType: "audio/silk",
    });

    expect(result).toEqual({ r2Key: `${clientId}/${attachmentId}`, sizeBytes: plaintext.byteLength });
    expect(await (await env.MEDIA.get(result.r2Key))!.arrayBuffer()).toEqual(plaintext.buffer);
  });

  it("routes an inbound file through the concrete adapter into R2 before queue handoff", async () => {
    const plaintext = new TextEncoder().encode("adapter inbound media");
    const encrypted = encryptWechatMedia(plaintext, "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6");
    const transport = {
      notifyStart: vi.fn().mockResolvedValue(undefined),
      getUpdates: vi.fn().mockResolvedValue({
        ret: 0,
        get_updates_buf: "next",
        msgs: [{
          message_id: 9, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2,
          // Tencent omits outbound-only encrypt_type on real inbound file
          // descriptors. The adapter must still normalize and persist it.
          item_list: [{ type: 4, file_item: { file_name: "in.pdf", len: String(plaintext.byteLength), media: { encrypt_query_param: "q", aes_key: Buffer.from(encrypted.aesKeyHex).toString("base64"), full_url: "https://cdn.example/download" } } }],
        }],
      }),
      downloadStreamFromCdn: vi.fn().mockImplementation(async () => new Response(encrypted.ciphertext).body!),
    } as unknown as IlinkTransport;
    const clientId = crypto.randomUUID();
    const adapter = new WechatAdapter({
      clientId,
      transport,
      inbound: { getAllowFrom: () => new Set(["owner"]), onUnauthorizedDrop: () => undefined, persistCursor: async () => undefined },
      cache: { listConversations: async () => [], listContacts: async () => [] },
      inboundMedia: { bucket: env.MEDIA },
    });
    const seen: import("@chat-gateway/contracts/adapter").InboundMessage[] = [];
    adapter.onInboundMessage((message) => { seen.push(message); });
    await adapter.pollOnce(null);

    expect(seen).toHaveLength(1);
    const content = seen[0]!.content;
    expect(content.type).toBe("file");
    if (content.type === "text") throw new Error("unreachable");
    expect(content.attachment.r2Key).toBe(`${clientId}/${content.attachment.id}`);
    expect(await (await env.MEDIA.get(content.attachment.r2Key!))!.arrayBuffer()).toEqual(plaintext.buffer);
  });
});
