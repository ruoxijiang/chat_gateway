// T7.5 — pending OAuth consent is short-lived server state. The opaque id is
// safe for the UI URL; PKCE, redirect URI, and client parameters stay in KV.
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";

const PREFIX = "pending-consent:";
const TTL_SECONDS = 10 * 60;

export interface PendingConsent {
  requestUrl: string;
  clientId: string;
  requestedScopes: string[];
  createdAt: number;
}

function key(id: string): string {
  return `${PREFIX}${id}`;
}

export async function createPendingConsent(kv: KVNamespace, request: Request, auth: AuthRequest): Promise<string> {
  const id = crypto.randomUUID();
  const pending: PendingConsent = {
    requestUrl: request.url,
    clientId: auth.clientId,
    requestedScopes: [...auth.scope],
    createdAt: Date.now(),
  };
  await kv.put(key(id), JSON.stringify(pending), { expirationTtl: TTL_SECONDS });
  return id;
}

export async function getPendingConsent(kv: KVNamespace, id: string): Promise<PendingConsent | null> {
  const raw = await kv.get(key(id));
  if (!raw) return null;
  try {
    const pending = JSON.parse(raw) as Partial<PendingConsent>;
    if (typeof pending.requestUrl !== "string" || typeof pending.clientId !== "string" || !Array.isArray(pending.requestedScopes)) return null;
    return { requestUrl: pending.requestUrl, clientId: pending.clientId, requestedScopes: pending.requestedScopes.filter((scope): scope is string => typeof scope === "string"), createdAt: typeof pending.createdAt === "number" ? pending.createdAt : 0 };
  } catch {
    return null;
  }
}

export async function deletePendingConsent(kv: KVNamespace, id: string): Promise<void> {
  await kv.delete(key(id));
}
