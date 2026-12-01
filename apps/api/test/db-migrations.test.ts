import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("migrations smoke", () => {
  it("applied all 19 tables from contracts/schema.sql", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'd1_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    ).all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual([
      "admin_events",
      "alert_deliveries",
      "attachments",
      "audit_log",
      "clients",
      "contacts_cache",
      "conversations",
      "inbound_media_rejections",
      "media_download_sessions",
      "media_upload_sessions",
      "messages",
      "oauth_client_user_preferences",
      "oauth_clients",
      "oauth_grant_clients",
      "oauth_grants",
      "oauth_revocation_jobs",
      "user_disclosure_acks",
      "users",
      "webhook_subscriptions",
    ]);
  });

  it("is idempotent — re-applying does not error or duplicate the migration record", async () => {
    // test/apply-migrations.ts (setupFiles) already applied it once for this
    // file; applying again here is the "run provisioning twice" half of
    // T2.4's idempotency requirement.
    await expect(applyD1Migrations(env.DB, env.TEST_MIGRATIONS)).resolves.toBeUndefined();

    const { results } = await env.DB.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{
      name: string;
    }>();
    expect(results).toEqual([
      { name: "0001_init.sql" },
      { name: "0002_clients_label.sql" },
      { name: "0003_messages_caption.sql" },
      { name: "0004_users_password_hash.sql" },
      { name: "0005_users_disabled.sql" },
      { name: "0006_users_single_admin_index.sql" },
      { name: "0007_conversation_reply_target.sql" },
      { name: "0008_clients_send_rate_limit.sql" },
      { name: "0009_alert_deliveries.sql" },
      { name: "0010_management_user_lifecycle.sql" },
      { name: "0011_wechat_direct_reply_identity.sql" },
      { name: "0012_oauth_client_user_preferences.sql" },
      { name: "0013_media_upload_sessions_and_filenames.sql" },
      { name: "0014_outbound_delivery_failure.sql" },
      { name: "0015_inbound_media_rejections.sql" },
      { name: "0016_clients_polling_started_at.sql" },
      { name: "0017_media_download_sessions.sql" },
    ]);
  });
});
