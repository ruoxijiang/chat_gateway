// T7.3 — workers-oauth-provider stores authorization codes in KV, whose
// read/check/write sequence has no compare-and-set operation. This DO owns a
// short-lived lease for one SHA-256(code) name so only one Worker invocation
// can enter that sequence at a time. The caller still executes the provider
// against its own OAUTH_KV binding, avoiding cross-isolate KV aliasing.
import { DurableObject } from "cloudflare:workers";

const LEASE_DURATION_MS = 30_000;
// A consent can live for ten minutes. Grant replacement is serialized for
// that whole window, rather than the short token-exchange window, so two
// browser tabs cannot independently mint simultaneous grants for one app.
const GRANT_REPLACEMENT_LEASE_DURATION_MS = 10 * 60_000;

interface ExchangeLease {
  id: string;
  expiresAt: number;
}

interface ConsentClaim {
  claimedAt: number;
}

export type OAuthCodeLease =
  | { acquired: true; id: string }
  | { acquired: false; retryAfterMs: number };

export class OAuthCodeExchangeDO extends DurableObject<Env> {
  async acquire(): Promise<OAuthCodeLease> {
    return this.acquireFor(LEASE_DURATION_MS);
  }

  async acquireGrantReplacement(): Promise<OAuthCodeLease> {
    return this.acquireFor(GRANT_REPLACEMENT_LEASE_DURATION_MS);
  }

  private async acquireFor(leaseDurationMs: number): Promise<OAuthCodeLease> {
    return this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const current = await txn.get<ExchangeLease>("lease");
      if (current && current.expiresAt > now) {
        return { acquired: false, retryAfterMs: current.expiresAt - now };
      }
      const id = crypto.randomUUID();
      await txn.put("lease", { id, expiresAt: now + leaseDurationMs } satisfies ExchangeLease);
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

  /** A pending consent has a different failure model from a token exchange:
   * once a human decision begins, retrying it can mint another authorization
   * code. Claim it permanently before provider/D1 work, rather than using an
   * expiring mutex. If that work fails, the safe recovery is a new
   * `/authorize` request with a fresh opaque consent id. Each consent uses a
   * distinct DO name, so this terminal marker cannot affect another request. */
  async claimConsent(): Promise<boolean> {
    return this.ctx.storage.transaction(async (txn) => {
      if (await txn.get<ConsentClaim>("consent-claim")) return false;
      await txn.put("consent-claim", { claimedAt: Date.now() } satisfies ConsentClaim);
      return true;
    });
  }
}
