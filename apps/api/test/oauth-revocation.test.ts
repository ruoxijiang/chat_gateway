import { env } from "cloudflare:workers";
import { insertOAuthClient, insertOAuthGrant, insertUser } from "@chat-gateway/core";
import {
  createManagedUser,
  deactivateManagedUser,
  denyActiveUserGrants,
  reactivateManagedUser,
  resetManagedUserPassword,
  KvSessionProvider,
} from "@chat-gateway/core/auth";
import { afterEach, describe, expect, it } from "vitest";
import { reconcileOAuthRevocations } from "../src/oauth-revocation.js";

async function seedGrant(): Promise<{ actorId: string; userId: string; grantId: string }> {
  const now = Date.now();
  const actorId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const grantId = crypto.randomUUID();
  const clientId = `https://mcp.example/${crypto.randomUUID()}`;
  await insertUser(env.DB, { id: actorId, email: `${actorId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
  await insertUser(env.DB, { id: userId, email: `${userId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
  await insertOAuthClient(env.DB, { id: clientId, name: "Test MCP app", redirect_uris: "[]", created_at: now });
  await insertOAuthGrant(env.DB, {
    id: grantId, oauth_client_id: clientId, user_id: userId, session_version: 1, scopes: '["clients:read"]', created_at: now, revoked_at: null,
  });
  return { actorId, userId, grantId };
}

describe("T14.2 OAuth revocation reconciliation", () => {
  // Workerd storage is shared by test cases in this file. Mark prior jobs
  // terminal so a later bounded reconciler test observes only its own job.
  afterEach(async () => {
    await env.DB.prepare("UPDATE oauth_revocation_jobs SET completed_at = ? WHERE completed_at IS NULL")
      .bind(Date.now()).run();
  });

  it("denies a user's D1 grant before provider cleanup and records redacted durable work", async () => {
    const { actorId, userId, grantId } = await seedGrant();
    const now = 1_790_000_000_000;

    await expect(denyActiveUserGrants(env.DB, actorId, userId, "user_disabled", now)).resolves.toEqual([grantId]);

    await expect(env.DB.prepare("SELECT revoked_at FROM oauth_grants WHERE id = ?").bind(grantId).first())
      .resolves.toEqual({ revoked_at: now });
    await expect(env.DB.prepare("SELECT reason, requested_at, attempts, completed_at, last_error_code FROM oauth_revocation_jobs WHERE grant_id = ?").bind(grantId).first())
      .resolves.toEqual({ reason: "user_disabled", requested_at: now, attempts: 0, completed_at: null, last_error_code: null });
    const event = await env.DB.prepare("SELECT actor_user_id, action, target_user_id, target_grant_id, detail FROM admin_events WHERE target_grant_id = ?")
      .bind(grantId).first<{ actor_user_id: string; action: string; target_user_id: string; target_grant_id: string; detail: string }>();
    expect(event).toEqual({ actor_user_id: actorId, action: "oauth_grant_revoked", target_user_id: userId, target_grant_id: grantId, detail: "user_disabled" });
    expect(Object.keys(event ?? {})).toEqual(["actor_user_id", "action", "target_user_id", "target_grant_id", "detail"]);
  });

  it("retries a failed provider revoke without reopening the D1 grant", async () => {
    const { actorId, userId, grantId } = await seedGrant();
    const now = 1_790_000_100_000;
    await denyActiveUserGrants(env.DB, actorId, userId, "password_reset", now);

    await expect(reconcileOAuthRevocations(env.DB, { revokeGrant: async () => { throw new Error("provider offline"); } }, now))
      .resolves.toEqual({ completed: 0, failed: 1 });
    await expect(env.DB.prepare("SELECT revoked_at FROM oauth_grants WHERE id = ?").bind(grantId).first())
      .resolves.toEqual({ revoked_at: now });
    await expect(env.DB.prepare("SELECT attempts, next_attempt_at, completed_at, last_error_code FROM oauth_revocation_jobs WHERE grant_id = ?").bind(grantId).first())
      .resolves.toEqual({ attempts: 1, next_attempt_at: now + 60_000, completed_at: null, last_error_code: "provider_revocation_failed" });
  });

  it("completes provider cleanup with the grant's persisted owner", async () => {
    const { actorId, userId, grantId } = await seedGrant();
    const now = 1_790_000_200_000;
    await denyActiveUserGrants(env.DB, actorId, userId, "user_request", now);
    const calls: Array<[string, string]> = [];

    await expect(reconcileOAuthRevocations(env.DB, {
      revokeGrant: async (receivedGrantId, receivedUserId) => { calls.push([receivedGrantId, receivedUserId]); },
    }, now)).resolves.toEqual({ completed: 1, failed: 0 });

    expect(calls).toEqual([[grantId, userId]]);
    await expect(env.DB.prepare("SELECT attempts, completed_at, last_error_code FROM oauth_revocation_jobs WHERE grant_id = ?").bind(grantId).first())
      .resolves.toEqual({ attempts: 1, completed_at: now, last_error_code: null });
  });

  it("creates only normal users and records lifecycle actions without passwords", async () => {
    const actorId = crypto.randomUUID();
    const now = 1_790_000_300_000;
    await insertUser(env.DB, { id: actorId, email: `${actorId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
    const created = await createManagedUser(env.DB, actorId, `  ${crypto.randomUUID()}@example.test `, "initial-password", now);
    expect(created).toEqual(expect.objectContaining({ disabled: false, createdAt: now, updatedAt: now }));
    expect(await createManagedUser(env.DB, actorId, "not-an-email", "initial-password", now)).toBeNull();
    expect(await createManagedUser(env.DB, actorId, `${crypto.randomUUID()}@example.test`, "short", now)).toBeNull();
    expect(await createManagedUser(env.DB, actorId, created!.email, "another-password", now)).toBeNull();
    const session = await new KvSessionProvider(env.SESSIONS, env.DB).authenticate({ email: created!.email, password: "initial-password" });
    expect(await resetManagedUserPassword(env.DB, actorId, created!.id, "reset-password", now + 1)).toBe(true);
    expect(await new KvSessionProvider(env.SESSIONS, env.DB).validate(session.sessionId)).toBeNull();
    const connectedClientId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO clients (id,user_id,platform,status,polling_started_at,created_at,updated_at) VALUES (?,?,'wechat','connected',?,?,?)")
      .bind(connectedClientId, created!.id, now, now, now).run();
    expect(await deactivateManagedUser(env.DB, actorId, created!.id, now + 2)).toBe(true);
    await expect(env.DB.prepare("SELECT status,polling_started_at FROM clients WHERE id=?").bind(connectedClientId).first())
      .resolves.toEqual({ status: "disconnected", polling_started_at: null });
    expect(await reactivateManagedUser(env.DB, actorId, created!.id, now + 3)).toBe(true);
    const events = await env.DB.prepare("SELECT action, detail FROM admin_events WHERE target_user_id = ? ORDER BY occurred_at, id")
      .bind(created!.id).all<{ action: string; detail: string | null }>();
    expect(events.results.map((event) => event.action)).toEqual([
      "user_created", "user_password_reset", "user_deactivated", "user_reactivated",
    ]);
    expect(events.results.every((event) => event.detail === null)).toBe(true);

    const adminId = crypto.randomUUID();
    await insertUser(env.DB, { id: adminId, email: `${adminId}@example.test`, is_admin: 1, created_at: now, updated_at: now });
    expect(await resetManagedUserPassword(env.DB, actorId, adminId, "reset-password", now)).toBe(false);
    expect(await deactivateManagedUser(env.DB, actorId, adminId, now)).toBe(false);
    expect(await reactivateManagedUser(env.DB, actorId, adminId, now)).toBe(false);
  });
});
