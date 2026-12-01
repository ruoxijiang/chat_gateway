/** The complete WeChat PlatformAdapter. It remains constructible entirely
 * from injected persistence/transport seams; the API composition root wires
 * those seams once all Phase-5 behavior is present. */
import type {
  AttachmentRef,
  BeginPairingOptions,
  ClientStatus,
  Contact,
  Conversation,
  EncryptedBlob,
  InboundMessage,
  MessageReceipt,
  OutboundContent,
  PairingSession,
  PlatformAdapter,
  PollCycleResult,
  ReplyTarget,
  StoredAdapterCredentials,
} from "@chat-gateway/contracts/adapter";
import type { CDNMedia, IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { InboundMediaTooLargeError } from "@chat-gateway/contracts/adapter-wechat-transport";
import { MAX_WECHAT_MEDIA_BYTES } from "./media-crypto.js";
import { MEDIA_LIMIT_LABEL } from "@chat-gateway/contracts/media";
import { WechatInboundChannel, type WechatInboundChannelOptions } from "./wechat-inbound-channel.js";
import { persistInboundWechatMedia } from "./inbound-media.js";
import { WechatMediaPreparer } from "./media-preparer.js";
import type { WechatMediaReference } from "./media-uploader.js";
import { WechatOutboundSender } from "./outbound-sender.js";
import { WechatPairingSession, type WechatPairingSessionOptions } from "./wechat-pairing-session.js";

type PairingOptions = Omit<WechatPairingSessionOptions, "transport">;

/** Durable gateway-cache reads are injected by the composition root. The
 * adapter never queries iLink for these capabilities: WeChat has no roster
 * nor historical-backfill endpoint, while D1 is the cache populated by
 * observed inbound messages. */
export interface WechatCacheReader {
  listConversations(): Promise<Conversation[]>;
  listContacts(conversationExternalId: string): Promise<Contact[]>;
}

export interface WechatAdapterOptions {
  clientId: string;
  transport: IlinkTransport;
  inbound: Omit<WechatInboundChannelOptions, "transport" | "persistInboundAttachment">;
  pairing?: PairingOptions;
  inboundMedia?: { bucket: R2Bucket; injectWriteFailureOnce?: boolean };
  cache: WechatCacheReader;
  /** Non-secret per-deployment origin used only when iLink returns an opaque
   * `upload_param` rather than a complete CDN URL. */
  cdnBaseUrl?: string;
  now?: () => number;
}

function isCdnMedia(value: unknown): value is CDNMedia {
  if (!value || typeof value !== "object") return false;
  const media = value as Partial<CDNMedia>;
  return typeof media.encrypt_query_param === "string" && typeof media.aes_key === "string" && media.encrypt_type === 1;
}

function parseMediaReference(value: string | undefined): WechatMediaReference {
  if (!value) throw new Error("outbound WeChat attachment has no prepared CDN reference");
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object") throw new Error("invalid prepared WeChat media reference");
  const reference = parsed as Partial<WechatMediaReference>;
  if (!reference.fileKey || !isCdnMedia(reference.media)) throw new Error("invalid prepared WeChat media reference");
  return { fileKey: reference.fileKey, media: reference.media };
}

async function consumeAtMost(bytes: ReadableStream, maximum: number): Promise<number> {
  const reader = bytes.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return size;
      size += value?.byteLength ?? 0;
      if (size > maximum) throw new Error(`outbound WeChat media exceeds the ${MEDIA_LIMIT_LABEL} hard limit`);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class WechatAdapter implements PlatformAdapter {
  readonly platform = "wechat" as const;
  readonly capabilities = { roster: false, history: false, typing: true };
  private readonly channel: WechatInboundChannel;
  private readonly sender: WechatOutboundSender;
  private readonly mediaPreparer: WechatMediaPreparer;
  private readonly statusHandlers = new Set<(status: ClientStatus) => void>();
  private readonly typingTickets = new Map<string, string>();
  private readonly allowFrom = new Set<string>();
  private notificationsStarted = false;
  private pendingInboundMediaWriteFailure: boolean;

  constructor(private readonly options: WechatAdapterOptions) {
    this.sender = new WechatOutboundSender({ transport: options.transport, now: options.now });
    this.mediaPreparer = new WechatMediaPreparer(options.transport, options.cdnBaseUrl, options.inboundMedia?.bucket);
    for (const value of options.inbound.getAllowFrom()) this.allowFrom.add(value);
    this.pendingInboundMediaWriteFailure = options.inboundMedia?.injectWriteFailureOnce ?? false;
    this.channel = new WechatInboundChannel({
      ...options.inbound,
      transport: options.transport,
      getAllowFrom: () => this.allowFrom,
      persistInboundAttachment: async (message) => {
        try { return await this.persistInboundAttachment(message); } catch (error) {
          if (!(error instanceof InboundMediaTooLargeError) || message.content.type === "text") throw error;
          return {
            ...message,
            content: { type: "text", text: `[WeChat ${message.content.type} attachment rejected: exceeds the ${MEDIA_LIMIT_LABEL} limit.]` },
            rejectedMedia: { reason: "media_too_large", originalType: message.content.type },
          };
        }
      },
    });
  }

  async connect(_credentials: EncryptedBlob): Promise<ClientStatus> {
    await this.ensureNotificationsStarted();
    const status = { state: "connected" as const, updatedAt: (this.options.now ?? Date.now)() };
    this.emitStatus(status);
    return status;
  }

  async restoreStoredCredentials(credentials: StoredAdapterCredentials): Promise<void> {
    if (!this.options.transport.restoreStoredCredentials) {
      throw new Error("WeChat transport cannot restore stored credentials");
    }
    this.options.transport.restoreStoredCredentials({
      baseUrl: credentials.baseUrl ?? "https://ilinkai.weixin.qq.com",
      botToken: credentials.secret,
    });
    this.allowFrom.clear();
    for (const value of credentials.allowFrom ?? []) this.allowFrom.add(value);
  }

  async disconnect(): Promise<void> {
    try {
      await this.options.transport.notifyStop();
    } finally {
      // A network failure can arrive after iLink processed the stop. The
      // caller may retry connection with this instance, so never preserve a
      // stale local activation marker across a failed stop request.
      this.notificationsStarted = false;
    }
  }

  async beginPairing(_opts?: BeginPairingOptions): Promise<PairingSession> {
    if (!this.options.pairing) throw new Error("WeChat pairing persistence is not configured");
    // A re-pair replaces the bot token. Its first subsequent poll must issue
    // notifyStart for the replacement session even if the former token had
    // already activated notifications in this adapter instance.
    this.notificationsStarted = false;
    return new WechatPairingSession({
      ...this.options.pairing,
      transport: this.options.transport,
      confirmedPersistence: {
        ...this.options.pairing.confirmedPersistence,
        saveConfirmed: async (input) => {
          this.allowFrom.clear();
          for (const value of input.allowFrom) this.allowFrom.add(value);
          await this.options.pairing!.confirmedPersistence.saveConfirmed(input);
        },
      },
    });
  }

  listConversations(): Promise<Conversation[]> { return this.options.cache.listConversations(); }
  listContacts(conversationId: string): Promise<Contact[]> { return this.options.cache.listContacts(conversationId); }
  fetchHistory(_conversationId: string, _cursor?: string): Promise<InboundMessage[]> { return Promise.resolve([]); }

  async sendMessage(target: ReplyTarget, content: OutboundContent, idempotencyKey: string): Promise<MessageReceipt> {
    if (content.type === "text") return this.sender.sendText(target, content.text, idempotencyKey);
    const reference = parseMediaReference(content.attachment.platformRef);
    const receipts = await this.sender.sendFile(target, {
      media: reference.media,
      // The R2/WeChat stable key remains the retry identity. A user supplied
      // display filename is independent metadata and belongs only on the
      // platform-visible file item.
      fileName: content.attachment.fileName ?? reference.fileKey,
      plaintextLength: content.attachment.sizeBytes,
      contentType: content.attachment.contentType,
      caption: content.caption,
    }, idempotencyKey);
    return receipts[0]!;
  }

  async uploadMedia(bytes: ReadableStream, mime: string, _attachmentId?: string): Promise<AttachmentRef> {
    // Generic intake has no reply target. It validates the bounded upload;
    // recipient-bound CDN work occurs in prepareAttachment immediately before
    // send, after the API worker has durably placed bytes in R2.
    return { contentType: mime, sizeBytes: await consumeAtMost(bytes, MAX_WECHAT_MEDIA_BYTES) };
  }

  prepareAttachment(target: ReplyTarget, attachment: AttachmentRef, bytes: ReadableStream): Promise<AttachmentRef> {
    return this.mediaPreparer.prepare(target, attachment, bytes);
  }

  async setTyping(target: ReplyTarget, on: boolean): Promise<void> {
    const ilinkUserId = target.replyToUserExternalId;
    if (!ilinkUserId) throw new Error("cannot type without an observed WeChat reply target");
    let ticket = this.typingTickets.get(ilinkUserId);
    if (!ticket) {
      const config = await this.options.transport.getConfig(ilinkUserId, target.contextToken);
      if (config.ret !== 0 || !config.typing_ticket) throw new Error("iLink getconfig did not return a typing ticket");
      ticket = config.typing_ticket;
      this.typingTickets.set(ilinkUserId, ticket);
    }
    await this.options.transport.sendTyping(ilinkUserId, ticket, on ? 1 : 2);
  }

  onInboundMessage(handler: (msg: InboundMessage) => void | Promise<void>): void {
    this.channel.onInboundMessage(handler);
  }

  onStatusChange(handler: (status: ClientStatus) => void): void {
    this.statusHandlers.add(handler);
  }

  async pollOnce(cursor: string | null): Promise<PollCycleResult> {
    // A freshly confirmed pairing has persisted credentials but has not gone
    // through connect(). Activate just before its first poll. If this call is
    // transiently unavailable, the alarm loop records a normal retryable
    // poll failure; it never rolls the confirmed binding back to `failed`.
    await this.ensureNotificationsStarted();
    return this.channel.pollOnce(cursor);
  }

  /** Refreshes WeChat's chat-header presence independently of long polling.
   * iLink lets the visible connected state decay after a few quiet minutes,
   * so the owning DO invokes this between idle `getupdates` cycles. */
  async refreshPresence(): Promise<void> {
    await this.options.transport.notifyStart();
    this.notificationsStarted = true;
  }

  private async ensureNotificationsStarted(): Promise<void> {
    if (this.notificationsStarted) return;
    await this.options.transport.notifyStart();
    this.notificationsStarted = true;
  }

  private emitStatus(status: ClientStatus): void {
    for (const handler of this.statusHandlers) handler(status);
  }

  private async persistInboundAttachment(message: InboundMessage): Promise<InboundMessage> {
    if (message.content.type === "text" || !message.content.attachment.platformRef) return message;
    // iLink file_item.len is plaintext size. Reject a known oversized file
    // even if its CDN URL has since expired; image/video sizes need not have
    // the same meaning and remain protected by the bounded encrypted read.
    if (message.content.type === "file" && message.content.attachment.sizeBytes > MAX_WECHAT_MEDIA_BYTES) {
      throw new InboundMediaTooLargeError();
    }
    if (!this.options.inboundMedia) throw new Error("WeChat inbound media storage is not configured");
    const raw: unknown = JSON.parse(message.content.attachment.platformRef);
    const media = raw && typeof raw === "object" ? (raw as { media?: unknown }).media : undefined;
    if (!isCdnMedia(media) || !media.full_url) throw new Error("invalid inbound WeChat media reference");
    if (this.pendingInboundMediaWriteFailure) {
      this.pendingInboundMediaWriteFailure = false;
      throw new Error("T12.4 injected R2 inbound-media write failure");
    }
    const attachmentId = crypto.randomUUID();
    const stored = await persistInboundWechatMedia(this.options.transport, media, {
      bucket: this.options.inboundMedia.bucket,
      clientId: this.options.clientId,
      attachmentId,
      contentType: message.content.attachment.contentType,
    });
    return {
      ...message,
      content: {
        ...message.content,
        attachment: {
          id: attachmentId,
          contentType: message.content.attachment.contentType,
          sizeBytes: stored.sizeBytes,
          r2Key: stored.r2Key,
        },
      },
    };
  }
}
