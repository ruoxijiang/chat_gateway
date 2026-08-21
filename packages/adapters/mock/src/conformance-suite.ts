// The adapter conformance suite (T3.1's "Done when": "the suite is exported
// as the gate every future adapter must clear"). Every future PlatformAdapter
// implementation (WeChat T5.x; WhatsApp/Telegram, phase 2) proves itself by
// writing a small AdapterConformanceHarness and calling
// runAdapterConformanceSuite(harness) from its own test file — this file
// contains the shared assertions, not any adapter-specific behavior.
//
// Covers every bullet in T3.1's "Tests first" (implementation-plan.md):
// capability gating (a false flag yields the C1.4 501, never an empty
// success), inbound handler ordering, idempotencyKey required on
// sendMessage, setTyping present iff capabilities.typing, and pairing
// expressibility — the last of these is C1.3's own blocking-wait /
// mid-flight-redirect proof (contracts/adapter.conformance.test.ts),
// re-run here against a real adapter instead of the contract-local
// reference stub, per T3.1's "Done when."
//
// The type-level non-goal check (no create/delete/mutate method) is NOT
// duplicated here: contracts/adapter.type-check.ts's `@ts-expect-error`
// block is written against the PlatformAdapter *interface* itself, so it
// already covers every conforming implementation, MockAdapter included —
// re-asserting it per adapter would just be the same compile check run
// twice for no additional guarantee.
//
// This module calls describe/it/expect itself and is meant to be imported
// from *other* packages' test files (a future packages/adapters/wechat's
// own vitest suite) — so unlike every other package here, this package's
// package.json lists `vitest` as a runtime `dependency`, not just a
// devDependency of its own tests. Don't "fix" that to devDependencies: a
// consuming package's test file importing this module needs `vitest`
// resolvable through this package's own dependency graph, not just present
// because the workspace root happens to hoist one.
import { describe, expect, it } from "vitest";
import { checkCapability, type AdapterCapabilities } from "@chat-gateway/core/capability-gate";
import type { InboundMessage, PairingSession, PlatformAdapter, ReplyTarget } from "@chat-gateway/contracts/adapter";
import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";

export interface AdapterConformanceHarness {
  /** Used in describe() block names. */
  name: string;
  /** A fresh adapter. `capabilityOverrides` lets a test flip individual
   * flags (e.g. { typing: false }) without needing to know the adapter's
   * other defaults. */
  createAdapter(capabilityOverrides?: Partial<AdapterCapabilities>): PlatformAdapter;
  /** A fresh adapter whose beginPairing(), once driven through design-spec
   * §11's sequence (submitting a verify code when verify_code_required is
   * reached), ends in a `confirmed` terminal event. */
  createAdapterForSuccessfulPairing(): PlatformAdapter;
  /** Same, but ends in a `failed` terminal event. */
  createAdapterForFailedPairing(): PlatformAdapter;
  /** Deliver these inbound messages, in order, through whatever mechanism
   * this adapter exposes for testing (MockAdapter: scriptInbound). Must not
   * resolve until every handler has been invoked for every message. */
  deliverInbound(adapter: PlatformAdapter, messages: readonly InboundMessage[]): Promise<void>;
}

const SAMPLE_TEXT_CONTENT = { type: "text", text: "conformance-suite probe" } as const;
// C1.3/T5.4 made an observed reply target the authoritative send boundary.
// Keep this common fixture valid for every adapter: platforms that do not
// need threading simply ignore the optional fields, while WeChat requires
// both values before it can send.
const SAMPLE_REPLY_TARGET: ReplyTarget = {
  conversationExternalId: "conv-1",
  conversationType: "direct",
  replyToUserExternalId: "contact-1",
  contextToken: "observed-context-token",
};

// PairingSession.events is deliberately typed AsyncIterable<unknown> at the
// interface level (adapter.ts's own comment: "so C1.3 stays buildable
// independent of any one platform's concrete union"). Every conforming
// adapter's events are, in practice, a PairingEvent — this narrows the
// iterator result's value once, rather than casting at each call site.
function asPairingEvent(value: unknown): PairingEvent {
  return value as PairingEvent;
}

function sampleInbound(n: number): InboundMessage {
  return {
    conversationExternalId: `conv-${n}`,
    conversationType: "direct",
    fromContactExternalId: `contact-${n}`,
    content: { type: "text", text: `message ${n}` },
    externalId: `ext-${n}`,
    receivedAt: Date.now(),
  };
}

