import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { WechatInboundChannel } from "./wechat-inbound-channel.js";

describe("WechatInboundChannel", () => {
  it("delivers a bounded getupdates cycle through registered inbound handlers", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, get_updates_buf: "next", msgs: [{ message_id: 1, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: "hello" } }] }] }) } as unknown as IlinkTransport;
    const persisted: Array<string | null> = [];
    const channel = new WechatInboundChannel({ transport, getAllowFrom: () => new Set(["owner"]), onUnauthorizedDrop: vi.fn(), persistCursor: async (cursor) => { persisted.push(cursor); }, now: () => 1 });
    const seen: string[] = [];
    channel.onInboundMessage((message) => { seen.push(message.content.type === "text" ? message.content.text : ""); });

    await expect(channel.pollOnce(null)).resolves.toEqual({ cursor: "next", delivered: 1, longPollingTimeoutMs: undefined });
    expect(seen).toEqual(["hello"]);
    expect(persisted).toEqual(["next"]);
    expect(transport.getUpdates).toHaveBeenCalledTimes(1);
  });

  it("persists inbound media before exposing it to a queue handoff", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, get_updates_buf: "next", msgs: [{ message_id: 1, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2, item_list: [{ type: 4, file_item: { file_name: "x", len: "2", media: { encrypt_query_param: "q", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=", encrypt_type: 1, full_url: "https://cdn.example/download" } } }] }] }) } as unknown as IlinkTransport;
    const persistInboundAttachment = vi.fn(async (message) => ({
      ...message,
      content: message.content.type === "text"
        ? message.content
        : {
            ...message.content,
            attachment: {
              ...message.content.attachment,
              id: "attachment",
              r2Key: "client/attachment",
              platformRef: undefined,
            },
          },
    }));
    const channel = new WechatInboundChannel({ transport, getAllowFrom: () => new Set(["owner"]), onUnauthorizedDrop: vi.fn(), persistCursor: async () => undefined, persistInboundAttachment });
    const seen: unknown[] = [];
    channel.onInboundMessage((message) => { seen.push(message); });
    await channel.pollOnce(null);
    expect(persistInboundAttachment).toHaveBeenCalledTimes(1);
    expect(seen).toMatchObject([{ content: { attachment: { id: "attachment", r2Key: "client/attachment", platformRef: undefined } } }]);
  });
});
