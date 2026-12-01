/** Recipient-bound WeChat attachment preparation. `getuploadurl` requires
 * the reply target, so this deliberately runs from the authoritative outbound
 * path, not from the generic `/v1/media` intake endpoint. */
import type { AttachmentRef, ReplyTarget } from "@chat-gateway/contracts/adapter";
import type { CDNMedia, IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { randomBytes } from "node:crypto";
import { MediaSizeMismatchError } from "@chat-gateway/contracts/media";
import { iterableBody } from "@chat-gateway/core/media";
import { aesEcbPaddedSize, makeCdnMedia } from "./media-crypto.js";
import { hashWechatMediaStream, encryptWechatMediaStream } from "./media-stream.js";
import { DEFAULT_ILINK_CDN_BASE_URL, mediaTypeForMime, uploadUrlFromResponse, wechatCdnFileKey, type WechatMediaReference } from "./media-uploader.js";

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

export class WechatMediaPreparer {
  constructor(private readonly transport: IlinkTransport, private readonly cdnBaseUrl = DEFAULT_ILINK_CDN_BASE_URL, private readonly bucket?: Pick<R2Bucket, "get">) {}

  async prepare(target: ReplyTarget, attachment: AttachmentRef, bytes: ReadableStream): Promise<AttachmentRef> {
    let existing;
    try {
      if (!attachment.id) throw new Error("a persisted attachment id is required for WeChat media");
      if (!target.replyToUserExternalId) throw new Error("cannot upload WeChat media without an observed reply target");
      existing = attachment.platformRef ? parseReference(attachment.platformRef) : undefined;
    } catch (error) { await bytes.cancel().catch(() => undefined); throw error; }
    if (existing) { await bytes.cancel().catch(() => undefined); return { ...attachment, platformRef: JSON.stringify(existing) }; }
    if (!this.bucket || !attachment.r2Key) { await bytes.cancel().catch(() => undefined); throw new Error("Persisted media storage is required for streaming WeChat sends"); }
    const hashed = await hashWechatMediaStream(bytes);
    if (hashed.sizeBytes !== attachment.sizeBytes) throw new MediaSizeMismatchError();
    const fileKey = wechatCdnFileKey(attachment.id);
    const aesKeyHex = Buffer.from(randomBytes(16)).toString("hex");
    const upload = await this.transport.getUploadUrl({
      filekey: fileKey, media_type: mediaTypeForMime(attachment.contentType), to_user_id: target.replyToUserExternalId,
      rawsize: hashed.sizeBytes, rawfilemd5: hashed.md5, filesize: aesEcbPaddedSize(hashed.sizeBytes), no_need_thumb: true, aeskey: aesKeyHex,
    });
    const url = uploadUrlFromResponse(upload, this.cdnBaseUrl, fileKey);
    if (!url) throw new Error("iLink getuploadurl response omitted upload location");
    const object = await this.bucket.get(attachment.r2Key);
    if (!object) throw new Error("Attachment bytes are missing from R2");
    const cancellation = new AbortController();
    const encrypted = iterableBody(encryptWechatMediaStream(object.body, aesKeyHex, hashed, cancellation.signal), () => cancellation.abort());
    let uploaded;
    try { uploaded = await this.transport.uploadToCdn(url, encrypted, aesEcbPaddedSize(hashed.sizeBytes)); }
    finally { if (!encrypted.locked) await encrypted.cancel().catch(() => undefined); if (!object.body.locked) await object.body.cancel().catch(() => undefined); }
    const reference: WechatMediaReference = { fileKey, media: makeCdnMedia(uploaded.encryptedQueryParam, aesKeyHex) };
    return { ...attachment, sizeBytes: hashed.sizeBytes, platformRef: JSON.stringify(reference) };
  }
}
