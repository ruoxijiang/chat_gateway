/** T5.3's pure getupdates parser. Authorization and persistence belong to
 * the alarm/DO caller; this function only turns a stable iLink wire message
 * into the platform-neutral C1.3 inbound shape. */
import type { AttachmentContent, InboundMessage } from "@chat-gateway/contracts/adapter";
import type { WeixinInboundMessage } from "@chat-gateway/contracts/adapter-wechat-transport";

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

/** A URL alone is not a downloadable WeChat attachment. The decryptor also
 * needs the encrypted-query parameter, AES key, and encryption mode. Reject
 * incomplete platform items here, before they reach the persistence boundary
 * and turn an unsupported attachment into a retrying poll failure. */
function isInboundCdnMedia(value: unknown): value is {
  full_url: string;
  encrypt_query_param: string;
  aes_key: string;
  encrypt_type: 1;
} {
  if (!value || typeof value !== "object") return false;
  const media = value as {
    full_url?: unknown;
    encrypt_query_param?: unknown;
    aes_key?: unknown;
    encrypt_type?: unknown;
  };
  return typeof media.full_url === "string" &&
    typeof media.encrypt_query_param === "string" &&
    typeof media.aes_key === "string" &&
    media.encrypt_type === 1;
}

/** Normalizes the alternate inbound-image fields into the CDN shape consumed
 * by the decrypt-and-store boundary. Tencent's current iLink types allow an
 * image to keep its raw hex AES key and download URL on image_item instead of
 * duplicating them inside media. */
function normalizeInboundImageMedia(
  value: unknown,
  imageAesKey: unknown,
  imageUrl: unknown,
): { full_url: string; encrypt_query_param: string; aes_key: string; encrypt_type: 1 } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const media = value as { encrypt_query_param?: unknown; aes_key?: unknown; encrypt_type?: unknown; full_url?: unknown };
  const aesKey = typeof media.aes_key === "string"
    ? media.aes_key
    : typeof imageAesKey === "string" && /^[0-9a-f]{32}$/i.test(imageAesKey)
      ? Buffer.from(imageAesKey, "hex").toString("base64")
      : undefined;
  const fullUrl = typeof media.full_url === "string"
    ? media.full_url
    : typeof imageUrl === "string"
      ? imageUrl
      : typeof media.encrypt_query_param === "string"
        ? `https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`
        : undefined;
  if (!aesKey || !fullUrl) return undefined;
  return {
    encrypt_query_param: typeof media.encrypt_query_param === "string" ? media.encrypt_query_param : "",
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
  const item = raw.item_list[0]!;
  if (!USER_CONTENT_TYPES.has(item.type)) return { kind: "ignored", reason: "tool_call" };
  if (item.type === 1) {
    if (!item.text_item?.text) return { kind: "ignored", reason: "unsupported_content" };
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
        content: { type: "text", text: recoverUtf8ByteString(item.text_item.text) },
        externalId: String(raw.message_id),
        contextToken: raw.context_token,
        receivedAt,
      },
    };
  }
  const contentType = contentTypeFor(item.type);
  const media = item.type === 2
    ? normalizeInboundImageMedia(item.image_item?.media, item.image_item?.aeskey, item.image_item?.url)
    : item.file_item?.media;
  const size = item.type === 2 ? item.image_item?.mid_size : item.file_item?.len;
  if (!contentType || !isInboundCdnMedia(media)) {
    return item.type === 2 || item.type === 3 || item.type === 4 || item.type === 5
      ? { kind: "ignored", reason: "unsupported_content", detail: "incomplete_media" }
      : { kind: "ignored", reason: "unsupported_content" };
  }
  return {
    kind: "message",
    message: {
      conversationExternalId: raw.group_id || raw.from_user_id,
      conversationType: raw.group_id ? "group" : "direct",
      replyToUserExternalId: raw.group_id ? raw.to_user_id : raw.from_user_id,
      fromContactExternalId: raw.from_user_id,
      content: {
        type: contentType,
        attachment: {
          contentType: mimeFor(contentType),
          sizeBytes: Number(size) || 0,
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
