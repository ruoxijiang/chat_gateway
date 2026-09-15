/** T5.3 one-cycle inbound bridge. The ClientSessionDO schedules it through
 * PlatformAdapter.pollOnce; no background loop lives in the adapter. */
import type { InboundMessage } from "@chat-gateway/contracts/adapter";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { SafeLogger } from "@chat-gateway/core/redact";
import { parseInboundMessage } from "./inbound-parser.js";

export interface InboundPollerOptions {
  transport: IlinkTransport;
  allowFrom: ReadonlySet<string>;
  onInboundMessage(message: InboundMessage): void | Promise<void>;
  onUnauthorizedDrop(fromUserId: string): void;
  now?: () => number;
}

export interface InboundPollResult {
  cursor: string | null;
  delivered: number;
  longPollingTimeoutMs?: number;
}

export class IlinkPollError extends Error {
  constructor(readonly ret: number, readonly errcode: number | undefined) {
    super(`iLink getupdates failed: ret=${ret}${errcode === undefined ? "" : ` errcode=${errcode}`}`);
  }
}

export async function pollInboundOnce(cursor: string | null, options: InboundPollerOptions): Promise<InboundPollResult> {
  const response = await options.transport.getUpdates(cursor ?? "");
  if ((response.ret ?? 0) !== 0 || (response.errcode !== undefined && response.errcode !== 0)) {
    throw new IlinkPollError(response.ret ?? 0, response.errcode);
  }
  let delivered = 0;
  for (const raw of response.msgs ?? []) {
    if (raw.from_user_id && !options.allowFrom.has(raw.from_user_id)) {
      options.onUnauthorizedDrop(raw.from_user_id);
      continue;
    }
    const parsed = parseInboundMessage(raw, (options.now ?? Date.now)());
    if (parsed.kind !== "message") {
      if (parsed.detail === "incomplete_media") {
        const item = raw.item_list?.find((candidate) => candidate.type === 2 || candidate.type === 3 || candidate.type === 4 || candidate.type === 5);
        const media = item?.type === 2 ? item.image_item?.media
          : item?.type === 3 ? item.voice_item?.media
            : item?.type === 4 ? item.file_item?.media
              : item?.video_item?.media;
        SafeLogger.warn("WeChat inbound media omitted incomplete CDN descriptor", {
          itemType: item?.type,
          hasMedia: Boolean(media),
          hasMediaAesKey: Boolean(media?.aes_key) || Boolean(item?.type === 2 && item.image_item?.aeskey),
          hasMediaUrl: Boolean(media?.full_url) || Boolean(item?.type === 2 && item.image_item?.url),
          hasMediaEncryptedQuery: Boolean(media?.encrypt_query_param),
        });
      }
      continue;
    }
    await options.onInboundMessage(parsed.message);
    delivered += 1;
  }
  return {
    cursor: response.get_updates_buf ?? cursor,
    delivered,
    longPollingTimeoutMs: response.longpolling_timeout_ms,
  };
}
