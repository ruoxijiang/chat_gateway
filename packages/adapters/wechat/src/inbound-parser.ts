/** T5.3's pure getupdates parser. Authorization and persistence belong to
 * the alarm/DO caller; this function only turns a stable iLink wire message
 * into the platform-neutral C1.3 inbound shape. */
import type { InboundMessage } from "@chat-gateway/contracts/adapter";
import type { WeixinInboundMessage } from "@chat-gateway/contracts/adapter-wechat-transport";

export type InboundParseResult =
  | { kind: "message"; message: InboundMessage }
  | { kind: "ignored"; reason: "generating" | "tool_call" | "unsupported_content" | "malformed" | "not_user" };

/** TOOL_CALL_* values are agent-control items, not user chat content. Their
 * numeric values were absent from S0.2's regular-message fixture, so the
 * parser identifies them structurally: known gateway media/text values are
 * the only values it can emit. */
const USER_CONTENT_TYPES = new Set([1, 2, 3, 4, 5]);

export function parseInboundMessage(raw: WeixinInboundMessage, receivedAt: number): InboundParseResult {
  if (raw.message_state === 1) return { kind: "ignored", reason: "generating" };
  // 1 = USER, 2 = BOT. Never feed the gateway's own reply back through the
  // inbound queue as though it came from a contact.
  if (raw.message_type !== 1) return { kind: "ignored", reason: "not_user" };
  if (!raw.from_user_id || !raw.to_user_id || raw.message_id === undefined || !raw.item_list?.length) {
    return { kind: "ignored", reason: "malformed" };
  }
  const item = raw.item_list[0]!;
  if (!USER_CONTENT_TYPES.has(item.type)) return { kind: "ignored", reason: "tool_call" };
  if (item.type !== 1 || !item.text_item?.text) return { kind: "ignored", reason: "unsupported_content" };
  return {
    kind: "message",
    message: {
      conversationExternalId: raw.group_id || raw.to_user_id,
      conversationType: raw.group_id ? "group" : "direct",
      replyToUserExternalId: raw.to_user_id,
      fromContactExternalId: raw.from_user_id,
      content: { type: "text", text: item.text_item.text },
      externalId: String(raw.message_id),
      contextToken: raw.context_token,
      receivedAt,
    },
  };
}
