import { MEDIA_LIMIT_LABEL } from "./media.js";

/** A permanent per-attachment policy rejection, not a poll/network outage. */
export class InboundMediaTooLargeError extends Error {
  constructor() {
    super(`inbound WeChat media exceeds the ${MEDIA_LIMIT_LABEL} hard limit`);
    this.name = "InboundMediaTooLargeError";
  }
}

/**
 * Chat Gateway — WeChat iLink transport annex (part of C1.3)
 * Status: proposed FINAL (see adapter.ts's file header — S0.2's fixtures
 * are the "observed traffic" this annex was waiting on; that spike is
 * done). Implements: design-spec.md §14 (as corrected by S0.2, 2026-08-17).
 *
 * This is the ONLY thing in the WeChat adapter allowed to touch the
 * network (plan §3.3). Every field/shape below is taken from either the
 * verified reference source (github.com/Tencent/openclaw-weixin @
 * cef0bfc3, per design-spec §3) or S0.2's live fixture corpus
 * (spikes/s0.2-fixture-recording/fixtures/ilink/) — not re-derived from
 * memory. Where S0.2 found the design-spec's original transcription wrong,
 * this file reflects the corrected, verified shape, matching the
 * "Correction from an earlier draft (S0.2, 2026-08-17)" block in
 * design-spec.md §14.
 */

import type { PlatformTransport } from "./adapter.js";

// ============================================================================
// Pairing
// ============================================================================

export interface GetBotQrcodeResponse {
  qrcode: string;
  /** A WeChat-openable URL (liteapp.weixin.qq.com/...), NOT a base64 image
   *  — confirmed live by S0.2. Maps directly to
   *  PairingEventQrIssued.qrcodeUrl (pairing-events.ts). */
  qrcode_img_content: string;
}

export type QrcodeStatus =
  | "wait"
  | "scaned"
  | "need_verifycode"
  | "verify_code_blocked"
  | "scaned_but_redirect"
  | "expired"
  | "binded_redirect"
  | "confirmed";

export interface GetQrcodeStatusResponse {
  ret: number;
  status: QrcodeStatus;
  /** Present only when status === "confirmed". */
  bot_token?: string;
  ilink_bot_id?: string;
  ilink_user_id?: string;
  baseurl?: string;
  /** Present only when status === "scaned_but_redirect". */
  redirect_host?: string;
}

// ============================================================================
// Messaging
// ============================================================================

export const MessageItemType = {
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
} as const;

export interface CDNMedia {
  encrypt_query_param: string;
  /**
   * base64 of the UTF-8 bytes of the AES key's HEX-STRING representation
   * — NOT base64 of the raw 16 key bytes. Confirmed live by S0.2 after two
   * failed attempts sending the "obviously correct" raw-bytes encoding
   * (which returned HTTP 200 and silently never rendered client-side).
   * Construct as: `Buffer.from(aesKeyHex).toString("base64")`, where
   * `aesKeyHex` is the 32-char hex string, NOT
   * `Buffer.from(aesKeyBytes, "hex").toString("base64")`.
   */
  aes_key: string;
  /** Required, no default. Omitting this field is the single most
   *  expensive-to-diagnose bug S0.2 hit: HTTP 200, silent client-side
   *  failure, no error anywhere. Always 1 for this adapter's outbound
   *  sends (0 = "only encrypt fileid" is never used here). */
  encrypt_type: 1;
  /** Present on INBOUND media only (download reference). */
  full_url?: string;
}

/**
 * iLink does not mirror the strict outbound `CDNMedia` envelope in
 * `getUpdates`. Its reference types mark every inbound descriptor field
 * optional: a downloadable item needs an AES key and either its full URL or
 * encrypted query. The adapter normalizes this untrusted wire shape before it
 * reaches the decrypt-and-store boundary.
 */
export interface InboundCDNMedia {
  encrypt_query_param?: string;
  aes_key?: string;
  encrypt_type?: number;
  full_url?: string;
}

