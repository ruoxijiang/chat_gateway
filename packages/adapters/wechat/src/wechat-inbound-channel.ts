/** T5.3's adapter-facing inbound half. It exposes one bounded poll cycle for
 * ClientSessionDO's alarm loop; it deliberately never starts its own loop. */
import type { InboundMessage, PollCycleResult } from "@chat-gateway/contracts/adapter";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { pollInboundOnce } from "./inbound-poller.js";

export interface WechatInboundChannelOptions {
  transport: IlinkTransport;
  getAllowFrom(): ReadonlySet<string>;
  onUnauthorizedDrop(fromUserId: string): void;
  /** The owning DO persists the cursor before pollOnce resolves. */
  persistCursor(cursor: string | null): Promise<void>;
  now?: () => number;
}

export class WechatInboundChannel {
  private readonly handlers = new Set<(message: InboundMessage) => void | Promise<void>>();

  constructor(private readonly options: WechatInboundChannelOptions) {}

  onInboundMessage(handler: (message: InboundMessage) => void | Promise<void>): void {
    this.handlers.add(handler);
  }

  async pollOnce(cursor: string | null): Promise<PollCycleResult> {
    const result = await pollInboundOnce(cursor, {
      transport: this.options.transport,
      allowFrom: this.options.getAllowFrom(),
      onInboundMessage: async (message) => {
        for (const handler of this.handlers) await handler(message);
      },
      onUnauthorizedDrop: this.options.onUnauthorizedDrop,
      now: this.options.now,
    });
    await this.options.persistCursor(result.cursor);
    return { cursor: result.cursor, delivered: result.delivered, longPollingTimeoutMs: result.longPollingTimeoutMs };
  }
}
