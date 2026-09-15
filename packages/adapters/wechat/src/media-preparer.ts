/** Recipient-bound WeChat attachment preparation. `getuploadurl` requires
 * the reply target, so this deliberately runs from the authoritative outbound
 * path, not from the generic `/v1/media` intake endpoint. */
import type { AttachmentRef, ReplyTarget } from "@chat-gateway/contracts/adapter";
import type { CDNMedia, IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { MAX_WECHAT_MEDIA_BYTES } from "./media-crypto.js";
import { DEFAULT_ILINK_CDN_BASE_URL, uploadWechatMedia, wechatCdnFileKey, type WechatMediaReference } from "./media-uploader.js";

function isCdnMedia(value: unknown): value is CDNMedia {
  if (!value || typeof value !== "object") return false;
  const media = value as Partial<CDNMedia>;
  return typeof media.encrypt_query_param === "string"
    && typeof media.aes_key === "string"
    && media.encrypt_type === 1;
}

function parseReference(value: string): WechatMediaReference {
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object") throw new Error("invalid stored WeChat media reference");
  const reference = parsed as Partial<WechatMediaReference>;
  if (!reference.fileKey || !isCdnMedia(reference.media)) throw new Error("invalid stored WeChat media reference");
  return { fileKey: reference.fileKey, media: reference.media };
}

async function readAtMost(stream: ReadableStream, maximum: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      length += chunk.byteLength;
      if (length > maximum) throw new Error("outbound WeChat media exceeds the 10 MiB hard limit");
      parts.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export class WechatMediaPreparer {
  constructor(private readonly transport: IlinkTransport, private readonly cdnBaseUrl = DEFAULT_ILINK_CDN_BASE_URL) {}

  async prepare(target: ReplyTarget, attachment: AttachmentRef, bytes: ReadableStream): Promise<AttachmentRef> {
    if (!attachment.id) throw new Error("a persisted attachment id is required for WeChat media");
    if (!target.replyToUserExternalId) throw new Error("cannot upload WeChat media without an observed reply target");
    const existing = attachment.platformRef ? parseReference(attachment.platformRef) : undefined;
    if (existing) return { ...attachment, platformRef: JSON.stringify(existing) };

    const plaintext = await readAtMost(bytes, MAX_WECHAT_MEDIA_BYTES);
    const fileKey = wechatCdnFileKey(attachment.id);
    const uploaded = await uploadWechatMedia(this.transport, {
      toUserId: target.replyToUserExternalId,
      plaintext,
      mime: attachment.contentType,
      fileKey,
      cdnBaseUrl: this.cdnBaseUrl,
    });
    const reference: WechatMediaReference = { fileKey, media: uploaded.media };
    return { ...attachment, sizeBytes: plaintext.byteLength, platformRef: JSON.stringify(reference) };
  }
}
