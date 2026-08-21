import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { pollInboundOnce } from "./inbound-poller.js";

describe("pollInboundOnce", () => {
  it("delivers only allowed stable messages and persists the returned cursor", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, get_updates_buf: "next-secret-cursor", longpolling_timeout_ms: 35_000, msgs: [
      { message_id: 1, from_user_id: "owner", to_user_id: "bot", message_state: 2, item_list: [{ type: 1, text_item: { text: "allowed" } }] },
      { message_id: 2, from_user_id: "stranger", to_user_id: "bot", message_state: 2, item_list: [{ type: 1, text_item: { text: "dropped" } }] },
      { message_id: 3, from_user_id: "owner", to_user_id: "bot", message_state: 1, item_list: [{ type: 1, text_item: { text: "generating" } }] },
    ] }) } as unknown as IlinkTransport;
    const delivered: string[] = [];
    const dropped: string[] = [];
    const result = await pollInboundOnce(null, { transport, allowFrom: new Set(["owner"]), onInboundMessage: (message) => delivered.push(message.content.type === "text" ? message.content.text : ""), onUnauthorizedDrop: (from) => dropped.push(from), now: () => 5 });

    expect(result).toEqual({ cursor: "next-secret-cursor", delivered: 1, longPollingTimeoutMs: 35_000 });
    expect(delivered).toEqual(["allowed"]);
    expect(dropped).toEqual(["stranger"]);
    expect(transport.getUpdates).toHaveBeenCalledWith("");
  });
  it("does not erase an established cursor on a quiet response", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, msgs: [] }) } as unknown as IlinkTransport;
    expect(await pollInboundOnce("known", { transport, allowFrom: new Set(), onInboundMessage: () => undefined, onUnauthorizedDrop: () => undefined })).toMatchObject({ cursor: "known", delivered: 0 });
  });
});
