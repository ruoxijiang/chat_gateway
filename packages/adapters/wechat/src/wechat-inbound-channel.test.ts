import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { WechatInboundChannel } from "./wechat-inbound-channel.js";

describe("WechatInboundChannel", () => {
  it("delivers a bounded getupdates cycle through registered inbound handlers", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, get_updates_buf: "next", msgs: [{ message_id: 1, from_user_id: "owner", to_user_id: "bot", message_state: 2, item_list: [{ type: 1, text_item: { text: "hello" } }] }] }) } as unknown as IlinkTransport;
    const channel = new WechatInboundChannel({ transport, getAllowFrom: () => new Set(["owner"]), onUnauthorizedDrop: vi.fn(), now: () => 1 });
    const seen: string[] = [];
    channel.onInboundMessage((message) => seen.push(message.content.type === "text" ? message.content.text : ""));

    await expect(channel.pollOnce(null)).resolves.toEqual({ cursor: "next", delivered: 1 });
    expect(seen).toEqual(["hello"]);
    expect(transport.getUpdates).toHaveBeenCalledTimes(1);
  });
});
