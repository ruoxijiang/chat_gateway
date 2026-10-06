import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { disableWebhookSubscription, insertClient, insertUser, insertWebhookSubscription } from "@chat-gateway/core";
import { beforeEach, describe, expect, it } from "vitest";
import { attachWebhookSubscription, detachWebhookSubscription, disableFailedWebhookSubscriptionsAndSync } from "../src/webhook-subscriptions.js";

let userId: string;
let clientId: string;

async function seedClient(connect = true) {
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.com`, is_admin: 0, created_at: now, updated_at: now });
  await insertClient(env.DB, {
    id: clientId, user_id: userId, platform: "wechat", status: "pairing", label: null,
    credential_blob: new TextEncoder().encode("fake-ciphertext").buffer as ArrayBuffer, key_id: "v1",
    ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]",
    last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null,
    created_at: now, updated_at: now,
  });
  const stub = env.CLIENT_SESSION.getByName(clientId);
  if (connect) await expect(stub.connectClient({ clientId, reason: "user_request" })).resolves.toMatchObject({ ok: true });
  return stub;
}

beforeEach(() => {
  userId = crypto.randomUUID();
  clientId = crypto.randomUUID();
});

describe("T6.2 webhook subscription interest wiring", () => {
  it("moves an owner's idle client to hot cadence on attach, then back to idle on final removal", async () => {
    const stub = await seedClient();
    expect(await stub.getHealth({ clientId })).toMatchObject({ ok: true, health: { pollTier: "idle" } });

    const subscriptionId = crypto.randomUUID();
    await attachWebhookSubscription({ DB: env.DB, CLIENT_SESSION: env.CLIENT_SESSION }, {
      id: subscriptionId, user_id: userId, url: "https://hooks.example/interest", secret: "whsec", events: "[\"message.received\"]", active: 1, created_at: Date.now(),
    });
    expect(await stub.getHealth({ clientId })).toMatchObject({ ok: true, health: { pollTier: "hot" } });
    await runDurableObjectAlarm(stub);
    const hot = await stub.getHealth({ clientId });
    expect(hot).toMatchObject({ ok: true, health: { pollTier: "hot" } });
    if (!hot.ok) throw new Error("unreachable");
    expect(hot.health.nextPollAt! - Date.now()).toBeLessThan(50_000);

    await detachWebhookSubscription({ DB: env.DB, CLIENT_SESSION: env.CLIENT_SESSION }, subscriptionId);
    expect(await stub.getHealth({ clientId })).toMatchObject({ ok: true, health: { pollTier: "idle" } });
    await runDurableObjectAlarm(stub);
    const idle = await stub.getHealth({ clientId });
    expect(idle).toMatchObject({ ok: true, health: { pollTier: "idle" } });
    if (!idle.ok) throw new Error("unreachable");
    expect(idle.health.nextPollAt! - Date.now()).toBeGreaterThan(50_000);
    expect(idle.health.nextPollAt! - Date.now()).toBeLessThan(90_000);
  });

  it("records attachment interest on a cold client so its first connect is already hot", async () => {
    const stub = await seedClient(false);
    await attachWebhookSubscription({ DB: env.DB, CLIENT_SESSION: env.CLIENT_SESSION }, {
      id: crypto.randomUUID(), user_id: userId, url: "https://hooks.example/cold", secret: "whsec", events: "[\"message.received\"]", active: 1, created_at: Date.now(),
    });
    await expect(stub.connectClient({ clientId, reason: "user_request" })).resolves.toMatchObject({ ok: true });
    expect(await stub.getHealth({ clientId })).toMatchObject({ ok: true, health: { pollTier: "hot" } });
  });

  it("cools clients when the final endpoint is automatically disabled", async () => {
    const stub = await seedClient();
    const subscriptionId = crypto.randomUUID();
    await attachWebhookSubscription({ DB: env.DB, CLIENT_SESSION: env.CLIENT_SESSION }, {
      id: subscriptionId, user_id: userId, url: "https://hooks.example/failing", secret: "whsec", events: "[\"message.received\"]", active: 1, created_at: Date.now(),
    });
    await disableFailedWebhookSubscriptionsAndSync({ DB: env.DB, CLIENT_SESSION: env.CLIENT_SESSION }, [subscriptionId]);
    expect(await stub.getHealth({ clientId })).toMatchObject({ ok: true, health: { pollTier: "idle" } });
  });

  it("reconciles stale attached interest after a lifecycle fan-out failure", async () => {
    const stub = await seedClient();
    const subscriptionId = crypto.randomUUID();
    await attachWebhookSubscription({ DB: env.DB, CLIENT_SESSION: env.CLIENT_SESSION }, {
      id: subscriptionId, user_id: userId, url: "https://hooks.example/lost-fanout", secret: "whsec", events: "[\"message.received\"]", active: 1, created_at: Date.now(),
    });
    // Model the exact partial-failure window: the D1 disable commits but the
    // following setWebhookInterest(false) RPC is lost. Let the now-stale hot
    // state arm its normal short poll before recovery observes D1.
    await runDurableObjectAlarm(stub);
    await disableWebhookSubscription(env.DB, subscriptionId);
    const recovered = await stub.getHealth({ clientId });
    expect(recovered).toMatchObject({ ok: true, health: { pollTier: "idle" } });
    if (!recovered.ok) throw new Error("unreachable");
    expect(recovered.health.nextPollAt! - Date.now()).toBeGreaterThan(50_000);
    await runDurableObjectAlarm(stub);
    const rearmed = await stub.getHealth({ clientId });
    expect(rearmed).toMatchObject({ ok: true, health: { pollTier: "idle" } });
    if (!rearmed.ok) throw new Error("unreachable");
    expect(rearmed.health.nextPollAt! - Date.now()).toBeGreaterThan(50_000);
  });

  it("recovers a lost attach fan-out onto hot cadence", async () => {
    const stub = await seedClient();
    // The D1 insert succeeded but its following DO RPC was lost.
    await insertWebhookSubscription(env.DB, {
      id: crypto.randomUUID(), user_id: userId, url: "https://hooks.example/lost-attach", secret: "whsec", events: "[\"message.received\"]", active: 1, created_at: Date.now(),
    });
    const recovered = await stub.getHealth({ clientId });
    expect(recovered).toMatchObject({ ok: true, health: { pollTier: "hot" } });
    if (!recovered.ok) throw new Error("unreachable");
    expect(recovered.health.nextPollAt! - Date.now()).toBeLessThan(50_000);
  });
});
