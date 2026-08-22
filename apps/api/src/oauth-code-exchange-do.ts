// T7.3 — workers-oauth-provider stores authorization codes in KV, whose
// read/check/write sequence has no compare-and-set operation. This DO owns a
// short-lived lease for one SHA-256(code) name so only one Worker invocation
// can enter that sequence at a time. The caller still executes the provider
// against its own OAUTH_KV binding, avoiding cross-isolate KV aliasing.
import { DurableObject } from "cloudflare:workers";

const LEASE_DURATION_MS = 30_000;

interface ExchangeLease {
  id: string;
  expiresAt: number;
}

export type OAuthCodeLease =
  | { acquired: true; id: string }
  | { acquired: false; retryAfterMs: number };

export class OAuthCodeExchangeDO extends DurableObject<Env> {
  async acquire(): Promise<OAuthCodeLease> {
    return this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const current = await txn.get<ExchangeLease>("lease");
      if (current && current.expiresAt > now) {
        return { acquired: false, retryAfterMs: current.expiresAt - now };
      }
      const id = crypto.randomUUID();
      await txn.put("lease", { id, expiresAt: now + LEASE_DURATION_MS } satisfies ExchangeLease);
      return { acquired: true, id };
    });
  }

  async release(id: string): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<ExchangeLease>("lease");
      // A delayed release from an expired lease must never delete the next
      // request's lease.
      if (current?.id === id) await txn.delete("lease");
    });
  }
}
