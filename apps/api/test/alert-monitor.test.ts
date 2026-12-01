import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { cloudflareMetricSource, runAlertMonitor, type AlertMetricSource, type AlertMonitorEnv } from "../src/alert-monitor.js";

const sent: EmailMessageBuilder[] = [];

const metrics: AlertMetricSource = {
  async dlqDepths() {
    return [{ name: "chat-gateway-inbound-dlq-dev", depth: 1 }];
  },
  async doDurationMs() {
    // One continuously active hour projects to about 0.98× §4.2's monthly
    // budget, deliberately above T11.3's 80% alert threshold.
    return [{ clientId: "duration-client", durationMs: 60 * 60_000 }];
  },
};

function monitorEnv(overrides: Partial<AlertMonitorEnv> = {}): AlertMonitorEnv {
  return {
    DB: env.DB,
    ALERT_EMAIL: {
      async send(message) {
        sent.push(message as EmailMessageBuilder);
        return { messageId: `mail-${sent.length}` };
      },
    },
    ALERT_FROM: "watchdog@worker.gtkrab.com",
    ALERT_TO: "rjiang@lazycakestudios.net",
    ALERT_ENVIRONMENT: "dev",
    ALERT_METRICS_DATASET: "chat_gateway_observability_dev",
    ...overrides,
  };
}

beforeEach(async () => {
  sent.length = 0;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM alert_deliveries"),
    env.DB.prepare("DELETE FROM inbound_media_rejections"),
    env.DB.prepare("DELETE FROM clients"),
    env.DB.prepare("DELETE FROM users"),
  ]);
  const now = Date.now();
  await env.DB.prepare("INSERT INTO users (id, email, is_admin, created_at, updated_at) VALUES (?, ?, 0, ?, ?)")
    .bind("alert-owner", "alert-owner@example.test", now, now).run();
  await env.DB.prepare("INSERT INTO clients (id, user_id, platform, status, allow_from, consecutive_failures, created_at, updated_at) VALUES (?, ?, 'wechat', 'connected', '[]', 3, ?, ?)")
    .bind("failure-client", "alert-owner", now, now).run();
});

