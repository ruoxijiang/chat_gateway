import type { CDNMedia, IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { InboundMediaTooLargeError } from "@chat-gateway/contracts/adapter-wechat-transport";
import { MAX_WECHAT_MEDIA_BYTES, aesEcbPaddedSize } from "./media-crypto.js";
import { MediaSizeLimitError } from "@chat-gateway/contracts/media";
import { withMediaTransfer, writeR2Media } from "@chat-gateway/core/media";
import { decryptWechatMediaStream } from "./media-stream.js";

/** Downloads, decrypts, then commits inbound media to the gateway's normal
 * R2 namespace. The platform's AES material never enters D1 or queue data. */
export async function persistInboundWechatMedia(
  transport: IlinkTransport,
  media: CDNMedia,
  destination: { bucket: R2Bucket; clientId: string; attachmentId: string; contentType: string },
): Promise<{ r2Key: string; sizeBytes: number }> {
  if (!media.full_url) throw new Error("inbound CDN media is missing full_url");
  return withMediaTransfer(async () => {
    const source = await transport.downloadStreamFromCdn(media.full_url!, aesEcbPaddedSize(MAX_WECHAT_MEDIA_BYTES));
    try {
      return await writeR2Media(destination.bucket, `${destination.clientId}/${destination.attachmentId}`,
        decryptWechatMediaStream(source, media), { maximumBytes: MAX_WECHAT_MEDIA_BYTES, contentType: destination.contentType });
    } catch (error) {
      if (error instanceof MediaSizeLimitError) throw new InboundMediaTooLargeError();
      throw error;
    } finally { if (!source.locked) await source.cancel().catch(() => undefined); }
  });
}
