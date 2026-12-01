import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { WechatAdapter } from "./wechat-adapter.js";

function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
}

function makeTransport() {
  return {
    notifyStart: vi.fn().mockResolvedValue(undefined),
    notifyStop: vi.fn().mockResolvedValue(undefined),
    restoreStoredCredentials: vi.fn(),
    getConfig: vi.fn().mockResolvedValue({ ret: 0, typing_ticket: "ticket" }),
    sendTyping: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue({ message_id: 7 }),
    getUploadUrl: vi.fn().mockResolvedValue({ upload_full_url: "https://cdn.example/upload" }),
    uploadToCdn: vi.fn().mockImplementation(async (_url, body: ReadableStream) => {
      const reader = body.getReader(); while (!(await reader.read()).done) { /* drain */ }
      return { encryptedQueryParam: "query" };
    }),
    getUpdates: vi.fn().mockResolvedValue({ ret: 0, msgs: [] }),
  } as unknown as IlinkTransport;
}

function makeAdapter(transport = makeTransport()) {
  return new WechatAdapter({
    clientId: "client",
    transport,
    inbound: { getAllowFrom: () => new Set(["owner"]), onUnauthorizedDrop: () => undefined, persistCursor: async () => undefined },
    cache: { listConversations: async () => [], listContacts: async () => [] },
    now: () => 7,
    inboundMedia: { bucket: { get: async () => ({ body: streamOf("hello") }) } as unknown as R2Bucket },
  });
}

