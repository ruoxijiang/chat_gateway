/** T5.3's pure getupdates parser. Authorization and persistence belong to
 * the alarm/DO caller; this function only turns a stable iLink wire message
 * into the platform-neutral C1.3 inbound shape. */
import type { AttachmentContent, InboundMessage } from "@chat-gateway/contracts/adapter";
import type { WeixinInboundMessage, WeixinInboundMessageItem } from "@chat-gateway/contracts/adapter-wechat-transport";

export type InboundParseResult =
  | { kind: "message"; message: InboundMessage }
  | {
      kind: "ignored";
      reason: "generating" | "tool_call" | "unsupported_content" | "malformed" | "not_user";
      /** Safe structural signal for operational logs; it contains no media
       * URL, encryption key, identifier, or message content. */
      detail?: "incomplete_media";
    };

/** TOOL_CALL_* values are agent-control items, not user chat content. Their
 * numeric values were absent from S0.2's regular-message fixture, so the
 * parser identifies them structurally: known gateway media/text values are
 * the only values it can emit. */
const USER_CONTENT_TYPES = new Set([1, 2, 3, 4, 5]);

type CanonicalInboundCdnMedia = {
  full_url: string;
  encrypt_query_param: string;
  aes_key: string;
  encrypt_type: 1;
};

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** `decryptWechatMedia` supports the two iLink key encodings: base64 of raw
 * AES-128 bytes (inbound image form) and base64 of a 32-character hex string
 * (outbound/file form). Validate before yielding a message so a malformed
 * provider record is skipped, rather than failing after its CDN download and
 * preventing the poll cursor from advancing. */
function isSupportedInboundAesKey(value: unknown): value is string {
  if (!nonEmptyString(value)) return false;
  // Buffer.from is forgiving (it silently discards non-base64 characters),
  // which is unsuitable for an ingress validator. Require canonical standard
  // base64 before interpreting either supported key payload.
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) return false;
  const decodedText = decoded.toString("utf8");
  return decoded.byteLength === 16 || /^[0-9a-f]{32}$/i.test(decodedText);
}

/** Normalizes iLink's permissive inbound descriptor into the complete CDN
 * shape consumed by decrypt-and-store. `encrypt_type` is outbound-only: real
 * FILE updates omit it, while still carrying the key and download reference. */
function normalizeInboundMedia(
  value: unknown,
  itemAesKey?: unknown,
  itemUrl?: unknown,
): CanonicalInboundCdnMedia | undefined {
  if (!value || typeof value !== "object") return undefined;
  const media = value as { encrypt_query_param?: unknown; aes_key?: unknown; encrypt_type?: unknown; full_url?: unknown };
  const aesKey = isSupportedInboundAesKey(media.aes_key)
    ? media.aes_key
    : typeof itemAesKey === "string" && /^[0-9a-f]{32}$/i.test(itemAesKey)
      ? Buffer.from(itemAesKey, "hex").toString("base64")
      : undefined;
  const encryptedQuery = nonEmptyString(media.encrypt_query_param) ? media.encrypt_query_param : undefined;
  const fullUrl = nonEmptyString(media.full_url)
    ? media.full_url
    : nonEmptyString(itemUrl)
      ? itemUrl
      : encryptedQuery
        ? `https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=${encodeURIComponent(encryptedQuery)}`
        : undefined;
  if (!aesKey || !fullUrl) return undefined;
  return {
    encrypt_query_param: encryptedQuery ?? "",
    aes_key: aesKey,
    // Inbound image decryption uses the key and ciphertext URL; retain the
    // gateway's canonical CDN descriptor shape for the downstream boundary.
    encrypt_type: 1,
    full_url: fullUrl,
  };
}

function contentTypeFor(itemType: number): AttachmentContent["type"] | undefined {
  switch (itemType) {
    case 2: return "image";
    case 3: return "voice";
    case 4: return "file";
    case 5: return "video";
    default: return undefined;
  }
}

function mimeFor(contentType: AttachmentContent["type"]): string {
  if (contentType === "voice") return "audio/silk";
  return "application/octet-stream";
}

function mediaFor(item: WeixinInboundMessageItem): CanonicalInboundCdnMedia | undefined {
  switch (item.type) {
    case 2:
      return normalizeInboundMedia(item.image_item?.media, item.image_item?.aeskey, item.image_item?.url);
    case 3:
      return normalizeInboundMedia(item.voice_item?.media);
    case 4:
      return normalizeInboundMedia(item.file_item?.media);
    case 5:
      return normalizeInboundMedia(item.video_item?.media);
    default:
      return undefined;
  }
}