export interface WeixinMessageItem {
  type: (typeof MessageItemType)[keyof typeof MessageItemType];
  text_item?: { text: string };
  file_item?: {
    media: CDNMedia;
    file_name: string;
    /** PLAINTEXT size, not ciphertext — confirmed live by S0.2 after
     *  getting this backwards once (every other size in the upload flow
     *  is ciphertext-denominated, which is exactly why this is easy to
     *  invert). */
    len: string;
  };
  /** T5.8 live-smoke correction: image attachments are not FILE items.
   * WeChat renders an IMAGE only when this distinct shape carries the CDN
   * reference and the AES-ECB ciphertext length (`mid_size`). */
  image_item?: {
    media: CDNMedia;
    mid_size: number;
    /** Some inbound image records place the raw 16-byte AES key here as a
     * 32-character hex string rather than in media.aes_key. */
    aeskey?: string;
    /** Some inbound image records provide the downloadable CDN URL here
     * rather than in media.full_url. */
    url?: string;
  };
}

/** Permissive `getUpdates` item shape. It is deliberately separate from the
 * strict outbound send shape above: treating inbound omissions as invalid
 * outbound media caused real WeChat files to be dropped before persistence. */
export interface WeixinInboundMessageItem {
  type?: number;
  text_item?: { text?: string };
  file_item?: { media?: InboundCDNMedia; file_name?: string; len?: string };
  image_item?: { media?: InboundCDNMedia; aeskey?: string; url?: string; mid_size?: number };
  voice_item?: { media?: InboundCDNMedia; playtime?: number };
  video_item?: { media?: InboundCDNMedia; video_size?: number };
}

/**
 * The full outbound envelope. Every field below `to_user_id`/
 * `context_token`/`item_list` was silently REQUIRED and undocumented until
 * S0.2: a minimal envelope (just those three) returns HTTP 200 with a real
 * message_id and never appears on the WeChat client. This was the actual
 * root cause of S0.2's first three failed send attempts, found only after
 * fixing the media-specific bugs above did not fix the underlying issue.
 */
export interface WeixinMessageEnvelope {
  /** Always the empty string on outbound sends — confirmed live by S0.2,
   *  matching the reference client's buildTextMessageReq/sendMediaItems. */
  from_user_id: "";
  to_user_id: string;
  /** Present only for a group reply. `to_user_id` remains the paired
   * bot/user identity; it is not interchangeable with this group id. */
  group_id?: string;
  /**
   * Caller-generated, format `openclaw-weixin:<ms-timestamp>-<8 hex
   * chars>` in the reference client (not required to match exactly, but
   * must be unique per send). **This is the field messages.idempotency_key
   * (schema.sql) maps onto for WeChat** — it is the actual mechanism the
   * reference client uses to make sends replay-safe, not a new concept
   * this project invented.
   */
  client_id: string;
  /** Always 2 (BOT) for outbound sends from this gateway. */
  message_type: 2;
  /** Always 2 (FINISH) — this protocol supports streaming bot replies
   *  (GENERATING=1) but this gateway never sends partial messages. */
  message_state: 2;
  context_token?: string;
  item_list: WeixinMessageItem[];
}

export interface SendMessageResponse {
  /** Success shape is JUST this — no `ret` field on success (only present,
   *  non-zero, on error). Confirmed live by S0.2. */
  message_id?: number;
  ret?: number;
  errmsg?: string;
}

export interface WeixinInboundMessage {
  message_id?: number;
  from_user_id?: string;
  to_user_id?: string;
  group_id?: string;
  message_type?: number;
  /** NEW=0, GENERATING=1, FINISH=2 in the observed protocol. A generating
   * item is not yet a stable inbound message and T5.3 deliberately defers it. */
  message_state?: number;
  context_token?: string;
  item_list?: WeixinInboundMessageItem[];
}