describe("WechatAdapter", () => {
  it("owns the real lifecycle and typing transport calls", async () => {
    const transport = makeTransport();
    const adapter = makeAdapter(transport);
    await expect(adapter.connect({ ciphertext: new Uint8Array(), keyId: "v1" })).resolves.toEqual({ state: "connected", updatedAt: 7 });
    const target = { conversationExternalId: "group", conversationType: "group" as const, replyToUserExternalId: "bot-user", contextToken: "ctx" };
    await adapter.setTyping(target, true);
    await adapter.setTyping(target, false);
    await adapter.disconnect();
    expect(transport.notifyStart).toHaveBeenCalledTimes(1);
    expect(transport.getConfig).toHaveBeenCalledWith("bot-user", "ctx");
    expect(transport.sendTyping).toHaveBeenNthCalledWith(1, "bot-user", "ticket", 1);
    expect(transport.sendTyping).toHaveBeenNthCalledWith(2, "bot-user", "ticket", 2);
    expect(transport.notifyStop).toHaveBeenCalledTimes(1);
  });

  it("does not report a persistent disconnect for an idle/shutdown transport stop", async () => {
    const adapter = makeAdapter();
    const states: string[] = [];
    adapter.onStatusChange((status) => { states.push(status.state); });
    await adapter.connect({ ciphertext: new Uint8Array(), keyId: "v1" });
    await adapter.disconnect();
    expect(states).toEqual(["connected"]);
  });

  it("reactivates notifications after a stop request times out", async () => {
    const transport = makeTransport();
    (transport.notifyStop as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("stop timed out"));
    const adapter = makeAdapter(transport);

    await adapter.connect({ ciphertext: new Uint8Array(), keyId: "v1" });
    await expect(adapter.disconnect()).rejects.toThrow("stop timed out");
    await adapter.connect({ ciphertext: new Uint8Array(), keyId: "v1" });

    expect(transport.notifyStart).toHaveBeenCalledTimes(2);
  });

  it("retries notification activation on the next poll instead of failing a confirmed credential", async () => {
    const transport = makeTransport();
    (transport.notifyStart as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error("temporary notify outage"))
      .mockResolvedValueOnce(undefined);
    const adapter = makeAdapter(transport);

    await expect(adapter.pollOnce(null)).rejects.toThrow("temporary notify outage");
    await expect(adapter.pollOnce(null)).resolves.toMatchObject({ cursor: null, delivered: 0 });
    expect(transport.notifyStart).toHaveBeenCalledTimes(2);
    expect(transport.getUpdates).toHaveBeenCalledOnce();
  });

  it("refreshes the visible WeChat presence without starting another poll", async () => {
    const transport = makeTransport();
    const adapter = makeAdapter(transport);
    await adapter.connect({ ciphertext: new Uint8Array(), keyId: "v1" });
    await adapter.refreshPresence();
    expect(transport.notifyStart).toHaveBeenCalledTimes(2);
    expect(transport.getUpdates).not.toHaveBeenCalled();
  });

  it("injects the staging R2 write fault before an inbound object is persisted", async () => {
    const transport = makeTransport();
    (transport.getUpdates as ReturnType<typeof vi.fn>).mockResolvedValue({
      ret: 0,
      msgs: [{
        message_id: 1,
        from_user_id: "owner",
        to_user_id: "bot",
        message_type: 1,
        message_state: 2,
        item_list: [{
          type: 2,
          image_item: { media: {
            encrypt_query_param: "query",
            aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=",
            encrypt_type: 1,
            full_url: "https://cdn.example/download",
          } },
        }],
      }],
    });
    const put = vi.fn();
    const adapter = new WechatAdapter({
      clientId: "client",
      transport,
      inbound: { getAllowFrom: () => new Set(["owner"]), onUnauthorizedDrop: () => undefined, persistCursor: async () => undefined },
      inboundMedia: { bucket: { put } as unknown as R2Bucket, injectWriteFailureOnce: true },
      cache: { listConversations: async () => [], listContacts: async () => [] },
    });

    await expect(adapter.pollOnce(null)).rejects.toThrow("T12.4 injected R2 inbound-media write failure");
    expect(put).not.toHaveBeenCalled();
  });

  it("uses the injected durable cache for roster reads without touching iLink", async () => {
    const transport = makeTransport();
    const conversations = [{ externalId: "conversation", type: "direct" as const, participantExternalIds: ["owner"] }];
    const contacts = [{ externalId: "owner", displayName: "Owner" }];
    const adapter = new WechatAdapter({
      clientId: "client",
      transport,
      inbound: { getAllowFrom: () => new Set(["owner"]), onUnauthorizedDrop: () => undefined, persistCursor: async () => undefined },
      cache: { listConversations: async () => conversations, listContacts: async () => contacts },
    });
    await expect(adapter.listConversations()).resolves.toEqual(conversations);
    await expect(adapter.listContacts("conversation")).resolves.toEqual(contacts);
    await expect(adapter.fetchHistory("conversation")).resolves.toEqual([]);
    expect(transport.getUpdates).not.toHaveBeenCalled();
    expect(transport.getConfig).not.toHaveBeenCalled();
    expect(transport.sendMessage).not.toHaveBeenCalled();
  });

  it("prepares recipient-bound media then sends its real CDN reference", async () => {
    const transport = makeTransport();
    const adapter = makeAdapter(transport);
    const target = { conversationExternalId: "bot-user", conversationType: "direct" as const, replyToUserExternalId: "bot-user", contextToken: "ctx" };
    const prepared = await adapter.prepareAttachment(target, { id: "20e0526e-3260-462b-9d6a-074f5dff1d87", contentType: "text/plain", sizeBytes: 5, r2Key: "client/attachment", fileName: "project-plan.txt" }, streamOf("hello"));
    await adapter.sendMessage(target, { type: "file", attachment: prepared }, "idem");
    expect(transport.getUploadUrl).toHaveBeenCalledWith(expect.objectContaining({ to_user_id: "bot-user", filekey: "20e0526e3260462b9d6a074f5dff1d87" }));
    expect(transport.uploadToCdn).toHaveBeenCalledTimes(1);
    expect(transport.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ item_list: [expect.objectContaining({ file_item: expect.objectContaining({ file_name: "project-plan.txt", media: expect.objectContaining({ encrypt_query_param: "query" }) }) })] }));
  });
});
