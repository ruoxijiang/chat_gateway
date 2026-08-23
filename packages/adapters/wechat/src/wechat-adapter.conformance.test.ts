import { describe, expect, it, vi } from "vitest";
import type { AdapterCapabilities } from "@chat-gateway/core/capability-gate";
import type { InboundMessage, PlatformAdapter } from "@chat-gateway/contracts/adapter";
import type { IlinkTransport, WeixinInboundMessage } from "@chat-gateway/contracts/adapter-wechat-transport";
import { runAdapterConformanceSuite, type AdapterConformanceHarness } from "@chat-gateway/adapter-mock";
import { WechatAdapter } from "./wechat-adapter.js";

/** The shared suite flips flags to prove generic capability-gating. This
 * wrapper exists only in the test harness: the concrete WeChat adapter must
 * keep its protocol-declared capabilities immutable in production. */
class CapabilityHarnessAdapter implements PlatformAdapter {
  readonly platform: PlatformAdapter["platform"];
  readonly capabilities: AdapterCapabilities;

  constructor(readonly concrete: WechatAdapter, overrides?: Partial<AdapterCapabilities>) {
    this.platform = concrete.platform;
    this.capabilities = { ...concrete.capabilities, ...overrides };
  }

  connect = (credentials: Parameters<PlatformAdapter["connect"]>[0]) => this.concrete.connect(credentials);
  disconnect = () => this.concrete.disconnect();
  beginPairing = (options?: Parameters<PlatformAdapter["beginPairing"]>[0]) => this.concrete.beginPairing(options);
  listConversations = () => this.concrete.listConversations();
  listContacts = (conversationId: string) => this.concrete.listContacts(conversationId);
  fetchHistory = (conversationId: string, cursor?: string) => this.concrete.fetchHistory(conversationId, cursor);
  sendMessage = (...args: Parameters<PlatformAdapter["sendMessage"]>) => this.concrete.sendMessage(...args);
  uploadMedia = (...args: Parameters<PlatformAdapter["uploadMedia"]>) => this.concrete.uploadMedia(...args);
  prepareAttachment = (...args: Parameters<NonNullable<PlatformAdapter["prepareAttachment"]>>) => this.concrete.prepareAttachment(...args);
  async setTyping(...args: Parameters<PlatformAdapter["setTyping"]>): Promise<void> {
    if (!this.capabilities.typing) throw new Error("typing disabled by conformance harness");
    await this.concrete.setTyping(...args);
  }
  onInboundMessage = (handler: Parameters<PlatformAdapter["onInboundMessage"]>[0]) => this.concrete.onInboundMessage(handler);
  onStatusChange = (handler: Parameters<PlatformAdapter["onStatusChange"]>[0]) => this.concrete.onStatusChange(handler);
  pollOnce = (cursor: Parameters<PlatformAdapter["pollOnce"]>[0]) => this.concrete.pollOnce(cursor);
}

/** A scripted transport keeps the shared conformance tests on the actual
 * WeChat adapter/channel path while making the only network seam observable.
 * `message_id` is a string at runtime solely to preserve the suite's generic
 * external-id fixtures; production iLink traffic supplies a number. */
class ConformanceTransport {
  private inbound: readonly InboundMessage[] = [];
  private pairingStatuses: Array<Record<string, unknown>>;

  readonly transport: IlinkTransport;

  constructor(pairingOutcome: "success" | "failure" = "success") {
    this.pairingStatuses = pairingOutcome === "success"
      ? [
          { ret: 0, status: "need_verifycode" },
          { ret: 0, status: "confirmed", bot_token: "token", ilink_bot_id: "bot", ilink_user_id: "contact-1" },
        ]
      : [
          { ret: 0, status: "need_verifycode" },
          { ret: 0, status: "verify_code_blocked" },
        ];
    this.transport = {
      getBotQrcode: vi.fn().mockResolvedValue({ qrcode: "q".repeat(32), qrcode_img_content: "https://liteapp.weixin.qq.com/q/conformance" }),
      getQrcodeStatus: vi.fn().mockImplementation(async () => this.pairingStatuses.shift()),
      getUpdates: vi.fn().mockImplementation(async () => ({
        ret: 0,
        get_updates_buf: "next-cursor",
        msgs: this.inbound.map((message) => this.toWireMessage(message)),
      })),
      sendMessage: vi.fn().mockResolvedValue({ message_id: 7 }),
      getConfig: vi.fn().mockResolvedValue({ ret: 0, typing_ticket: "typing-ticket" }),
      sendTyping: vi.fn().mockResolvedValue(undefined),
      notifyStart: vi.fn().mockResolvedValue(undefined),
      notifyStop: vi.fn().mockResolvedValue(undefined),
      getUploadUrl: vi.fn(),
      uploadToCdn: vi.fn(),
      downloadFromCdn: vi.fn(),
    } as unknown as IlinkTransport;
  }