export interface GetUpdatesResponse {
  /** Absent on S0.2's successful getupdates fixture; non-zero when present
   * signals a protocol failure. */
  ret?: number;
  errcode?: number; // e.g. -14 = session timeout, signals needs_reauth
  msgs?: WeixinInboundMessage[];
  /**
   * NOT actually opaque — confirmed by decoding a real one (S0.2): the
   * bot_token is recoverably embedded in this value's base64 encoding
   * despite the protocol documentation describing it as an "opaque
   * cursor." Treat as a secret. Never log; never expose outside the
   * owning client's Durable Object storage.
   */
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

// ============================================================================
// Media upload
// ============================================================================

export interface GetUploadUrlParams {
  filekey: string;
  media_type: 1 | 2 | 3 | 4; // IMAGE | VIDEO | FILE | VOICE
  to_user_id: string;
  rawsize: number;
  rawfilemd5: string;
  filesize: number; // ciphertext size
  no_need_thumb: true; // this annex's phase-1 scope never sends thumbnails
  /** Raw AES-128 key, hex-encoded (32 chars) — distinct from CDNMedia's
   *  `aes_key`, which is a different encoding of the same key material.
   *  Do not conflate the two field names/shapes across this file. */
  aeskey: string;
}

export interface GetUploadUrlResponse {
  upload_full_url?: string;
  /** Opaque CDN query capability. When the provider omits `upload_full_url`,
   * combine this with the configured CDN origin and `filekey`; never log it. */
  upload_param?: string;
  /** Provider status fields are optional on successful fixture responses. */
  ret?: number;
  errcode?: number;
}

/**
 * The CDN upload call. Confirmed live by S0.2 after a PUT attempt returned
 * a clean, plausible-looking JSON 404 from the CDN edge — the method
 * itself was wrong, not the URL or auth.
 */
export interface CdnUploadRequest {
  method: "POST"; // NOT "PUT" — see doc comment above
  contentType: "application/octet-stream";
  body: Uint8Array; // AES-128-ECB ciphertext
}

export interface CdnUploadResult {
  /** Comes back as the `x-encrypted-param` RESPONSE HEADER, not a JSON
   *  body — confirmed live by S0.2. */
  encryptedQueryParam: string;
}

// ============================================================================
// Typing + lifecycle
// ============================================================================

export interface GetConfigResponse {
  ret: number;
  typing_ticket?: string;
}

export type TypingStatus = 1 | 2; // 1 = typing, 2 = cancel

// ============================================================================
// The transport interface
// ============================================================================

export interface IlinkTransport extends PlatformTransport {
  /** Hydrates a fresh transport from credentials decrypted by the owning DO.
   * This is a restart restore, not a network request and must not re-persist
   * the same state. */
  restoreStoredCredentials?(state: { baseUrl: string; botToken?: string }): void;
  /** botType is always 3 per design-spec §14 (`bot_type=3`) — the protocol
   *  has no other observed or documented value, so this is a literal, not
   *  `string`, to make passing anything else a compile error rather than a
   *  silent wire-level bug. */
  getBotQrcode(botType: 3): Promise<GetBotQrcodeResponse>;
  getQrcodeStatus(
    qrcode: string,
    verifyCode?: string,
  ): Promise<GetQrcodeStatusResponse>;

  getUpdates(cursor: string): Promise<GetUpdatesResponse>;
  sendMessage(envelope: WeixinMessageEnvelope): Promise<SendMessageResponse>;

  getUploadUrl(params: GetUploadUrlParams): Promise<GetUploadUrlResponse>;
  uploadToCdn(uploadUrl: string, ciphertext: Uint8Array | ReadableStream<Uint8Array>, sizeBytes?: number): Promise<CdnUploadResult>;
  /** Fetches the encrypted bytes referenced by an inbound CDNMedia.full_url.
   * Decryption stays in the adapter layer; callers never receive AES keys. */
  downloadFromCdn(downloadUrl: string, maximumBytes?: number): Promise<Uint8Array>;
  downloadStreamFromCdn(downloadUrl: string, maximumBytes: number): Promise<ReadableStream<Uint8Array>>;

  getConfig(ilinkUserId: string, contextToken?: string): Promise<GetConfigResponse>;
  sendTyping(
    ilinkUserId: string,
    typingTicket: string,
    status: TypingStatus,
  ): Promise<void>;

  /**
   * NOT optional lifecycle bookkeeping — confirmed live by S0.2. Clears
   * the WeChat client's "暂无法连接OpenClaw" ("temporarily unable to
   * connect") subtitle, and that connected state DECAYS on its own
   * (observed going stale again within a few minutes of the prior call,
   * confirmed twice). See design-spec §15 Q7 / plan §1 OQ7 — the caller
   * (the client DO's alarm loop) must call this on its own cadence,
   * independent of getUpdates polling, or an idle/demand-scaled client
   * will visibly show as disconnected to the WeChat user between poll
   * cycles. The exact decay window is not precisely measured (OQ7 is
   * still open) — do not hardcode a cadence here without picking up
   * OQ7's eventual measurement.
   */
  notifyStart(): Promise<void>;
  notifyStop(): Promise<void>;
}
