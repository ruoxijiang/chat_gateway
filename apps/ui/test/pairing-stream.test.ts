import { describe, expect, it } from "vitest";
import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";
import { openPairingEventStream } from "../public/pairing-stream.js";

class FakeEventSource {
  readonly listeners = new Map<string, (message: { data: string }) => void>();
  onerror: (() => void) | null = null;
  closeCalls = 0;
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (message: { data: string }) => void) { this.listeners.set(type, listener); }
  emit(type: string, event: unknown) { this.listeners.get(type)?.({ data: JSON.stringify(event) }); }
  close() { this.closeCalls++; }
}

describe("T10.2 browser pairing EventSource lifecycle", () => {
  it("keeps the native stream through a dropped connection and renders its resumed snapshot without REST polling", () => {
    let source: FakeEventSource | undefined;
    const observed: unknown[] = [];
    let reconnects = 0;
    const connection = openPairingEventStream("client/a", "pairing/session", {
      onEvent: (event: PairingEvent) => observed.push(event),
      onMalformedEvent: () => { throw new Error("unexpected malformed event"); },
      onReconnect: () => { reconnects++; },
    }, class extends FakeEventSource {
      constructor(url: string) { super(url); source = this; }
    });

    expect(source?.url).toBe("/api/pairing-events?client_id=client%2Fa&pairing_session_id=pairing%2Fsession");
    source?.emit("waiting", { type: "waiting" });
    source?.onerror?.(); // native EventSource reconnects; this controller stays open.
    source?.emit("scanned", { type: "scanned" }); // snapshot/current state after reconnect
    expect(observed).toEqual([{ type: "waiting" }, { type: "scanned" }]);
    expect(reconnects).toBe(1);
    expect(source?.closeCalls).toBe(0);
    connection.close();
    expect(source?.closeCalls).toBe(1);
  });

  it("contains no fetch-based polling fallback", () => {
    expect(openPairingEventStream.toString()).not.toContain("fetch");
  });
});
