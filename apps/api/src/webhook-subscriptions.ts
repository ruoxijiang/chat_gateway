// T6.2 — this is the single production lifecycle seam for internally
// provisioned webhook subscriptions. C1.2 intentionally exposes no public
// subscription-management route yet, so callers (an operator provisioner
// today; a future authenticated route without a contract change) must use
// these functions rather than writing webhook_subscriptions directly.
import {
  disableWebhookSubscription,
  getWebhookSubscription,
  insertWebhookSubscription,
  listActiveWebhookSubscriptions,
  listClientsForUser,
  type WebhookSubscriptionRow,
} from "@chat-gateway/core";
import { SafeLogger } from "@chat-gateway/core/redact";
import type { ClientSessionDO } from "./client-session-do.js";

export interface WebhookSubscriptionLifecycleEnv {
  DB: D1Database;
  CLIENT_SESSION: DurableObjectNamespace<ClientSessionDO>;
}

const CLIENT_PAGE_SIZE = 100;

async function clientIdsForUser(db: D1Database, userId: string): Promise<string[]> {
  const ids: string[] = [];
  let afterCreatedAt: number | undefined;
  let afterId: string | undefined;
  for (;;) {
    const page = await listClientsForUser(db, userId, { afterCreatedAt, afterId, limit: CLIENT_PAGE_SIZE });
    ids.push(...page.map((client) => client.id));
    if (page.length < CLIENT_PAGE_SIZE) return ids;
    const last = page.at(-1)!;
    afterCreatedAt = last.created_at;
    afterId = last.id;
  }
}

/** Propagates the *effective* attachment state after every add/remove. A
 * user can own multiple subscriptions, but a client only needs one durable
 * boolean: at least one active endpoint keeps it hot. */
export async function syncWebhookInterestForUser(env: WebhookSubscriptionLifecycleEnv, userId: string): Promise<void> {
  const [subscriptions, clientIds] = await Promise.all([
    listActiveWebhookSubscriptions(env.DB, userId),
    clientIdsForUser(env.DB, userId),
  ]);
  const attached = subscriptions.length > 0;
  const outcomes = await Promise.all(clientIds.map(async (clientId) => {
    const result = await env.CLIENT_SESSION.getByName(clientId).setWebhookInterest({ clientId, attached });
    if (!result.ok) throw new Error(`client ${clientId}: ${result.error.code}`);
  }));
  void outcomes;
  SafeLogger.info("webhook subscription interest synchronized", { userId, attached, clientCount: clientIds.length });
}

/** Attach and immediately make every owned connected client hot. The D1 row
 * remains the delivery source of truth; the DO bool is a scheduling cache. */
export async function attachWebhookSubscription(
  env: WebhookSubscriptionLifecycleEnv,
  subscription: WebhookSubscriptionRow,
): Promise<void> {
  await insertWebhookSubscription(env.DB, subscription);
  await syncWebhookInterestForUser(env, subscription.user_id);
}

/** Disable one endpoint and only cool clients down after the final active
 * subscription for that owner disappears. Unknown ids are safely no-ops. */
export async function detachWebhookSubscription(
  env: WebhookSubscriptionLifecycleEnv,
  subscriptionId: string,
): Promise<void> {
  const subscription = await getWebhookSubscription(env.DB, subscriptionId);
  if (!subscription) return;
  await disableWebhookSubscription(env.DB, subscriptionId);
  await syncWebhookInterestForUser(env, subscription.user_id);
}

/** Queue consumers use this on their final failed attempt. Batch the owner
 * sync so auto-disabling several endpoints cannot leave an interest cache
 * stale or multiply unnecessary DO fan-out. */
export async function disableFailedWebhookSubscriptionsAndSync(
  env: WebhookSubscriptionLifecycleEnv,
  subscriptionIds: readonly string[],
): Promise<void> {
  const subscriptions = await Promise.all([...new Set(subscriptionIds)].map((id) => getWebhookSubscription(env.DB, id)));
  const owners = new Set(subscriptions.flatMap((subscription) => subscription ? [subscription.user_id] : []));
  await Promise.all([...new Set(subscriptionIds)].map((id) => disableWebhookSubscription(env.DB, id)));
  await Promise.all([...owners].map((userId) => syncWebhookInterestForUser(env, userId)));
}