describe("T11.3 scheduled alert monitor", () => {
  it("delivers all three synthetic conditions with their runbook entries and deduplicates an unchanged condition", async () => {
    await runAlertMonitor(monitorEnv(), { metrics, now: () => 1_780_000_000_000 });
    expect(sent).toHaveLength(3);
    expect(sent.map((message) => message.subject)).toEqual(expect.arrayContaining([
      "[Chat Gateway] client_failures",
      "[Chat Gateway] dlq_depth",
      "[Chat Gateway] do_duration",
    ]));
    for (const message of sent) {
      expect(message.from).toBe("watchdog@worker.gtkrab.com");
      expect(message.to).toBe("rjiang@lazycakestudios.net");
      expect(message.text).toContain("Runbook: docs/runbooks/alerts.md#");
    }

    await runAlertMonitor(monitorEnv(), { metrics, now: () => 1_780_000_000_000 + 60_000 });
    expect(sent).toHaveLength(3);

    const recovered: AlertMetricSource = {
      async dlqDepths() { return [{ name: "chat-gateway-inbound-dlq-dev", depth: 0 }]; },
      async doDurationMs() { return [{ clientId: "duration-client", durationMs: 0 }]; },
    };
    await env.DB.prepare("UPDATE clients SET consecutive_failures = 0 WHERE id = 'failure-client'").run();
    await runAlertMonitor(monitorEnv(), { metrics: recovered, now: () => 1_780_000_000_000 + 120_000 });
    await env.DB.prepare("UPDATE clients SET consecutive_failures = 3 WHERE id = 'failure-client'").run();
    await runAlertMonitor(monitorEnv(), { metrics, now: () => 1_780_000_000_000 + 180_000 });
    expect(sent).toHaveLength(6);
  });

  it("retains a DLQ alert when Analytics Engine is unavailable", async () => {
    const partial: AlertMetricSource = {
      async dlqDepths() { return [{ name: "chat-gateway-inbound-dlq-dev", depth: 1 }]; },
      async doDurationMs() { throw new Error("simulated Analytics Engine outage"); },
    };
    await env.DB.prepare("UPDATE clients SET consecutive_failures = 0 WHERE id = 'failure-client'").run();
    await runAlertMonitor(monitorEnv(), { metrics: partial, now: () => 1_780_000_000_000 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("[Chat Gateway] dlq_depth");
  });

  it("suppresses only DLQ-depth email when the deployment explicitly disables it", async () => {
    await runAlertMonitor(monitorEnv({ ALERT_DLQ_DEPTH_ENABLED: "false" }), {
      metrics,
      now: () => 1_780_000_000_000,
    });
    expect(sent.map((message) => message.subject)).toEqual(expect.arrayContaining([
      "[Chat Gateway] client_failures",
      "[Chat Gateway] do_duration",
    ]));
    expect(sent.map((message) => message.subject)).not.toContain("[Chat Gateway] dlq_depth");
    expect(sent).toHaveLength(2);
  });

  it("atomically claims each alert when scheduled executions overlap", async () => {
    await Promise.all([
      runAlertMonitor(monitorEnv(), { metrics, now: () => 1_780_000_000_000 }),
      runAlertMonitor(monitorEnv(), { metrics, now: () => 1_780_000_000_000 }),
    ]);
    expect(sent).toHaveLength(3);
  });

  it("discovers a target DLQ on a later Cloudflare Queue API page", async () => {
    const calls: string[] = [];
    const source = cloudflareMetricSource({
      ...monitorEnv(),
      ALERT_METRICS_ACCOUNT_ID: "account-id",
      ALERT_METRICS_API_TOKEN: "token",
    }, async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/queues?page=1")) return Response.json({
        success: true,
        result: [{ queue_id: "inbound", queue_name: "chat-gateway-inbound-dlq-dev" }],
        result_info: { page: 1, total_pages: 2 },
      });
      if (url.includes("/queues?page=2")) return Response.json({
        success: true,
        result: [
          { queue_id: "outbound", queue_name: "chat-gateway-outbound-dlq-dev" },
          { queue_id: "events", queue_name: "chat-gateway-client-events-dlq-dev" },
        ],
        result_info: { page: 2, total_pages: 2 },
      });
      return Response.json({ success: true, result: { backlog_count: 0 } });
    });
    expect(source).toBeDefined();
    await expect(source!.dlqDepths()).resolves.toEqual(expect.arrayContaining([
      { name: "chat-gateway-inbound-dlq-dev", depth: 0 },
      { name: "chat-gateway-outbound-dlq-dev", depth: 0 },
      { name: "chat-gateway-client-events-dlq-dev", depth: 0 },
    ]));
    expect(calls.some((url) => url.includes("/queues?page=2"))).toBe(true);
  });

  it("queries the configured Analytics Engine dataset and maps duration samples", async () => {
    let query = "";
    const source = cloudflareMetricSource({
      ...monitorEnv(),
      ALERT_METRICS_ACCOUNT_ID: "account-id",
      ALERT_METRICS_API_TOKEN: "token",
    }, async (_input, init) => {
      query = String(init?.body);
      return Response.json({ data: [{ client_id: "duration-client", duration_ms: 1234 }] });
    });
    await expect(source!.doDurationMs()).resolves.toEqual([{ clientId: "duration-client", durationMs: 1234 }]);
    expect(query).toContain("FROM chat_gateway_observability_dev");
    expect(query).toContain("blob1 = 'do_alarm_duration'");
  });

  it("reports a non-JSON Analytics Engine error without masking its cause", async () => {
    const source = cloudflareMetricSource({
      ...monitorEnv(),
      ALERT_METRICS_ACCOUNT_ID: "account-id",
      ALERT_METRICS_API_TOKEN: "token",
    }, async () => new Response("Input was rejected by the SQL parser", { status: 400 }));
    await expect(source!.doDurationMs()).rejects.toThrow("HTTP 400): Input was rejected by the SQL parser");
  });
});
