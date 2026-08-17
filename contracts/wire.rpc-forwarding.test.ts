/**
 * Chat Gateway — C1.5 pairing RPC → adapter forwarding proof
 *
 * C1.5's stated defect in the v1 plan was that `submitVerifyCode` and
 * `subscribePairing` were listed as DO RPC methods "with nothing saying how
 * they reached the adapter". wire.ts states the connection in types and
 * reference forwarders; this file proves those forwarders actually reach a
 * real C1.3 `PairingSession` — the contract-level rehearsal of T5.2's L1
 * assertion ("`submitVerifyCode` arriving over the C1.5 DO RPC reaches the
 * adapter's live `PairingSession`"), written before either side exists.
 *
 * The session under test is C1.3's own `reference-pairing-stub.ts`, whose
 * verify-code step genuinely blocks — so a forwarder that dropped the code
 * on the floor would hang here rather than pass.
 */

import { describe, it, expect } from "vitest";
import type { PairingSession } from "./adapter.js";
import type { PairingEvent } from "./pairing-events.js";
import { beginReferencePairing } from "./reference-pairing-stub.js";
import {
  encodePairingStreamLine,
  forwardSubmitVerifyCode,
  forwardSubscribePairing,
  PAIRING_RPC_FORWARDING,
  type PairingSessionRegistry,
} from "./wire.js";

/** The DO's heap-resident registry, per wire.ts's `PairingSessionRegistry`. */
function makeRegistry(
  entries: Record<string, PairingSession>,
): PairingSessionRegistry {
  return { get: (id) => entries[id] };
}

describe("C1.5 — pairing RPC forwards into the adapter's PairingSession", () => {
  it("submitVerifyCode RPC unblocks the adapter session's blocking verify-code step", async () => {
    const session = await beginReferencePairing();
    const registry = makeRegistry({ "pair-1": session });

    // Consume the stream through the subscribePairing forwarder — i.e. the
    // events the UI would see come from PairingSession.events via wire.ts,
    // not from the session directly.
    const stream = forwardSubscribePairing(registry, {
      clientId: "client-1",
      pairingSessionId: "pair-1",
    });

    const seen: PairingEvent["type"][] = [];
    for (let i = 0; i < 4; i++) {
      const { value, done } = await stream.next();
      expect(done).toBe(false);
      seen.push(value!.type);
    }
    expect(seen).toEqual(["qr_issued", "waiting", "scanned", "verify_code_required"]);

    // Hold the pending pull, prove it is genuinely blocked, then release it
    // by way of the RPC forwarder only.
    const pending = stream.next();
    const raced = await Promise.race([
      pending.then(() => "advanced" as const),
      new Promise<"blocked">((r) => setTimeout(() => r("blocked"), 50)),
    ]);
    expect(raced).toBe("blocked");

    const result = await forwardSubmitVerifyCode(registry, {
      clientId: "client-1",
      pairingSessionId: "pair-1",
      code: "000000",
    });
    expect(result.ok).toBe(true);

    const afterSubmit = await pending;
    expect(afterSubmit.done).toBe(false);
    seen.push(afterSubmit.value!.type);

    for (const { value, done } of [await stream.next(), await stream.next()]) {
      expect(done).toBe(false);
      seen.push(value!.type);
    }
    expect(seen).toEqual([
      "qr_issued",
      "waiting",
      "scanned",
      "verify_code_required",
      "redirecting",
      "qr_refreshing",
      "confirmed",
    ]);
    expect((await stream.next()).done).toBe(true);
  });

  it("an unknown pairingSessionId is an ok:false result, not a throw (post-eviction path)", async () => {
    const registry = makeRegistry({});
    const result = await forwardSubmitVerifyCode(registry, {
      clientId: "client-1",
      pairingSessionId: "evicted",
      code: "000000",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("pairing_session_not_found");
      expect(result.error.retryable).toBe(false);
    }
  });

  it("submitting with no verify-code step pending maps C1.3's rejection to a typed, non-retryable result", async () => {
    const session = await beginReferencePairing();
    const registry = makeRegistry({ "pair-1": session });
    // No stream consumed yet, so the reference session has no pending
    // verify-code resolver — C1.3 requires it to reject.
    const result = await forwardSubmitVerifyCode(registry, {
      clientId: "client-1",
      pairingSessionId: "pair-1",
      code: "000000",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("pairing_not_awaiting_verify_code");
      expect(result.error.retryable).toBe(false);
      // The adapter's raw message must not leak across the seam unredacted.
      expect(result.error.detail).toBeUndefined();
    }
  });

  it("stream framing is NDJSON the UI's SSE route can forward without reinterpreting", () => {
    const line = encodePairingStreamLine({ type: "scanned" });
    const text = new TextDecoder().decode(line);
    expect(text).toBe('{"type":"scanned"}\n');
    expect(JSON.parse(text.trimEnd())).toEqual({ type: "scanned" });
    expect(PAIRING_RPC_FORWARDING.subscribePairing.framing).toBe("ndjson-utf8-lf");
    expect(PAIRING_RPC_FORWARDING.submitVerifyCode.adapterMember).toBe(
      "submitVerifyCode",
    );
  });
});
