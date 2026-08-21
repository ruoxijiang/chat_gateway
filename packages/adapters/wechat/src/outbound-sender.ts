/** T5.4's reply-only send bridge. A conversation is eligible only after the
 * inbound path has observed and retained its context token. */
import type { CDNMedia, IlinkTransport, WeixinMessageItem } from "@chat-gateway/contracts/adapter-wechat-transport";

export interface ReplyContext {
  conversationExternalId: string;
  contextToken: string | null;
}

export class UnobservedConversationError extends Error {
  constructor() { super("cannot send a WeChat message to a conversation with no observed context_token"); }
}

export interface WechatOutboundSenderOptions {
  transport: IlinkTransport;
  now?: () => number;
}

/** T5.5 supplies the encrypted CDNMedia. T5.4 owns the reply envelope and
 * the rule that media and its caption are two independently-idempotent sends. */
export interface FileReply {
  media: CDNMedia;
  fileName: string;
  plaintextLength: number;
  caption?: string;
  /** A caption is another gateway Message, so its wire client_id must be
   * that second message's own idempotency key, never a hidden suffix. */
  captionIdempotencyKey?: string;
}

export class WechatOutboundSender {
  constructor(private readonly options: WechatOutboundSenderOptions) {}

  async sendText(context: ReplyContext, text: string, idempotencyKey: string): Promise<{ externalId?: string; sentAt: number }> {
    return this.sendOne(context, { type: 1, text_item: { text } }, idempotencyKey);
  }

  async sendFile(context: ReplyContext, file: FileReply, idempotencyKey: string): Promise<Array<{ externalId?: string; sentAt: number }>> {
    if (file.caption && !file.captionIdempotencyKey) {
      throw new Error("a media caption requires its own gateway idempotency key");
    }
    const receipts = [await this.sendOne(context, {
      type: 4,
      file_item: { media: file.media, file_name: file.fileName, len: String(file.plaintextLength) },
    }, idempotencyKey)];
    if (file.caption) receipts.push(await this.sendText(context, file.caption, file.captionIdempotencyKey!));
    return receipts;
  }

  private async sendOne(context: ReplyContext, item: WeixinMessageItem, idempotencyKey: string): Promise<{ externalId?: string; sentAt: number }> {
    if (!context.contextToken) throw new UnobservedConversationError();
    const response = await this.options.transport.sendMessage({
      from_user_id: "",
      to_user_id: context.conversationExternalId,
      client_id: idempotencyKey,
      message_type: 2,
      message_state: 2,
      context_token: context.contextToken,
      // One item per send request: preserves precise retry/idempotency.
      item_list: [item],
    });
    if (response.ret !== undefined && response.ret !== 0) throw new Error(`iLink sendmessage failed: ret=${response.ret}`);
    return { externalId: response.message_id === undefined ? undefined : String(response.message_id), sentAt: (this.options.now ?? Date.now)() };
  }
}
