import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { UnobservedConversationError, WechatOutboundSender } from "./outbound-sender.js";

describe("WechatOutboundSender", () => {
  it("threads the observed context token and maps idempotencyKey to wire client_id", async () => {
    const transport = { sendMessage: vi.fn().mockResolvedValue({ message_id: 123 }) } as unknown as IlinkTransport;
    const sender = new WechatOutboundSender({ transport, now: () => 7 });
    await expect(sender.sendText({ conversationExternalId: "wechat-thread", conversationType: "direct", replyToUserExternalId: "wechat-thread", contextToken: "ctx" }, "hello", "idem-1")).resolves.toEqual({ externalId: "123", sentAt: 7 });
    expect(transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ to_user_id: "wechat-thread", context_token: "ctx", client_id: "idem-1", item_list: [{ type: 1, text_item: { text: "hello" } }] }));
  });
  it("refuses a never-observed conversation instead of originating one", async () => {
    const sender = new WechatOutboundSender({ transport: { sendMessage: vi.fn() } as unknown as IlinkTransport });
    await expect(sender.sendText({ conversationExternalId: "unknown", conversationType: "direct", replyToUserExternalId: "unknown" }, "hello", "idem-1")).rejects.toBeInstanceOf(UnobservedConversationError);
  });
  it("sends media and caption as two one-item requests with stable wire idempotency keys", async () => {
    const transport = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }) } as unknown as IlinkTransport;
    const sender = new WechatOutboundSender({ transport, now: () => 7 });
    await sender.sendFile({ conversationExternalId: "wechat-thread", conversationType: "group", replyToUserExternalId: "bot-user", contextToken: "ctx" }, {
      media: { encrypt_query_param: "encrypted", aes_key: "key", encrypt_type: 1 }, fileName: "x.txt", plaintextLength: 47, contentType: "text/plain", caption: "caption",
    }, "file-idem");
    expect(transport.sendMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({ to_user_id: "bot-user", group_id: "wechat-thread", client_id: "file-idem", item_list: [expect.objectContaining({ type: 4 })] }));
    expect(transport.sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ group_id: "wechat-thread", client_id: "file-idem:caption", item_list: [{ type: 1, text_item: { text: "caption" } }] }));
  });
  it("uses WeChat's IMAGE item (not FILE) for an image attachment", async () => {
    const transport = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }) } as unknown as IlinkTransport;
    const sender = new WechatOutboundSender({ transport });
    await sender.sendFile({ conversationExternalId: "thread", conversationType: "direct", replyToUserExternalId: "user", contextToken: "ctx" }, {
      media: { encrypt_query_param: "encrypted", aes_key: "key", encrypt_type: 1 }, fileName: "x.png", plaintextLength: 47, contentType: "image/png",
    }, "image-idem");
    expect(transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ item_list: [{ type: 2, image_item: expect.objectContaining({ mid_size: 48 }) }] }));
  });
  it("does not place group_id on a direct reply", async () => {
    const transport = { sendMessage: vi.fn().mockResolvedValue({}) } as unknown as IlinkTransport;
    const sender = new WechatOutboundSender({ transport });
    await sender.sendText({ conversationExternalId: "thread", conversationType: "direct", replyToUserExternalId: "thread", contextToken: "ctx" }, "hello", "idem");
    expect(transport.sendMessage).toHaveBeenCalledWith(expect.not.objectContaining({ group_id: expect.anything() }));
  });
  it("rejects an empty client id before touching the transport", async () => {
    const transport = { sendMessage: vi.fn() } as unknown as IlinkTransport;
    const sender = new WechatOutboundSender({ transport });
    await expect(sender.sendText({ conversationExternalId: "thread", conversationType: "direct", replyToUserExternalId: "thread", contextToken: "ctx" }, "hello", "")).rejects.toThrow("client_id");
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });
  it("retains the redacted iLink error message alongside a nonzero ret", async () => {
    const transport = { sendMessage: vi.fn().mockResolvedValue({ ret: -2, errmsg: "rate limited; context_token=opaque-value; Authorization: Bearer secret-value" }) } as unknown as IlinkTransport;
    const sender = new WechatOutboundSender({ transport });
    await expect(sender.sendText({ conversationExternalId: "thread", conversationType: "direct", replyToUserExternalId: "thread", contextToken: "ctx" }, "hello", "idem"))
      .rejects.toThrow(/ret=-2; errmsg=rate limited; context_token=\[REDACTED\]/);
    await expect(sender.sendText({ conversationExternalId: "thread", conversationType: "direct", replyToUserExternalId: "thread", contextToken: "ctx" }, "hello", "idem"))
      .rejects.not.toThrow(/opaque-value|secret-value/);
  });
});