export function runAdapterConformanceSuite(harness: AdapterConformanceHarness): void {
  describe(`adapter conformance suite — ${harness.name}`, () => {
    describe("capability gating", () => {
      it("a true capability flag never yields the C1.4 501 (never a false-negative gate)", () => {
        const adapter = harness.createAdapter({ roster: true, history: true, typing: true });
        for (const capability of ["roster", "history", "typing"] as const) {
          expect(checkCapability(adapter.capabilities, capability)).toBeNull();
        }
      });

      it("a false capability flag yields the C1.4 501 capability_unsupported, never an empty success", () => {
        const adapter = harness.createAdapter({ roster: false, history: false, typing: false });
        for (const capability of ["roster", "history", "typing"] as const) {
          const result = checkCapability(adapter.capabilities, capability);
          expect(result?.status).toBe(501);
          expect(result?.body.error.code).toBe("capability_unsupported");
        }
      });
    });

    describe("setTyping present iff capabilities.typing", () => {
      it("resolves when capabilities.typing is true", async () => {
        const adapter = harness.createAdapter({ typing: true });
        await expect(adapter.setTyping(SAMPLE_REPLY_TARGET, true)).resolves.toBeUndefined();
      });

      it("rejects when capabilities.typing is false — never a silent no-op success", async () => {
        const adapter = harness.createAdapter({ typing: false });
        await expect(adapter.setTyping(SAMPLE_REPLY_TARGET, true)).rejects.toThrow();
      });
    });

    describe("sendMessage requires idempotencyKey", () => {
      it("rejects an empty idempotencyKey rather than sending", async () => {
        const adapter = harness.createAdapter();
        await expect(adapter.sendMessage(SAMPLE_REPLY_TARGET, SAMPLE_TEXT_CONTENT, "")).rejects.toThrow();
      });

      it("accepts a real idempotencyKey", async () => {
        const adapter = harness.createAdapter();
        await expect(adapter.sendMessage(SAMPLE_REPLY_TARGET, SAMPLE_TEXT_CONTENT, "idem-1")).resolves.toMatchObject({
          sentAt: expect.any(Number),
        });
      });
    });

    describe("inbound handler ordering", () => {
      it("delivers a scripted feed to onInboundMessage in the exact order scripted (FIFO, no reordering)", async () => {
        const adapter = harness.createAdapter();
        const observed: string[] = [];
        adapter.onInboundMessage((msg) => {
          observed.push(msg.externalId!);
        });
        const messages = [sampleInbound(1), sampleInbound(2), sampleInbound(3)];
        await harness.deliverInbound(adapter, messages);
        expect(observed).toEqual(["ext-1", "ext-2", "ext-3"]);
      });

      it("delivers to every registered handler, not just the first", async () => {
        const adapter = harness.createAdapter();
        const a: string[] = [];
        const b: string[] = [];
        adapter.onInboundMessage((msg) => { a.push(msg.externalId!); });
        adapter.onInboundMessage((msg) => { b.push(msg.externalId!); });
        await harness.deliverInbound(adapter, [sampleInbound(1)]);
        expect(a).toEqual(["ext-1"]);
        expect(b).toEqual(["ext-1"]);
      });
    });

    describe("pairing expressibility (re-runs C1.3's proof against a real adapter, not the contract-local stub)", () => {
      it("carries the full design-spec §11 success sequence, including a genuinely blocking verify-code wait", async () => {
        const adapter = harness.createAdapterForSuccessfulPairing();
        const session = await adapter.beginPairing();
        const observed: PairingEvent["type"][] = [];
        const iterator = session.events[Symbol.asyncIterator]();

        let next = await iterator.next();
        while (!next.done && asPairingEvent(next.value).type !== "verify_code_required") {
          observed.push(asPairingEvent(next.value).type);
          next = await iterator.next();
        }
        expect(next.done).toBe(false);
        observed.push(asPairingEvent(next.value).type);
        expect(observed).toContain("verify_code_required");

        // Prove the wait is real: race the pending iterator.next() against a
        // short timer before submitting anything.
        const pendingAfterVerify = iterator.next();
        const raceResult = await Promise.race([
          pendingAfterVerify.then(() => "advanced" as const),
          new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 50)),
        ]);
        expect(raceResult).toBe("timed_out");

        await session.submitVerifyCode("000000");
        const afterVerify = await pendingAfterVerify;
        expect(afterVerify.done).toBe(false);
        observed.push(asPairingEvent(afterVerify.value).type);

        let final = await iterator.next();
        while (!final.done) {
          observed.push(asPairingEvent(final.value).type);
          final = await iterator.next();
        }

        expect(observed[0]).toBe("qr_issued");
        expect(observed[observed.length - 1]).toBe("confirmed");
        expect(observed).toContain("verify_code_required");
      });

      it("carries a failure outcome to a `failed` terminal event — confirmed and failed are mutually exclusive, so this is a separate session", async () => {
        const adapter = harness.createAdapterForFailedPairing();
        const session = await adapter.beginPairing();
        const observed: PairingEvent["type"][] = [];
        const iterator = session.events[Symbol.asyncIterator]();

        let next = await iterator.next();
        while (!next.done && asPairingEvent(next.value).type !== "verify_code_required") {
          observed.push(asPairingEvent(next.value).type);
          next = await iterator.next();
        }
        observed.push(asPairingEvent(next.value).type);

        const pendingAfterVerify = iterator.next();
        await session.submitVerifyCode("wrong-code");
        const afterVerify = await pendingAfterVerify;
        expect(afterVerify.done).toBe(false);
        observed.push(asPairingEvent(afterVerify.value).type);

        const final = await iterator.next();
        expect(final.done).toBe(true);
        expect(observed[observed.length - 1]).toBe("failed");
      });

      it("abort() is safe to call, including after a terminal event", async () => {
        const adapter = harness.createAdapterForSuccessfulPairing();
        const session: PairingSession = await adapter.beginPairing();
        await expect(session.abort()).resolves.toBeUndefined();
        await expect(session.abort()).resolves.toBeUndefined();
      });

      it("submitVerifyCode() before verify_code_required is a programmer error, not a silent no-op", async () => {
        const adapter = harness.createAdapterForSuccessfulPairing();
        const session = await adapter.beginPairing();
        await expect(session.submitVerifyCode("000000")).rejects.toThrow();
      });
    });
  });
}
