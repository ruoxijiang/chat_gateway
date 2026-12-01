import type { CDNMedia, IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { InboundMediaTooLargeError } from "@chat-gateway/contracts/adapter-wechat-transport";
import { MAX_WECHAT_MEDIA_BYTES, aesEcbPaddedSize, decryptWechatMedia } from "./media-crypto.js";

/** Downloads, decrypts, then commits inbound media to the gateway's normal
 * R2 namespace. The platform's AES material never enters D1 or queue data. */
export async function persistInboundWechatMedia(
  transport: IlinkTransport,
  media: CDNMedia,
  destination: { bucket: R2Bucket; clientId: string; attachmentId: string; contentType: string },
): Promise<{ r2Key: string; sizeBytes: number }> {
  if (!media.full_url) throw new Error("inbound CDN media is missing full_url");
  const ciphertext = await transport.downloadFromCdn(media.full_url, aesEcbPaddedSize(MAX_WECHAT_MEDIA_BYTES));
  // ECB/PKCS#7 output is at most one 16-byte block larger than the accepted
  // plaintext. Reject before decrypting, while it is still only an encrypted
  // buffer, to preserve S0.4's 10 MiB Worker-memory boundary for hostile or
  // malformed upstream media too.
  if (ciphertext.byteLength > aesEcbPaddedSize(MAX_WECHAT_MEDIA_BYTES)) {
    throw new InboundMediaTooLargeError();
  }
  const plaintext = decryptWechatMedia(ciphertext, media);
  if (plaintext.byteLength > MAX_WECHAT_MEDIA_BYTES) {
    throw new InboundMediaTooLargeError();
  }
  const r2Key = `${destination.clientId}/${destination.attachmentId}`;
  await destination.bucket.put(r2Key, plaintext, { httpMetadata: { contentType: destination.contentType } });
  return { r2Key, sizeBytes: plaintext.byteLength };
}
