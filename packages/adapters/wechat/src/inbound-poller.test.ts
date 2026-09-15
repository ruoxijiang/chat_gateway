import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { SafeLogger } from "@chat-gateway/core/redact";
import { IlinkPollError, pollInboundOnce } from "./inbound-poller.js";
import { loadFixture } from "./test-fixtures.js";

describe("pollInboundOnce", () => {
  it("delivers only allowed stable messages and persists the returned cursor", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, get_updates_buf: "next-secret-cursor", longpolling_timeout_ms: 35_000, msgs: [
      { message_id: 1, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: "allowed" } }] },
      { message_id: 2, from_user_id: "stranger", to_user_id: "bot", message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: "dropped" } }] },
      { message_id: 3, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 1, item_list: [{ type: 1, text_item: { text: "generating" } }] },
    ] }) } as unknown as IlinkTransport;
    const delivered: string[] = [];
    const dropped: string[] = [];
    const result = await pollInboundOnce(null, { transport, allowFrom: new Set(["owner"]), onInboundMessage: (message) => { delivered.push(message.content.type === "text" ? message.content.text : ""); }, onUnauthorizedDrop: (from) => { dropped.push(from); }, now: () => 5 });

    expect(result).toEqual({ cursor: "next-secret-cursor", delivered: 1, longPollingTimeoutMs: 35_000 });
    expect(delivered).toEqual(["allowed"]);
    expect(dropped).toEqual(["stranger"]);
    expect(transport.getUpdates).toHaveBeenCalledWith("");
  });
  it("does not erase an established cursor on a quiet response", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, msgs: [] }) } as unknown as IlinkTransport;
    expect(await pollInboundOnce("known", { transport, allowFrom: new Set(), onInboundMessage: () => undefined, onUnauthorizedDrop: () => undefined })).toMatchObject({ cursor: "known", delivered: 0 });
  });
  it("rejects protocol failures so the DO records a failed cycle and handles reauth", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: -1, errcode: -14 }) } as unknown as IlinkTransport;
    await expect(pollInboundOnce(null, { transport, allowFrom: new Set(), onInboundMessage: () => undefined, onUnauthorizedDrop: () => undefined })).rejects.toEqual(new IlinkPollError(-1, -14));
  });
  it("accepts an explicit errcode: 0 success response", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, errcode: 0, msgs: [] }) } as unknown as IlinkTransport;
    await expect(pollInboundOnce(null, { transport, allowFrom: new Set(), onInboundMessage: () => undefined, onUnauthorizedDrop: () => undefined })).resolves.toMatchObject({ delivered: 0 });
  });
  it("replays S0.2's live getupdates fixture, including its success response without ret", async () => {
    const fixture = loadFixture("11-getupdates-1786973765116.json");
    const body = fixture.response.body as { msgs: Array<{ from_user_id: string }>; get_updates_buf: string };
    const transport = { getUpdates: vi.fn().mockResolvedValue(body) } as unknown as IlinkTransport;
    const received: string[] = [];
    const result = await pollInboundOnce("", { transport, allowFrom: new Set([body.msgs[0]!.from_user_id]), onInboundMessage: (message) => { received.push(message.externalId!); }, onUnauthorizedDrop: () => undefined, now: () => 5 });
    expect(result.cursor).toBe(body.get_updates_buf);
    expect(result.delivered).toBe(1);
    expect(received).toHaveLength(1);
  });

  it("logs only safe structure when an inbound media descriptor is incomplete", async () => {
    const logger = vi.spyOn(SafeLogger, "warn").mockImplementation(() => undefined);
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, msgs: [{
      message_id: 1, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2,
      item_list: [{ type: 2, image_item: { media: { full_url: "https://cdn.example/secret" } } }],
    }] }) } as unknown as IlinkTransport;
    await pollInboundOnce(null, { transport, allowFrom: new Set(["owner"]), onInboundMessage: () => undefined, onUnauthorizedDrop: () => undefined });
    expect(logger).toHaveBeenCalledWith("WeChat inbound media omitted incomplete CDN descriptor", {
      itemType: 2, hasMedia: true, hasMediaAesKey: false, hasMediaUrl: true, hasMediaEncryptedQuery: false,
    });
  });

  it("skips malformed file media and persists the cursor for the later message", async () => {
    const transport = { getUpdates: vi.fn().mockResolvedValue({ ret: 0, get_updates_buf: "next", msgs: [
      { message_id: 1, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2, item_list: [{ type: 4, file_item: { media: { encrypt_query_param: "", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=", full_url: "" } } }] },
      { message_id: 2, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: "later" } }] },
    ] }) } as unknown as IlinkTransport;
    const received: string[] = [];
    await expect(pollInboundOnce(null, { transport, allowFrom: new Set(["owner"]), onInboundMessage: (message) => { received.push(message.externalId!); }, onUnauthorizedDrop: () => undefined, now: () => 5 }))
      .resolves.toMatchObject({ cursor: "next", delivered: 1 });
    expect(received).toEqual(["2"]);
  });
});
