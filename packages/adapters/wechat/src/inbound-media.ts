import type { CDNMedia, IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { decryptWechatMedia } from "./media-crypto.js";

/** Downloads, decrypts, then commits inbound media to the gateway's normal
 * R2 namespace. The platform's AES material never enters D1 or queue data. */
export async function persistInboundWechatMedia(
  transport: IlinkTransport,
  media: CDNMedia,
  destination: { bucket: R2Bucket; clientId: string; attachmentId: string; contentType: string },
): Promise<{ r2Key: string; sizeBytes: number }> {
  if (!media.full_url) throw new Error("inbound CDN media is missing full_url");
  const ciphertext = await transport.downloadFromCdn(media.full_url);
  const plaintext = decryptWechatMedia(ciphertext, media);
  const r2Key = `${destination.clientId}/${destination.attachmentId}`;
  await destination.bucket.put(r2Key, plaintext, { httpMetadata: { contentType: destination.contentType } });
  return { r2Key, sizeBytes: plaintext.byteLength };
}
