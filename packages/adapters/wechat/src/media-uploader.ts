import type { CDNMedia, GetUploadUrlResponse, IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { encryptWechatMedia, makeCdnMedia, type EncryptedWechatMedia } from "./media-crypto.js";

export const DEFAULT_ILINK_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";

export interface UploadedWechatMedia {
  media: CDNMedia;
  encrypted: EncryptedWechatMedia;
}

/** The encrypted-at-rest attachment payload persisted by the owning DO.
 * Keeping fileKey, CDN reference, and AES material together lets an outbound
 * retry resume after a CDN success without regenerating a key or uploading a
 * duplicate object. */
export interface WechatMediaReference {
  fileKey: string;
  media: CDNMedia;
}

export function mediaTypeForMime(mime: string): 1 | 2 | 3 | 4 {
  if (mime.startsWith("image/")) return 1;
  if (mime.startsWith("video/")) return 2;
  if (mime === "audio/silk") return 4;
  return 3;
}

/** iLink's reference client uses a 16-byte random value rendered as exactly
 * 32 lowercase hex characters. Attachment UUIDs already carry 16 random
 * bytes, so removing their dashes gives a stable provider-only key without
 * changing the gateway attachment/R2 identity. */
export function wechatCdnFileKey(attachmentId: string): string {
  const key = attachmentId.replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/u.test(key)) throw new Error("WeChat CDN file key requires a UUID attachment id");
  return key;
}

export function uploadUrlFromResponse(upload: GetUploadUrlResponse, cdnBaseUrl: string, fileKey: string): string | undefined {
  const direct = upload.upload_full_url?.trim();
  if (direct) return direct;
  const uploadParam = upload.upload_param;
  if (!uploadParam || uploadParam.trim().length === 0) return undefined;
  const base = new URL(cdnBaseUrl);
  if (base.protocol !== "https:") throw new Error("iLink CDN base URL must use HTTPS");
  base.pathname = `${base.pathname.replace(/\/$/u, "")}/upload`;
  base.search = "";
  base.hash = "";
  base.searchParams.set("encrypted_query_param", uploadParam);
  base.searchParams.set("filekey", fileKey);
  return base.toString();
}

/** Retain only provider status codes in an error: URLs, response bodies, and
 * request credentials are deliberately never included in logs. */
function missingUploadUrlError(upload: GetUploadUrlResponse): Error {
  const codes = [
    typeof upload.ret === "number" ? `ret=${upload.ret}` : undefined,
    typeof upload.errcode === "number" ? `errcode=${upload.errcode}` : undefined,
  ].filter((value): value is string => value !== undefined);
  return new Error(`iLink getuploadurl response omitted upload location${codes.length > 0 ? ` (${codes.join(", ")})` : ""}`);
}

/** Complete `getuploadurl` → AES-ECB → CDN POST flow. `fileKey` must be
 * stable for a retry of the same gateway attachment. */
export async function uploadWechatMedia(
  transport: IlinkTransport,
  args: { toUserId: string; plaintext: Uint8Array; mime: string; fileKey: string; cdnBaseUrl?: string; aesKeyHex?: string; existing?: WechatMediaReference },
): Promise<UploadedWechatMedia> {
  if (!args.fileKey) throw new Error("a stable fileKey is required for WeChat media upload");
  if (args.existing) {
    if (args.existing.fileKey !== args.fileKey) throw new Error("stored WeChat media reference belongs to a different fileKey");
    // Existing references have already completed the CDN side effect. The
    // caller uses their media directly in the send envelope, so no second
    // getuploadurl/CDN POST is permitted on a queue retry.
    return {
      media: args.existing.media,
      encrypted: encryptWechatMedia(args.plaintext, Buffer.from(args.existing.media.aes_key, "base64").toString("utf8")),
    };
  }
  const encrypted = encryptWechatMedia(args.plaintext, args.aesKeyHex);
  const upload = await transport.getUploadUrl({
    filekey: args.fileKey,
    media_type: mediaTypeForMime(args.mime),
    to_user_id: args.toUserId,
    rawsize: encrypted.plaintextSize,
    rawfilemd5: encrypted.plaintextMd5,
    filesize: encrypted.ciphertext.byteLength,
    no_need_thumb: true,
    aeskey: encrypted.aesKeyHex,
  });
  const uploadUrl = uploadUrlFromResponse(upload, args.cdnBaseUrl ?? DEFAULT_ILINK_CDN_BASE_URL, args.fileKey);
  if (!uploadUrl) throw missingUploadUrlError(upload);
  const uploaded = await transport.uploadToCdn(uploadUrl, encrypted.ciphertext);
  return { media: makeCdnMedia(uploaded.encryptedQueryParam, encrypted.aesKeyHex), encrypted };
}
