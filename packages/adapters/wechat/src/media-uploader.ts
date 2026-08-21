import type { CDNMedia, IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { encryptWechatMedia, makeCdnMedia, type EncryptedWechatMedia } from "./media-crypto.js";

export interface UploadedWechatMedia {
  media: CDNMedia;
  encrypted: EncryptedWechatMedia;
}

function mediaTypeForMime(mime: string): 1 | 2 | 3 | 4 {
  if (mime.startsWith("image/")) return 1;
  if (mime.startsWith("video/")) return 2;
  if (mime === "audio/silk") return 4;
  return 3;
}

/** Complete `getuploadurl` → AES-ECB → CDN POST flow. `fileKey` must be
 * stable for a retry of the same gateway attachment. */
export async function uploadWechatMedia(
  transport: IlinkTransport,
  args: { toUserId: string; plaintext: Uint8Array; mime: string; fileKey: string; aesKeyHex?: string },
): Promise<UploadedWechatMedia> {
  if (!args.fileKey) throw new Error("a stable fileKey is required for WeChat media upload");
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
  if (!upload.upload_full_url) throw new Error("iLink getuploadurl response omitted upload_full_url");
  const uploaded = await transport.uploadToCdn(upload.upload_full_url, encrypted.ciphertext);
  return { media: makeCdnMedia(uploaded.encryptedQueryParam, encrypted.aesKeyHex), encrypted };
}
