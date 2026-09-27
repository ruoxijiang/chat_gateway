/** T5.4's reply-only send bridge. A conversation is eligible only after the
 * inbound path has observed and retained its context token. */
import { PlatformSendRejectedError, type ReplyTarget } from "@chat-gateway/contracts/adapter";
import type { CDNMedia, IlinkTransport, WeixinMessageItem } from "@chat-gateway/contracts/adapter-wechat-transport";
import { redactString } from "@chat-gateway/core/redact";
import { aesEcbPaddedSize } from "./media-crypto.js";

export class UnobservedConversationError extends Error {
  constructor() { super("cannot send a WeChat message to a conversation with no observed context_token"); }
}

export interface WechatOutboundSenderOptions {
  transport: IlinkTransport;
  now?: () => number;
}

/** T5.5 supplies the encrypted CDNMedia. */
export interface FileReply {
  media: CDNMedia;
  fileName: string;
  plaintextLength: number;
  contentType: string;
  caption?: string;
}

export class WechatOutboundSender {
  constructor(private readonly options: WechatOutboundSenderOptions) {}

  async sendText(target: ReplyTarget, text: string, idempotencyKey: string): Promise<{ externalId?: string; sentAt: number }> {
    return this.sendOne(target, { type: 1, text_item: { text } }, idempotencyKey);
  }

  async sendFile(target: ReplyTarget, file: FileReply, idempotencyKey: string): Promise<Array<{ externalId?: string; sentAt: number }>> {
    const item: WeixinMessageItem = file.contentType.startsWith("image/")
      ? { type: 2, image_item: { media: file.media, mid_size: aesEcbPaddedSize(file.plaintextLength) } }
      : { type: 4, file_item: { media: file.media, file_name: file.fileName, len: String(file.plaintextLength) } };
    const receipts = [await this.sendOne(target, item, idempotencyKey)];
    // A single gateway message owns this compound send, so there is no
    // independently persisted second gateway idempotency key. Deriving the
    // companion wire key makes a retry stable without pretending caption is
    // another API-level Message.
    if (file.caption) receipts.push(await this.sendText(target, file.caption, `${idempotencyKey}:caption`));
    return receipts;
  }

  private async sendOne(target: ReplyTarget, item: WeixinMessageItem, idempotencyKey: string): Promise<{ externalId?: string; sentAt: number }> {
    if (!target.contextToken || !target.replyToUserExternalId) throw new UnobservedConversationError();
    if (!idempotencyKey) throw new Error("a WeChat wire client_id is required for every send");
    const response = await this.options.transport.sendMessage({
      from_user_id: "",
      to_user_id: target.replyToUserExternalId,
      ...(target.conversationType === "group" ? { group_id: target.conversationExternalId } : {}),
      client_id: idempotencyKey,
      message_type: 2,
      message_state: 2,
      context_token: target.contextToken,
      // One item per send request: preserves precise retry/idempotency.
      item_list: [item],
    });
    if (response.ret !== undefined && response.ret !== 0) {
      // `errmsg` is the provider's only explanation of an ambiguous ret such
      // as -2. Keep a bounded, redacted copy in the retry/DLQ diagnostic;
      // never place the untrusted raw response on an error/logging path.
      const explanation = typeof response.errmsg === "string"
        ? redactString(response.errmsg)
          .replace(/\b(context_token|bot_token|access_token|refresh_token|authorization|secret|aes_?key|encrypt_query_param)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
          .replace(/[\r\n\t]/g, " ").slice(0, 256)
        : "";
      const reasonHint = typeof response.errmsg === "string" && /\brate[ -]?limit(?:ed|ing)?\b/i.test(response.errmsg)
        ? "; reason_hint=rate_limited" : "";
      throw new PlatformSendRejectedError(
        `iLink sendmessage failed: ret=${response.ret}${explanation ? `; errmsg=${explanation}` : ""}`,
        `iLink sendmessage failed: ret=${response.ret}${reasonHint}`,
      );
    }
    return { externalId: response.message_id === undefined ? undefined : String(response.message_id), sentAt: (this.options.now ?? Date.now)() };
  }
}
