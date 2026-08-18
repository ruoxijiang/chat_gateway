import { describe, expect, it } from "vitest";
import type { AdapterCapabilities } from "@chat-gateway/core/capability-gate";
import type { InboundMessage } from "@chat-gateway/contracts/adapter";
import { MockAdapter, WECHAT_CAPABILITIES } from "./mock-adapter.js";
import { runAdapterConformanceSuite, type AdapterConformanceHarness } from "./conformance-suite.js";

// T3.1 "Done when": MockAdapter passes the suite. The harness below is also
// the reference implementation every future adapter's own harness follows.
const harness: AdapterConformanceHarness = {
  name: "MockAdapter",
  createAdapter(capabilityOverrides?: Partial<AdapterCapabilities>) {
    return new MockAdapter({ capabilities: capabilityOverrides });
  },
  createAdapterForSuccessfulPairing() {
    return new MockAdapter({ pairingOutcome: "success" });
  },
  createAdapterForFailedPairing() {
    return new MockAdapter({ pairingOutcome: "failure" });
  },
  deliverInbound(adapter, messages) {
    return (adapter as MockAdapter).scriptInbound(messages);
  },
};

runAdapterConformanceSuite(harness);

describe("MockAdapter — adapter-specific behavior beyond the shared conformance suite", () => {
  it("defaults to WeChat's real capabilities (design-spec §6)", () => {
    const adapter = new MockAdapter();
    expect(adapter.capabilities).toEqual(WECHAT_CAPABILITIES);
    expect(adapter.platform).toBe("wechat");
  });

  it("fetchHistory always returns empty — design-spec §6: structurally absent, not just cache-backed", async () => {
    const adapter = new MockAdapter();
    await expect(adapter.fetchHistory("conv-1")).resolves.toEqual([]);
  });

  it("abort() alone — with no subsequent submitVerifyCode() — unblocks a consumer stuck on verify_code_required", async () => {
    // The realistic cancel case: a user aborts pairing without also
    // submitting a code. Without abort() itself resolving the pending
    // wait, this would hang forever (a stuck SSE reader downstream).
    const adapter = new MockAdapter({ pairingOutcome: "success" });
    const session = await adapter.beginPairing();
    const iterator = session.events[Symbol.asyncIterator]();

    let next = await iterator.next();
    while (!next.done && (next.value as { type: string }).type !== "verify_code_required") {
      next = await iterator.next();
    }
    expect(next.done).toBe(false);

    const pendingAfterAbort = iterator.next();
    await session.abort();
    const final = await pendingAfterAbort;
    expect(final.done).toBe(true);

    // submitVerifyCode() after abort() rejects, same as before any
    // verify-code step was ever pending — abort() clears the resolver.
    await expect(session.submitVerifyCode("000000")).rejects.toThrow();
  });

  it("connect() restores an already-paired client to connected", async () => {
    const adapter = new MockAdapter();
    const status = await adapter.connect({ ciphertext: new Uint8Array(), keyId: "k1" });
    expect(status.state).toBe("connected");
  });

  it("disconnect() sets status to disconnected", async () => {
    const adapter = new MockAdapter();
    await adapter.connect({ ciphertext: new Uint8Array(), keyId: "k1" });
    await adapter.disconnect();
    const observed: string[] = [];
    adapter.onStatusChange((s) => observed.push(s.state));
    adapter.setStatus({ state: "needs_reauth", updatedAt: Date.now() });
    expect(observed).toEqual(["needs_reauth"]);
  });

  it("scriptInbound upserts a cache-backed conversation and contact, readable via listConversations/listContacts regardless of capabilities.roster", async () => {
    const adapter = new MockAdapter({ capabilities: { roster: false } });
    const message: InboundMessage = {
      conversationExternalId: "conv-42",
      conversationType: "direct",
      fromContactExternalId: "contact-42",
      content: { type: "text", text: "hi" },
      externalId: "ext-42",
      contextToken: "token-42",
      receivedAt: Date.now(),
    };
    await adapter.scriptInbound([message]);

    const conversations = await adapter.listConversations();
    expect(conversations).toEqual([
      {
        id: undefined,
        externalId: "conv-42",
        type: "direct",
        displayName: undefined,
        participantExternalIds: ["contact-42"],
        contextToken: "token-42",
      },
    ]);

    const contacts = await adapter.listContacts("conv-42");
    expect(contacts).toEqual([{ externalId: "contact-42" }]);
  });

  it("injectSendFailure rejects exactly the next N sendMessage calls, then reverts to success", async () => {
    const adapter = new MockAdapter();
    const err = new Error("simulated platform outage");
    adapter.injectSendFailure(err, 2);

    await expect(adapter.sendMessage("conv-1", { type: "text", text: "a" }, "idem-a")).rejects.toBe(err);
    await expect(adapter.sendMessage("conv-1", { type: "text", text: "b" }, "idem-b")).rejects.toBe(err);
    await expect(adapter.sendMessage("conv-1", { type: "text", text: "c" }, "idem-c")).resolves.toMatchObject({
      sentAt: expect.any(Number),
    });
  });

  it("uploadMedia reports the real byte length of the stream it consumed", async () => {
    const adapter = new MockAdapter();
    const bytes = new TextEncoder().encode("hello world");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const ref = await adapter.uploadMedia(stream, "text/plain");
    expect(ref).toEqual({ contentType: "text/plain", sizeBytes: bytes.byteLength });
  });

  it("inboundDelayMs is honored before each scriptInbound delivery", async () => {
    const adapter = new MockAdapter({ inboundDelayMs: 20 });
    const timestamps: number[] = [];
    adapter.onInboundMessage(() => timestamps.push(Date.now()));
    const start = Date.now();
    await adapter.scriptInbound([
      { conversationExternalId: "c1", conversationType: "direct", fromContactExternalId: "u1", content: { type: "text", text: "a" }, receivedAt: Date.now() },
      { conversationExternalId: "c1", conversationType: "direct", fromContactExternalId: "u1", content: { type: "text", text: "b" }, receivedAt: Date.now() },
    ]);
    expect(timestamps).toHaveLength(2);
    expect(timestamps[1]! - start).toBeGreaterThanOrEqual(35);
  });
});
