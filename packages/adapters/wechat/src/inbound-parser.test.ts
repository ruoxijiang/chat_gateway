import { describe, expect, it } from "vitest";
import type { WeixinInboundMessage, WeixinMessageItem } from "@chat-gateway/contracts/adapter-wechat-transport";
import { parseInboundMessage } from "./inbound-parser.js";

const base = { message_id: 42, from_user_id: "sender", to_user_id: "bot", message_type: 1, message_state: 2, context_token: "context", item_list: [{ type: 1 as const, text_item: { text: "hello" } }] } satisfies WeixinInboundMessage;

describe("parseInboundMessage", () => {
  it("parses stable direct and group text messages with the reply context", () => {
    expect(parseInboundMessage(base, 10)).toEqual({ kind: "message", message: { conversationExternalId: "bot", conversationType: "direct", replyToUserExternalId: "bot", fromContactExternalId: "sender", content: { type: "text", text: "hello" }, externalId: "42", contextToken: "context", receivedAt: 10 } });
    expect(parseInboundMessage({ ...base, group_id: "group-1" }, 10)).toMatchObject({ kind: "message", message: { conversationExternalId: "group-1", conversationType: "group", replyToUserExternalId: "bot" } });
  });
  it("defers generating output and ignores TOOL_CALL or non-text items", () => {
    expect(parseInboundMessage({ ...base, message_state: 1 }, 10)).toEqual({ kind: "ignored", reason: "generating" });
    expect(parseInboundMessage({ ...base, item_list: [{ type: 99 } as unknown as WeixinMessageItem] }, 10)).toEqual({ kind: "ignored", reason: "tool_call" });
    expect(parseInboundMessage({ ...base, item_list: [{ type: 2 as const }] }, 10)).toEqual({ kind: "ignored", reason: "unsupported_content" });
    expect(parseInboundMessage({ ...base, message_type: 2 }, 10)).toEqual({ kind: "ignored", reason: "not_user" });
    expect(parseInboundMessage({ ...base, message_type: undefined }, 10)).toEqual({ kind: "ignored", reason: "not_user" });
  });
});
