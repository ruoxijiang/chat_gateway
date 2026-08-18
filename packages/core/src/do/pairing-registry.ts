// C1.5's PairingSessionRegistry (design-spec §11, wire.ts's own header):
// the live PairingSession is in-memory/non-serialisable and can only live on
// the DO instance's own heap for the lifetime of one incarnation — this is
// that heap-resident map. A DO eviction discards it; wire.ts documents that
// as the deliberate, accepted behaviour (pairing is short-lived, ≤5 min,
// §11), not a bug this class needs to work around.
import type { PairingSession } from "@chat-gateway/contracts/adapter";
import type { PairingSessionRegistry } from "@chat-gateway/contracts/wire";

export class InMemoryPairingRegistry implements PairingSessionRegistry {
  private readonly sessions = new Map<string, PairingSession>();

  get(pairingSessionId: string): PairingSession | undefined {
    return this.sessions.get(pairingSessionId);
  }

  set(pairingSessionId: string, session: PairingSession): void {
    this.sessions.set(pairingSessionId, session);
  }

  delete(pairingSessionId: string): void {
    this.sessions.delete(pairingSessionId);
  }
}
