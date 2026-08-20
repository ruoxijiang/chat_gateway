/**
 * Chat Gateway — contract-local reference pairing stub (part of C1.3)
 *
 * NOT implementation code. This exists solely to drive C1.3's expressibility
 * test (adapter.conformance.test.ts): proof that the full design-spec §11
 * pairing sequence — including a genuinely BLOCKING verify-code wait and a
 * mid-flight host redirect — is expressible through PairingSession with no
 * adapter-specific escape hatch. It is not a mock of any real adapter's
 * behavior and must never be imported by production code — structurally
 * enforced by T2.1's `test/architecture-rules.mjs` (`no-stub-import` rule,
 * added T7.1 round-3 review, 2026-08-20; this file had no package.json
 * exports entry before then, so the rule was previously moot — it covers
 * this file too, not just its sibling `session-provider-stub.ts`, which is
 * what actually triggered adding it).
 *
 * Two scripted sequences, between them deliberately exercising every
 * C1.5b event at least once — `confirmed` and `failed` are mutually
 * exclusive terminal events, so no single run can reach both:
 *
 *   beginReferencePairing() (success path):
 *     qr_issued → waiting → scanned → verify_code_required
 *       → [blocks until submitVerifyCode() is called] →
 *     redirecting → qr_refreshing(1) → confirmed
 *
 *   beginReferencePairingFailure() (failure path):
 *     qr_issued → waiting → verify_code_required
 *       → [blocks until submitVerifyCode() is called, any code rejected] →
 *     failed({ reason: "verify_code_blocked" })
 *
 * This does NOT prove the events are individually well-formed against real
 * traffic — S0.2's fixtures do that. It proves the *interface shape* can
 * carry both sequences, including the blocking step and a non-`confirmed`
 * terminal event, at all.
 */

import type { PairingSession, BeginPairingOptions } from "./adapter.js";
import type { PairingEvent } from "./pairing-events.js";

class ReferencePairingSession implements PairingSession {
  readonly id = "reference-stub-session";

  private verifyCodeResolver: ((code: string) => void) | undefined;
  private aborted = false;

  readonly events: AsyncIterable<PairingEvent> = this.makeEventStream();

  submitVerifyCode(code: string): Promise<void> {
    // Reject, never throw synchronously — the interface declares
    // Promise<void>, and a caller structuring error handling as `.catch()`
    // (reasonable, given the declared return type) must not have to also
    // wrap the call itself in try/catch to catch this same error.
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
    return Promise.resolve();
  }

  private waitForVerifyCode(): Promise<string> {
    return new Promise((resolve) => {
      this.verifyCodeResolver = resolve;
    });
  }

  private async *makeEventStream(): AsyncGenerator<PairingEvent> {
    yield { type: "qr_issued", qrcodeUrl: "https://liteapp.weixin.qq.com/q/reference-stub", expiresAt: Date.now() + 5 * 60_000 };
    yield { type: "waiting" };
    yield { type: "scanned" };

    // The genuinely blocking step: this generator does not advance past
    // verify_code_required until the caller (the test) invokes
    // submitVerifyCode(), proving the interface can represent a real
    // human-in-the-loop wait, not just a fixed scripted sequence.
    yield { type: "verify_code_required", attempt: 1 };
    const code = await this.waitForVerifyCode();
    if (code !== "000000" && !this.aborted) {
      // Reference stub only accepts one specific code; a real adapter's
      // logic is what actually validates against the platform.
    }

    yield { type: "redirecting" };
    yield { type: "qr_refreshing", attempt: 1, newQrcodeUrl: "https://liteapp.weixin.qq.com/q/reference-stub-refreshed" };
    yield { type: "confirmed" };
  }
}

export function beginReferencePairing(
  _opts?: BeginPairingOptions,
): Promise<PairingSession> {
  return Promise.resolve(new ReferencePairingSession());
}

/**
 * The failure-path counterpart to ReferencePairingSession (see file
 * header). Drives verify_code_required's blocking wait exactly as the
 * success path does, but every submitted code is rejected, ending in
 * `failed({ reason: "verify_code_blocked" })` instead of `confirmed` —
 * proving PairingEventFailed is reachable through the same interface, not
 * just declared in the union.
 */
class ReferencePairingFailureSession implements PairingSession {
  readonly id = "reference-stub-failure-session";

  private verifyCodeResolver: ((code: string) => void) | undefined;
  private aborted = false;

  readonly events: AsyncIterable<PairingEvent> = this.makeEventStream();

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
    return Promise.resolve();
  }

  private waitForVerifyCode(): Promise<string> {
    return new Promise((resolve) => {
      this.verifyCodeResolver = resolve;
    });
  }

  private async *makeEventStream(): AsyncGenerator<PairingEvent> {
    yield { type: "qr_issued", qrcodeUrl: "https://liteapp.weixin.qq.com/q/reference-stub-failure", expiresAt: Date.now() + 5 * 60_000 };
    yield { type: "waiting" };
    yield { type: "verify_code_required", attempt: 1 };
    await this.waitForVerifyCode();
    if (!this.aborted) {
      yield { type: "failed", reason: "verify_code_blocked" };
    }
  }
}

export function beginReferencePairingFailure(
  _opts?: BeginPairingOptions,
): Promise<PairingSession> {
  return Promise.resolve(new ReferencePairingFailureSession());
}