function mediaSizeFor(item: WeixinInboundMessageItem): number | string | undefined {
  switch (item.type) {
    case 2: return item.image_item?.mid_size;
    case 3: return undefined;
    case 4: return item.file_item?.len;
    case 5: return item.video_item?.video_size;
    default: return undefined;
  }
}

/** iLink has been observed returning a UTF-8 Chinese text payload as a string
 * whose UTF-8 bytes were instead mapped one-for-one to Latin-1 code units.
 * Do not perform a broad charset guess: a legitimate Latin string must survive
 * untouched. A non-ASCII byte string that strictly decodes to Han text is the
 * narrowest lossless recovery for the observed failure shape. */
function recoverUtf8ByteString(value: string): string {
  if (!/[\u0080-\u00ff]/.test(value)) return value;
  const codeUnits: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit > 0xff) return value;
    codeUnits.push(codeUnit);
  }
  let recovered: string;
  try {
    recovered = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(codeUnits));
  } catch {
    return value;
  }
  return /\p{Script=Han}/u.test(recovered) ? recovered : value;
}

export function parseInboundMessage(raw: WeixinInboundMessage, receivedAt: number): InboundParseResult {
  if (raw.message_state === 1) return { kind: "ignored", reason: "generating" };
  // 1 = USER, 2 = BOT. Never feed the gateway's own reply back through the
  // inbound queue as though it came from a contact.
  if (raw.message_type !== 1) return { kind: "ignored", reason: "not_user" };
  if (!raw.from_user_id || !raw.to_user_id || raw.message_id === undefined || !raw.item_list?.length) {
    return { kind: "ignored", reason: "malformed" };
  }
  const contentItems = raw.item_list.filter((item) => typeof item.type === "number" && USER_CONTENT_TYPES.has(item.type));
  if (!contentItems.length) return { kind: "ignored", reason: "tool_call" };
  // Tencent's reference client scans the complete item list and prefers the
  // first downloadable item by media priority. A leading control/metadata
  // item must not hide the file that follows it.
  for (const itemType of [2, 5, 4, 3]) {
    for (const item of contentItems) {
      if (item.type !== itemType) continue;
      const contentType = contentTypeFor(itemType);
      const media = mediaFor(item);
      if (!contentType || !media) continue;
      return {
        kind: "message",
        message: {
          // In a direct inbound iLink message, `to_user_id` is the paired bot
          // identity while `from_user_id` is the person the bot must reply to.
          // Group replies are different: the group is the conversation and
          // `to_user_id` remains the separately-required paired identity.
          conversationExternalId: raw.group_id || raw.from_user_id,
          conversationType: raw.group_id ? "group" : "direct",
          replyToUserExternalId: raw.group_id ? raw.to_user_id : raw.from_user_id,
          fromContactExternalId: raw.from_user_id,
          content: {
            type: contentType,
            attachment: {
              contentType: mimeFor(contentType),
              sizeBytes: Number(mediaSizeFor(item)) || 0,
              // This encrypted CDN descriptor is deliberately short-lived: the
              // inbound channel consumes it to decrypt into R2 before the queue
              // envelope is produced, so its AES material never enters D1/Queue.
              platformRef: JSON.stringify({ media }),
            },
          },
          externalId: String(raw.message_id),
          contextToken: raw.context_token,
          receivedAt,
        },
      };
    }
  }
  const textItem = contentItems.find((item) => item.type === 1 && item.text_item?.text);
  if (textItem?.text_item?.text) {
    return {
      kind: "message",
      message: {
        conversationExternalId: raw.group_id || raw.from_user_id,
        conversationType: raw.group_id ? "group" : "direct",
        replyToUserExternalId: raw.group_id ? raw.to_user_id : raw.from_user_id,
        fromContactExternalId: raw.from_user_id,
        content: { type: "text", text: recoverUtf8ByteString(textItem.text_item.text) },
        externalId: String(raw.message_id),
        contextToken: raw.context_token,
        receivedAt,
      },
    };
  }
  return contentItems.some((item) => item.type !== 1)
    ? { kind: "ignored", reason: "unsupported_content", detail: "incomplete_media" }
    : { kind: "ignored", reason: "unsupported_content" };
}
