import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

// T2.4: "every FK rejects an orphan." Every REFERENCES in
// contracts/schema.sql (C1.1), exercised — not a hand-picked subset. Uses
// raw SQL rather than the typed repository (packages/core/src/db/
// repository.ts) deliberately: this test is proving the migrated *schema*
// enforces its own constraints (PRAGMA foreign_keys = ON actually takes
// effect on D1, which is the real thing worth not assuming), not exercising
// the repository's API surface.

const BOGUS = "does-not-exist";

let userId: string;
let oauthClientId: string;
let clientId: string;
let conversationId: string;
let oauthGrantId: string;

beforeAll(async () => {
  userId = crypto.randomUUID();
  oauthClientId = crypto.randomUUID();
  clientId = crypto.randomUUID();
  conversationId = crypto.randomUUID();
  oauthGrantId = crypto.randomUUID();
  const now = Date.now();

  await env.DB.prepare(
    "INSERT INTO users (id, email, is_admin, created_at, updated_at) VALUES (?, ?, 0, ?, ?)",
  )
    .bind(userId, `${userId}@example.com`, now, now)
    .run();
  await env.DB.prepare(
    "INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, 'test', '[]', ?)",
  )
    .bind(oauthClientId, now)
    .run();
  await env.DB.prepare(
    "INSERT INTO clients (id, user_id, platform, status, allow_from, consecutive_failures, created_at, updated_at) VALUES (?, ?, 'wechat', 'connected', '[]', 0, ?, ?)",
  )
    .bind(clientId, userId, now, now)
    .run();
  await env.DB.prepare(
    "INSERT INTO conversations (id, client_id, type, external_id, participants, created_at, updated_at) VALUES (?, ?, 'direct', 'seed', '[]', ?, ?)",
  )
    .bind(conversationId, clientId, now, now)
    .run();
  // Needed so the oauth_grant_clients.client_id case below can pair a
  // genuinely valid, already-committed grant_id with a bogus client_id —
  // isolating that FK instead of also tripping grant_id's own constraint.
  await env.DB.prepare(
    "INSERT INTO oauth_grants (id, oauth_client_id, user_id, scopes, created_at) VALUES (?, ?, ?, '[]', ?)",
  )
    .bind(oauthGrantId, oauthClientId, userId, now)
    .run();
});

interface OrphanCase {
  name: string;
  sql: string;
  params: () => unknown[];
}

