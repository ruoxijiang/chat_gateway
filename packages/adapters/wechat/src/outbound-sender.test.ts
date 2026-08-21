import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { UnobservedConversationError, WechatOutboundSender } from "./outbound-sender.js";

describe("WechatOutboundSender", () => {
  it("threads the observed context token and maps idempotencyKey to wire client_id", async () => {
    const transport = { sendMessage: vi.fn().mockResolvedValue({ message_id: 123 }) } as unknown as IlinkTransport;
    const sender = new WechatOutboundSender({ transport, now: () => 7 });
    await expect(sender.sendText({ conversationExternalId: "wechat-thread", contextToken: "ctx" }, "hello", "idem-1")).resolves.toEqual({ externalId: "123", sentAt: 7 });
    expect(transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ to_user_id: "wechat-thread", context_token: "ctx", client_id: "idem-1", item_list: [{ type: 1, text_item: { text: "hello" } }] }));
  });
  it("refuses a never-observed conversation instead of originating one", async () => {
    const sender = new WechatOutboundSender({ transport: { sendMessage: vi.fn() } as unknown as IlinkTransport });
    await expect(sender.sendText({ conversationExternalId: "unknown", contextToken: null }, "hello", "idem-1")).rejects.toBeInstanceOf(UnobservedConversationError);
  });
  it("sends media and caption as two one-item requests with their own wire idempotency keys", async () => {
    const transport = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }) } as unknown as IlinkTransport;
    const sender = new WechatOutboundSender({ transport, now: () => 7 });
    await sender.sendFile({ conversationExternalId: "wechat-thread", contextToken: "ctx" }, {
      media: { encrypt_query_param: "encrypted", aes_key: "key", encrypt_type: 1 }, fileName: "x.txt", plaintextLength: 47, caption: "caption", captionIdempotencyKey: "caption-idem",
    }, "file-idem");
    expect(transport.sendMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({ client_id: "file-idem", item_list: [expect.objectContaining({ type: 4 })] }));
    expect(transport.sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ client_id: "caption-idem", item_list: [{ type: 1, text_item: { text: "caption" } }] }));
  });
  it("rejects a caption that has no separate idempotency key", async () => {
    const sender = new WechatOutboundSender({ transport: { sendMessage: vi.fn() } as unknown as IlinkTransport });
    await expect(sender.sendFile({ conversationExternalId: "thread", contextToken: "ctx" }, { media: { encrypt_query_param: "x", aes_key: "k", encrypt_type: 1 }, fileName: "x", plaintextLength: 1, caption: "caption" }, "file-idem")).rejects.toThrow("idempotency");
  });
});
