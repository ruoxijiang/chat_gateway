import { describe, expect, it, vi } from "vitest";
import { InboundMediaTooLargeError, type IlinkTransport as Transport } from "@chat-gateway/contracts/adapter-wechat-transport";
import type { InboundMessage } from "@chat-gateway/contracts/adapter";
import { IlinkTransport } from "./ilink-transport.js";
import { WechatAdapter } from "./wechat-adapter.js";
import { encryptWechatMedia } from "./media-crypto.js";

describe("bounded inbound CDN download", () => {
  it("cancels an advertised oversized response before reading the body", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { headers: { "content-length": "33" } });
    const transport = new IlinkTransport({ appId: "test", fetchImpl: vi.fn().mockResolvedValue(response) });
    await expect(transport.downloadFromCdn("https://cdn.example/file", 32)).rejects.toBeInstanceOf(InboundMediaTooLargeError);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each([undefined, "1"])("bounds chunked/misreported content-length %s and cancels the stream", async (length) => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(16)); controller.enqueue(new Uint8Array(17)); }, cancel,
    }), { headers: length ? { "content-length": length } : {} });
    const transport = new IlinkTransport({ appId: "test", fetchImpl: vi.fn().mockResolvedValue(response) });
    await expect(transport.downloadFromCdn("https://cdn.example/file", 32)).rejects.toBeInstanceOf(InboundMediaTooLargeError);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("accepts exactly the encrypted byte boundary", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const transport = new IlinkTransport({ appId: "test", fetchImpl: vi.fn().mockResolvedValue(new Response(bytes)) });
    await expect(transport.downloadFromCdn("https://cdn.example/file", 3)).resolves.toEqual(bytes);
  });
});

function adapterWithDownload(downloadFromCdn: ReturnType<typeof vi.fn>, declaredSize = "2") {
  const transport = {
    notifyStart: vi.fn().mockResolvedValue(undefined), downloadStreamFromCdn: downloadFromCdn,
    getUpdates: vi.fn().mockResolvedValue({ ret: 0, get_updates_buf: "next", msgs: [
      { message_id: 1, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2, context_token: "private-context", item_list: [{ type: 4, file_item: { len: declaredSize, media: { encrypt_query_param: "private-query", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=", full_url: "https://cdn.example/private" } } }] },
      { message_id: 2, from_user_id: "owner", to_user_id: "bot", message_type: 1, message_state: 2, item_list: [{ type: 1, text_item: { text: "later text" } }] },
    ] }),
  } as unknown as Transport;
  const persistCursor = vi.fn().mockResolvedValue(undefined), put = vi.fn();
  const adapter = new WechatAdapter({ clientId: "client", transport,
    inbound: { getAllowFrom: () => new Set(["owner"]), onUnauthorizedDrop: vi.fn(), persistCursor },
    inboundMedia: { bucket: { put } as unknown as R2Bucket },
    cache: { listConversations: async () => [], listContacts: async () => [] },
  });
  return { adapter, persistCursor, put };
}

describe("oversized inbound messages do not poison the poll cursor", () => {
  it("rejects a known oversized file before attempting its potentially expired CDN URL", async () => {
    const download = vi.fn().mockRejectedValue(new Error("HTTP 404"));
    const { adapter, persistCursor } = adapterWithDownload(download, "52428801");
    const seen: InboundMessage[] = []; adapter.onInboundMessage(message => { seen.push(message); });
    await adapter.pollOnce("old");
    expect(seen[0]?.rejectedMedia?.reason).toBe("media_too_large");
    expect(download).not.toHaveBeenCalled(); expect(persistCursor).toHaveBeenCalledWith("next");
  });
  it("delivers an identifiable placeholder and later text before committing the cursor", async () => {
    const { adapter, persistCursor, put } = adapterWithDownload(vi.fn().mockRejectedValue(new InboundMediaTooLargeError()));
    const seen: InboundMessage[] = [];
    adapter.onInboundMessage((message) => { expect(persistCursor).not.toHaveBeenCalled(); seen.push(message); });
    await expect(adapter.pollOnce("old")).resolves.toMatchObject({ cursor: "next", delivered: 2 });
    expect(seen[0]).toMatchObject({ externalId: "1", contextToken: "private-context", rejectedMedia: { reason: "media_too_large", originalType: "file" }, content: { type: "text", text: expect.stringContaining("50 MiB") } });
    expect(JSON.stringify(seen[0]?.content)).not.toMatch(/private-query|private-key|cdn\.example/);
    expect(seen[1]?.content).toEqual({ type: "text", text: "later text" });
    expect(put).not.toHaveBeenCalled();
    expect(persistCursor).toHaveBeenCalledWith("next");
  });
  it("does not commit a cursor when the placeholder handoff fails", async () => {
    const { adapter, persistCursor } = adapterWithDownload(vi.fn().mockRejectedValue(new InboundMediaTooLargeError()));
    adapter.onInboundMessage(() => { throw new Error("queue unavailable"); });
    await expect(adapter.pollOnce("old")).rejects.toThrow("queue unavailable");
    expect(persistCursor).not.toHaveBeenCalled();
  });
  it("never converts a transient network error into a permanent skip", async () => {
    const { adapter, persistCursor } = adapterWithDownload(vi.fn().mockRejectedValue(new Error("network timeout")));
    const seen = vi.fn(); adapter.onInboundMessage(seen);
    await expect(adapter.pollOnce("old")).rejects.toThrow("network timeout");
    expect(seen).not.toHaveBeenCalled(); expect(persistCursor).not.toHaveBeenCalled();
  });
  it("preserves retry semantics for a real R2 write failure", async () => {
    const encrypted = encryptWechatMedia(new Uint8Array([1, 2]), "00112233445566778899aabbccddeeff");
    const { adapter, persistCursor, put } = adapterWithDownload(vi.fn().mockImplementation(async () => new Response(encrypted.ciphertext).body!));
    put.mockRejectedValue(new Error("R2 unavailable"));
    const seen = vi.fn(); adapter.onInboundMessage(seen);
    await expect(adapter.pollOnce("old")).rejects.toThrow("R2 unavailable");
    expect(seen).not.toHaveBeenCalled(); expect(persistCursor).not.toHaveBeenCalled();
  });
});