function cases(): OrphanCase[] {
  const now = () => Date.now();
  return [
    {
      name: "clients.user_id -> users(id)",
      sql: "INSERT INTO clients (id, user_id, platform, status, allow_from, consecutive_failures, created_at, updated_at) VALUES (?, ?, 'wechat', 'connected', '[]', 0, ?, ?)",
      params: () => [crypto.randomUUID(), BOGUS, now(), now()],
    },
    {
      name: "conversations.client_id -> clients(id)",
      sql: "INSERT INTO conversations (id, client_id, type, external_id, participants, created_at, updated_at) VALUES (?, ?, 'direct', 'x', '[]', ?, ?)",
      params: () => [crypto.randomUUID(), BOGUS, now(), now()],
    },
    {
      name: "contacts_cache.client_id -> clients(id)",
      sql: "INSERT INTO contacts_cache (id, client_id, external_id, created_at, updated_at) VALUES (?, ?, 'x', ?, ?)",
      params: () => [crypto.randomUUID(), BOGUS, now(), now()],
    },
    {
      name: "attachments.client_id -> clients(id)",
      sql: "INSERT INTO attachments (id, client_id, r2_key, content_type, size_bytes, created_at) VALUES (?, ?, 'k', 'image/png', 10, ?)",
      params: () => [crypto.randomUUID(), BOGUS, now()],
    },
    {
      name: "messages.conversation_id -> conversations(id)",
      sql: "INSERT INTO messages (id, conversation_id, client_id, direction, content_type, sent_at, status, created_at) VALUES (?, ?, ?, 'outbound', 'text', ?, 'sent', ?)",
      params: () => [crypto.randomUUID(), BOGUS, clientId, now(), now()],
    },
    {
      name: "messages.client_id -> clients(id)",
      sql: "INSERT INTO messages (id, conversation_id, client_id, direction, content_type, sent_at, status, created_at) VALUES (?, ?, ?, 'outbound', 'text', ?, 'sent', ?)",
      params: () => [crypto.randomUUID(), conversationId, BOGUS, now(), now()],
    },
    {
      name: "messages.attachment_id -> attachments(id)",
      sql: "INSERT INTO messages (id, conversation_id, client_id, direction, content_type, attachment_id, sent_at, status, created_at) VALUES (?, ?, ?, 'outbound', 'image', ?, ?, 'sent', ?)",
      params: () => [crypto.randomUUID(), conversationId, clientId, BOGUS, now(), now()],
    },
    {
      name: "oauth_grants.oauth_client_id -> oauth_clients(id)",
      sql: "INSERT INTO oauth_grants (id, oauth_client_id, user_id, scopes, created_at) VALUES (?, ?, ?, '[]', ?)",
      params: () => [crypto.randomUUID(), BOGUS, userId, now()],
    },
    {
      name: "oauth_grants.user_id -> users(id)",
      sql: "INSERT INTO oauth_grants (id, oauth_client_id, user_id, scopes, created_at) VALUES (?, ?, ?, '[]', ?)",
      params: () => [crypto.randomUUID(), oauthClientId, BOGUS, now()],
    },
    {
      name: "oauth_client_user_preferences.user_id -> users(id)",
      sql: "INSERT INTO oauth_client_user_preferences (user_id, oauth_client_id, display_name, updated_at) VALUES (?, ?, 'name', ?)",
      params: () => [BOGUS, oauthClientId, now()],
    },
    {
      name: "oauth_client_user_preferences.oauth_client_id -> oauth_clients(id)",
      sql: "INSERT INTO oauth_client_user_preferences (user_id, oauth_client_id, display_name, updated_at) VALUES (?, ?, 'name', ?)",
      params: () => [userId, BOGUS, now()],
    },
    {
      name: "oauth_grant_clients.grant_id -> oauth_grants(id)",
      sql: "INSERT INTO oauth_grant_clients (grant_id, client_id) VALUES (?, ?)",
      params: () => [BOGUS, clientId],
    },
    {
      name: "oauth_grant_clients.client_id -> clients(id)",
      sql: "INSERT INTO oauth_grant_clients (grant_id, client_id) VALUES (?, ?)",
      // Must pair BOGUS client_id with a genuinely valid, already-committed
      // grant_id (oauthGrantId, seeded in beforeAll) — a fresh/unregistered
      // grant_id would itself be an orphan on oauth_grant_clients.grant_id's
      // own FK, so the insert would fail for the wrong reason and this case
      // would pass even if the client_id FK didn't exist (T2.4 review round 1
      // caught this: the previous version used a fresh grant_id here). The
      // (oauthGrantId, BOGUS) tuple is also distinct from the grant_id case's
      // own (BOGUS, clientId), so no PRIMARY KEY collision between the two.
      params: () => [oauthGrantId, BOGUS],
    },
    {
      name: "audit_log.grant_id -> oauth_grants(id)",
      sql: "INSERT INTO audit_log (actor_type, actor_id, grant_id, action, target_user_id, occurred_at) VALUES ('admin', 'x', ?, 'a', ?, ?)",
      params: () => [BOGUS, userId, now()],
    },
    {
      name: "audit_log.target_user_id -> users(id)",
      sql: "INSERT INTO audit_log (actor_type, actor_id, action, target_user_id, occurred_at) VALUES ('admin', 'x', 'a', ?, ?)",
      params: () => [BOGUS, now()],
    },
    {
      name: "audit_log.target_client_id -> clients(id)",
      sql: "INSERT INTO audit_log (actor_type, actor_id, action, target_user_id, target_client_id, occurred_at) VALUES ('admin', 'x', 'a', ?, ?, ?)",
      params: () => [userId, BOGUS, now()],
    },
    {
      name: "audit_log.conversation_id -> conversations(id)",
      sql: "INSERT INTO audit_log (actor_type, actor_id, action, target_user_id, conversation_id, occurred_at) VALUES ('admin', 'x', 'a', ?, ?, ?)",
      params: () => [userId, BOGUS, now()],
    },
    {
      name: "webhook_subscriptions.user_id -> users(id)",
      sql: "INSERT INTO webhook_subscriptions (id, user_id, url, secret, created_at) VALUES (?, ?, 'https://example.com', 's', ?)",
      params: () => [crypto.randomUUID(), BOGUS, now()],
    },
    {
      name: "user_disclosure_acks.user_id -> users(id)",
      sql: "INSERT INTO user_disclosure_acks (user_id, disclosure_key, text_version, acked_at) VALUES (?, 'k', 'v1', ?)",
      params: () => [BOGUS, now()],
    },
  ];
}

describe("every REFERENCES in contracts/schema.sql rejects an orphan", () => {
  it.each(cases().map((c) => [c.name, c] as const))("%s", async (_name, { sql, params }) => {
    await expect(env.DB.prepare(sql).bind(...params()).run()).rejects.toThrow(
      /FOREIGN KEY constraint failed/i,
    );
  });
});

describe("sanity: the same inserts succeed with a real parent id", () => {
  it("clients.user_id accepts the seeded user", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO clients (id, user_id, platform, status, allow_from, consecutive_failures, created_at, updated_at) VALUES (?, ?, 'wechat', 'connected', '[]', 0, ?, ?)",
      )
        .bind(crypto.randomUUID(), userId, Date.now(), Date.now())
        .run(),
    ).resolves.toBeDefined();
  });
});
