import { describe, expect, it } from "vitest";
import type { WeixinInboundMessage, WeixinMessageItem } from "@chat-gateway/contracts/adapter-wechat-transport";
import { parseInboundMessage } from "./inbound-parser.js";

const base = { message_id: 42, from_user_id: "sender", to_user_id: "bot", message_type: 1, message_state: 2, context_token: "context", item_list: [{ type: 1 as const, text_item: { text: "hello" } }] } satisfies WeixinInboundMessage;

function latin1ByteString(value: string): string {
  return String.fromCharCode(...new TextEncoder().encode(value));
}

describe("parseInboundMessage", () => {
  it("parses stable direct and group text messages with the reply context", () => {
    expect(parseInboundMessage(base, 10)).toEqual({ kind: "message", message: { conversationExternalId: "sender", conversationType: "direct", replyToUserExternalId: "sender", fromContactExternalId: "sender", content: { type: "text", text: "hello" }, externalId: "42", contextToken: "context", receivedAt: 10 } });
    expect(parseInboundMessage({ ...base, group_id: "group-1" }, 10)).toMatchObject({ kind: "message", message: { conversationExternalId: "group-1", conversationType: "group", replyToUserExternalId: "bot" } });
  });

  it("keeps direct senders in distinct conversations even though they share the paired bot id", () => {
    const second = { ...base, from_user_id: "another-sender", message_id: 43 };
    expect(parseInboundMessage(base, 10)).toMatchObject({ kind: "message", message: { conversationExternalId: "sender", replyToUserExternalId: "sender" } });
    expect(parseInboundMessage(second, 11)).toMatchObject({ kind: "message", message: { conversationExternalId: "another-sender", replyToUserExternalId: "another-sender" } });
  });

  it("recovers Chinese UTF-8 text delivered by iLink as a Latin-1 byte string", () => {
    for (const source of ["给我解读一下这个报告。尤其，我听说最近的低容 MLCC 现货价格开始下跌了。", "中"]) {
      const result = parseInboundMessage({ ...base, item_list: [{ type: 1, text_item: { text: latin1ByteString(source) } }] }, 10);
      expect(result).toMatchObject({ kind: "message", message: { content: { type: "text", text: source } } });
    }
  });

  it("does not guess at ordinary, non-byte, malformed, ambiguous, or Latin-Extended text", () => {
    for (const text of ["café", "正常中文", "\u00c3", "\u00c2\u0080", latin1ByteString("Ā")]) {
      const result = parseInboundMessage({ ...base, item_list: [{ type: 1, text_item: { text } }] }, 10);
      expect(result).toMatchObject({ kind: "message", message: { content: { type: "text", text } } });
    }
  });

  it("deliberately prefers recovered Han text for the unavoidably ambiguous Latin-1 lookalike", () => {
    const result = parseInboundMessage({ ...base, item_list: [{ type: 1, text_item: { text: "ä¸­" } }] }, 10);
    expect(result).toMatchObject({ kind: "message", message: { content: { type: "text", text: "中" } } });
  });
  it("defers generating output and ignores TOOL_CALL or malformed media items", () => {
    expect(parseInboundMessage({ ...base, message_state: 1 }, 10)).toEqual({ kind: "ignored", reason: "generating" });
    expect(parseInboundMessage({ ...base, item_list: [{ type: 99 } as unknown as WeixinMessageItem] }, 10)).toEqual({ kind: "ignored", reason: "tool_call" });
    expect(parseInboundMessage({ ...base, item_list: [{ type: 2 as const }] }, 10)).toEqual({ kind: "ignored", reason: "unsupported_content", detail: "incomplete_media" });
    expect(parseInboundMessage({ ...base, item_list: [{
      type: 2,
      image_item: { media: { full_url: "https://cdn.example/partial" } },
    } as unknown as WeixinMessageItem] }, 10)).toEqual({ kind: "ignored", reason: "unsupported_content", detail: "incomplete_media" });
    expect(parseInboundMessage({ ...base, message_type: 2 }, 10)).toEqual({ kind: "ignored", reason: "not_user" });
    expect(parseInboundMessage({ ...base, message_type: undefined }, 10)).toEqual({ kind: "ignored", reason: "not_user" });
  });
  it("passes observed file CDN descriptors to the inbound persistence boundary", () => {
    const result = parseInboundMessage({ ...base, item_list: [{
      type: 4, file_item: { file_name: "note.txt", len: "12", media: { encrypt_query_param: "q", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=", encrypt_type: 1, full_url: "https://cdn.example/download" } },
    }] }, 10);
    expect(result).toMatchObject({ kind: "message", message: { content: { type: "file", attachment: { contentType: "application/octet-stream", sizeBytes: 12 } } } });
    if (result.kind !== "message" || result.message.content.type === "text") throw new Error("unreachable");
    expect(JSON.parse(result.message.content.attachment.platformRef!)).toEqual({ media: expect.objectContaining({ full_url: "https://cdn.example/download" }) });
  });

  it("accepts an inbound file without outbound-only encrypt_type", () => {
    const result = parseInboundMessage({ ...base, item_list: [{
      type: 4,
      file_item: { file_name: "report.pdf", len: "12", media: { encrypt_query_param: "query", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=", full_url: "https://cdn.example/report" } },
    } as unknown as WeixinMessageItem] }, 10);
    expect(result).toMatchObject({ kind: "message", message: { content: { type: "file", attachment: { sizeBytes: 12 } } } });
    if (result.kind !== "message" || result.message.content.type === "text") throw new Error("unreachable");
    expect(JSON.parse(result.message.content.attachment.platformRef!).media).toMatchObject({
      full_url: "https://cdn.example/report", encrypt_type: 1,
    });
  });

  it("builds a file download URL from its encrypted query when no full URL is sent", () => {
    const result = parseInboundMessage({ ...base, item_list: [{
      type: 4,
      file_item: { file_name: "report.pdf", len: "12", media: { encrypt_query_param: "query+/=", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=" } },
    } as unknown as WeixinMessageItem] }, 10);
    if (result.kind !== "message" || result.message.content.type === "text") throw new Error("unreachable");
    expect(JSON.parse(result.message.content.attachment.platformRef!).media.full_url)
      .toBe("https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=query%2B%2F%3D");
  });

  it("rejects files with missing/malformed keys or no usable download reference", () => {
    for (const media of [
      { encrypt_query_param: "query", aes_key: undefined, full_url: "https://cdn.example/report" },
      { encrypt_query_param: "query", aes_key: "not-base64", full_url: "https://cdn.example/report" },
      { encrypt_query_param: "", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=", full_url: "" },
    ]) {
      expect(parseInboundMessage({ ...base, item_list: [{
        type: 4,
        file_item: { media },
      } as unknown as WeixinMessageItem] }, 10)).toEqual({
        kind: "ignored", reason: "unsupported_content", detail: "incomplete_media",
      });
    }
  });

  it("finds a supported media item after a leading protocol-control item", () => {
    const result = parseInboundMessage({ ...base, item_list: [
      { type: 99 },
      { type: 4, file_item: { file_name: "report.pdf", len: "12", media: { encrypt_query_param: "query", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=", full_url: "https://cdn.example/report" } } },
    ] as unknown as WeixinMessageItem[] }, 10);
    expect(result).toMatchObject({ kind: "message", message: { content: { type: "file" } } });
  });

  it("continues past an incomplete media item to a later complete item of the same type", () => {
    const result = parseInboundMessage({ ...base, item_list: [
      { type: 4, file_item: { media: { full_url: "https://cdn.example/incomplete" } } },
      { type: 4, file_item: { file_name: "report.pdf", len: "12", media: { encrypt_query_param: "query", aes_key: "MDAxMTIyMzM0NDU1NjY3Nzg4OTlhYWJiY2NkZGVlZmY=", full_url: "https://cdn.example/report" } } },
    ] as unknown as WeixinMessageItem[] }, 10);
    expect(result).toMatchObject({ kind: "message", message: { content: { type: "file", attachment: { sizeBytes: 12 } } } });
  });

  it("normalizes an inbound image's top-level AES key and URL", () => {
    const result = parseInboundMessage({ ...base, item_list: [{
      type: 2,
      image_item: {
        media: { encrypt_query_param: "query" },
        aeskey: "00112233445566778899aabbccddeeff",
        url: "https://cdn.example/image",
      },
    } as unknown as WeixinMessageItem] }, 10);
    if (result.kind !== "message" || result.message.content.type === "text") throw new Error("unreachable");
    expect(JSON.parse(result.message.content.attachment.platformRef!)).toEqual({
      media: expect.objectContaining({
        encrypt_query_param: "query",
        aes_key: "ABEiM0RVZneImaq7zN3u/w==",
        full_url: "https://cdn.example/image",
      }),
    });
  });

  it("accepts a complete image URL when iLink omits its encrypted query parameter", () => {
    const result = parseInboundMessage({ ...base, item_list: [{
      type: 2,
      image_item: {
        media: {},
        aeskey: "00112233445566778899aabbccddeeff",
        url: "https://cdn.example/image",
      },
    } as unknown as WeixinMessageItem] }, 10);
    if (result.kind !== "message" || result.message.content.type === "text") throw new Error("unreachable");
    expect(JSON.parse(result.message.content.attachment.platformRef!)).toEqual({
      media: expect.objectContaining({ encrypt_query_param: "", full_url: "https://cdn.example/image" }),
    });
  });

  it("builds the documented CDN download URL when only the encrypted query is present", () => {
    const result = parseInboundMessage({ ...base, item_list: [{
      type: 2,
      image_item: {
        media: { encrypt_query_param: "query+/=" },
        aeskey: "00112233445566778899aabbccddeeff",
      },
    } as unknown as WeixinMessageItem] }, 10);
    if (result.kind !== "message" || result.message.content.type === "text") throw new Error("unreachable");
    expect(JSON.parse(result.message.content.attachment.platformRef!).media.full_url)
      .toBe("https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=query%2B%2F%3D");
  });
});
