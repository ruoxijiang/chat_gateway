/**
 * Chat Gateway — C1.3 conformance tests
 *
 * Two things this file proves, per C1.3's "Done when":
 *   1. Structural non-goal enforcement (design-spec §2/§6): a
 *      PlatformAdapter-typed value has no way to create/delete/mutate a
 *      conversation, message, or contact. Type-level only — TS types don't
 *      exist at runtime, so this is asserted via `@ts-expect-error` and
 *      caught by `tsc`, not by a runtime assertion.
 *   2. Pairing expressibility: the entire design-spec §11 pairing sequence,
 *      including a genuinely blocking verify-code wait and a mid-flight
 *      redirect, is drivable through PairingSession with no
 *      adapter-specific escape hatch — against every C1.5b event, not just
 *      a happy path. This is a real runtime test (async generator +
 *      vitest), not just a compile check: compiling and type-checking is
 *      not sufficient evidence the interaction is *expressible* in the
 *      sense of "a real driver can push it through the full sequence,
 *      including waiting on external input."
 */

import { describe, it, expect } from "vitest";
import type { PairingEvent } from "./pairing-events.js";
import { beginReferencePairing, beginReferencePairingFailure } from "./reference-pairing-stub.js";

describe("C1.3 — structural non-goal enforcement", () => {
  it("PlatformAdapter has no create/delete/mutate methods (type-level — see adapter.type-check.ts)", () => {
    // The actual enforcement is adapter.type-check.ts's `@ts-expect-error`
    // block, checked by `npm run typecheck` (tsc --noEmit), NOT by this
    // test — that file is deliberately not a vitest test file, because the
    // runtime statements it needs to write to trigger @ts-expect-error
    // would throw if vitest actually executed them (declare const erases
    // only the type, not the subsequent expression statements). This test
    // exists so a reviewer running `npm test` sees a named, visible
    // pointer to that check, rather than the guarantee living only in a
    // separate script they might not run.
    expect(true).toBe(true);
  });
});

describe("C1.3 — pairing expressibility (drives every C1.5b event)", () => {
  it("carries the full design-spec §11 sequence through PairingSession, including a real blocking wait and a mid-flight redirect", async () => {
    const session = await beginReferencePairing();
    const observed: PairingEvent["type"][] = [];

    const iterator = session.events[Symbol.asyncIterator]();

    // Drain events up to and including verify_code_required, proving the
    // stream can represent qr_issued -> waiting -> scanned -> the blocking
    // step's announcement, before anything is submitted back.
    for (let i = 0; i < 4; i++) {
      const { value, done } = await iterator.next();
      expect(done).toBe(false);
      observed.push(value!.type);
    }
    expect(observed).toEqual(["qr_issued", "waiting", "scanned", "verify_code_required"]);

    // Prove the block is real: race the *same* pending iterator.next() call
    // against a short timer. Deliberately keep the pending promise (rather
    // than issuing a second, separate .next() call after submitting the
    // code) — a second call would silently consume the "redirecting" event
    // itself, making this loop's later assertions pass for the wrong
    // reason (an off-by-one that looks like success). If the generator
    // advanced without submitVerifyCode(), this is not a genuine blocking
    // step and the expressibility claim is false.
    const pendingAfterVerify = iterator.next();
    const raceResult = await Promise.race([
      pendingAfterVerify.then(() => "advanced" as const),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 50)),
    ]);
    expect(raceResult).toBe("timed_out");

    // Now submit the verify code and confirm the SAME pending call
    // un-blocks and carries the redirect event.
    await session.submitVerifyCode("000000");
    const afterVerify = await pendingAfterVerify;
    expect(afterVerify.done).toBe(false);
    observed.push(afterVerify.value!.type);

    // Drain the remaining two events (qr_refreshing, confirmed).
    for (let i = 0; i < 2; i++) {
      const { value, done } = await iterator.next();
      expect(done).toBe(false);
      observed.push(value!.type);
    }
    expect(observed).toEqual([
      "qr_issued",
      "waiting",
      "scanned",
      "verify_code_required",
      "redirecting",
      "qr_refreshing",
      "confirmed",
    ]);

    const final = await iterator.next();
    expect(final.done).toBe(true);
  });

  it("abort() is safe to call, including after a terminal event", async () => {
    const session = await beginReferencePairing();
    await expect(session.abort()).resolves.toBeUndefined();
    await expect(session.abort()).resolves.toBeUndefined(); // idempotent
  });

  it("submitVerifyCode() before verify_code_required is a programmer error, not a silent no-op", async () => {
    const session = await beginReferencePairing();
    await expect(session.submitVerifyCode("000000")).rejects.toThrow();
  });

  it("carries a failure outcome through PairingSession too — confirmed and failed are mutually exclusive terminal events, so this is a separate scripted session from the success-path test above", async () => {
    const session = await beginReferencePairingFailure();
    const observed: PairingEvent["type"][] = [];

    const iterator = session.events[Symbol.asyncIterator]();

    for (let i = 0; i < 3; i++) {
      const { value, done } = await iterator.next();
      expect(done).toBe(false);
      observed.push(value!.type);
    }
    expect(observed).toEqual(["qr_issued", "waiting", "verify_code_required"]);

    // As in the success-path test above: the generator only reaches
    // `await waitForVerifyCode()` (and so registers verifyCodeResolver) on
    // the *next* resume after yielding verify_code_required, not before —
    // so the pending call must be issued first, then unblocked.
    const pendingAfterVerify = iterator.next();

    // Same explicit race as the success-path test: prove the block is real
    // (not just "the resolver happens to exist") before submitting, rather
    // than relying on submitVerifyCode()'s own guard to catch a broken
    // block indirectly via a thrown rejection.
    const raceResult = await Promise.race([
      pendingAfterVerify.then(() => "advanced" as const),
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 50)),
    ]);
    expect(raceResult).toBe("timed_out");

    await session.submitVerifyCode("wrong-code");
    const { value: failedEvent, done: failedDone } = await pendingAfterVerify;
    expect(failedDone).toBe(false);
    expect(failedEvent).toEqual({ type: "failed", reason: "verify_code_blocked" });

    const final = await iterator.next();
    expect(final.done).toBe(true);
  });
});
