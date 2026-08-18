// MockAdapter's scriptable PairingSession (T3.1). Independent of
// contracts/reference-pairing-stub.ts on purpose — that file's own header
// says it "must never be imported by production code," and this package is
// production code (packages/adapters/*, subject to CLAUDE.md §6's
// no-bare-console rule and T2.1's architecture boundaries), even though its
// job here is standing in for a real platform in tests.
//
// Drives the same design-spec §11 sequence C1.3's own conformance test
// proved expressible: qr_issued -> waiting -> scanned ->
// verify_code_required (a genuine blocking wait) -> redirecting ->
// qr_refreshing -> confirmed, or the failure counterpart ending in
// `failed`. Every one of C1.5b's eight PairingEvent members is reachable
// across the two outcomes.
import type { PairingSession, BeginPairingOptions } from "@chat-gateway/contracts/adapter";
import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";

export type MockPairingOutcome = "success" | "failure";

let sessionCounter = 0;

export class MockPairingSession implements PairingSession {
  readonly id: string;

  private verifyCodeResolver: ((code: string) => void) | undefined;
  private aborted = false;

  readonly events: AsyncIterable<PairingEvent>;

  constructor(outcome: MockPairingOutcome) {
    this.id = `mock-pairing-session-${++sessionCounter}`;
    this.events = this.makeEventStream(outcome);
  }

  submitVerifyCode(code: string): Promise<void> {
    if (!this.verifyCodeResolver) {
      return Promise.reject(
        new Error(
          "submitVerifyCode called with no verify-code step pending — programmer error, per PairingSession's contract",
        ),
      );
    }
    const resolve = this.verifyCodeResolver;
    this.verifyCodeResolver = undefined;
    resolve(code);
    return Promise.resolve();
  }

  abort(): Promise<void> {
    this.aborted = true;
    // Unblock a consumer stuck on verify_code_required: without this, a
    // real caller who aborts without also submitting a code (the realistic
    // cancel case) would leave the generator's pending events.next() — and
    // so an SSE reader downstream — hung forever. The resolved value is
    // never read: makeEventStream checks `this.aborted` immediately after
    // the wait and returns without yielding a terminal event either way.
    if (this.verifyCodeResolver) {
      const resolve = this.verifyCodeResolver;
      this.verifyCodeResolver = undefined;
      resolve("");
    }
    return Promise.resolve();
  }

  private waitForVerifyCode(): Promise<string> {
    return new Promise((resolve) => {
      this.verifyCodeResolver = resolve;
    });
  }

  private async *makeEventStream(outcome: MockPairingOutcome): AsyncGenerator<PairingEvent> {
    yield { type: "qr_issued", qrcodeUrl: `https://liteapp.weixin.qq.com/q/${this.id}`, expiresAt: Date.now() + 5 * 60_000 };
    yield { type: "waiting" };

    if (outcome === "success") {
      yield { type: "scanned" };
    }

    yield { type: "verify_code_required", attempt: 1 };
    await this.waitForVerifyCode();
    if (this.aborted) {
      return;
    }

    if (outcome === "success") {
      yield { type: "redirecting" };
      yield { type: "qr_refreshing", attempt: 1, newQrcodeUrl: `https://liteapp.weixin.qq.com/q/${this.id}-refreshed` };
      yield { type: "confirmed" };
    } else {
      yield { type: "failed", reason: "verify_code_blocked" };
    }
  }
}

export function beginMockPairing(
  outcome: MockPairingOutcome,
  _opts?: BeginPairingOptions,
): Promise<PairingSession> {
  return Promise.resolve(new MockPairingSession(outcome));
}