  async deliver(messages: readonly InboundMessage[], adapter: WechatAdapter): Promise<void> {
    this.inbound = messages;
    await adapter.pollOnce(null);
    this.inbound = [];
  }

  private toWireMessage(message: InboundMessage): WeixinInboundMessage {
    return {
      message_id: message.externalId as unknown as number,
      from_user_id: message.fromContactExternalId,
      to_user_id: message.replyToUserExternalId ?? message.fromContactExternalId,
      group_id: message.conversationType === "group" ? message.conversationExternalId : undefined,
      message_type: 1,
      message_state: 0,
      context_token: message.contextToken,
      item_list: message.content.type === "text" ? [{ type: 1, text_item: { text: message.content.text } }] : [],
    };
  }
}

const transports = new WeakMap<PlatformAdapter, { concrete: WechatAdapter; driver: ConformanceTransport }>();

function createAdapter(capabilityOverrides?: Partial<AdapterCapabilities>, pairingOutcome: "success" | "failure" = "success"): PlatformAdapter {
  const driver = new ConformanceTransport(pairingOutcome);
  const adapter = new WechatAdapter({
    clientId: "conformance-client",
    transport: driver.transport,
    inbound: {
      getAllowFrom: () => new Set(["contact-1", "contact-2", "contact-3"]),
      onUnauthorizedDrop: () => undefined,
      persistCursor: async () => undefined,
    },
    cache: { listConversations: async () => [], listContacts: async () => [] },
    pairing: {
      clientId: "conformance-client",
      store: {
        save: async () => undefined,
        clear: async () => undefined,
        setAlarm: async () => undefined,
        clearAlarm: async () => undefined,
      },
      confirmedPersistence: {
        encryptToken: async () => ({ blob: new Uint8Array([1]), keyId: "v1" }),
        saveConfirmed: async () => undefined,
      },
    },
    now: () => 7,
  });
  const harnessAdapter = new CapabilityHarnessAdapter(adapter, capabilityOverrides);
  transports.set(harnessAdapter, { concrete: adapter, driver });
  return harnessAdapter;
}

const harness: AdapterConformanceHarness = {
  name: "WechatAdapter",
  createAdapter,
  createAdapterForSuccessfulPairing: () => createAdapter(),
  createAdapterForFailedPairing: () => createAdapter(undefined, "failure"),
  deliverInbound(adapter: PlatformAdapter, messages: readonly InboundMessage[]) {
    const entry = transports.get(adapter);
    if (!entry) throw new Error("conformance adapter was not constructed by this harness");
    return entry.driver.deliver(messages, entry.concrete);
  },
};

runAdapterConformanceSuite(harness);

describe("WechatAdapter conformance transport", () => {
  it("activates iLink before the first poll after persisting a confirmed pairing", async () => {
    const adapter = createAdapter() as CapabilityHarnessAdapter;
    const entry = transports.get(adapter)!;
    const session = await adapter.beginPairing();
    const iterator = session.events[Symbol.asyncIterator]();
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error("pairing ended before requiring verification");
      if ((next.value as { type: string }).type === "verify_code_required") break;
    }
    await session.submitVerifyCode("000000");
    expect((await iterator.next()).value).toEqual({ type: "confirmed" });
    expect(entry.driver.transport.notifyStart).not.toHaveBeenCalled();
    await adapter.pollOnce(null);
    expect(entry.driver.transport.notifyStart).toHaveBeenCalledOnce();
  });

  it("reactivates iLink after a re-pair replaces an already connected session", async () => {
    const adapter = createAdapter() as CapabilityHarnessAdapter;
    const entry = transports.get(adapter)!;
    await adapter.connect({ ciphertext: new Uint8Array(), keyId: "v1" });
    const session = await adapter.beginPairing();
    const iterator = session.events[Symbol.asyncIterator]();
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error("pairing ended before requiring verification");
      if ((next.value as { type: string }).type === "verify_code_required") break;
    }
    await session.submitVerifyCode("000000");
    expect((await iterator.next()).value).toEqual({ type: "confirmed" });
    await adapter.pollOnce(null);
    expect(entry.driver.transport.notifyStart).toHaveBeenCalledTimes(2);
  });

  it("uses the actual iLink inbound channel for shared FIFO delivery", async () => {
    const adapter = createAdapter() as CapabilityHarnessAdapter;
    const entry = transports.get(adapter)!;
    const received: string[] = [];
    adapter.onInboundMessage((message) => { received.push(message.externalId!); });
    await entry.driver.deliver([{
      conversationExternalId: "conv-1",
      conversationType: "direct",
      fromContactExternalId: "contact-1",
      content: { type: "text", text: "hello" },
      externalId: "external-1",
      receivedAt: 7,
    }], entry.concrete);
    expect(received).toEqual(["external-1"]);
    expect(entry.driver.transport.getUpdates).toHaveBeenCalledOnce();
  });
});
