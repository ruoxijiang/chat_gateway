import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { getClient, updateClientStatus, updateClientHealth } from "@chat-gateway/core";
import { runAlertMonitor, type AlertMetricSource, type AlertMonitorEnv } from "../src/alert-monitor.js";

const sent: EmailMessageBuilder[] = [];
const quietMetrics: AlertMetricSource = { dlqDepths: async () => [], doDurationMs: async () => [] };
const monitorEnv = (overrides: Partial<AlertMonitorEnv> = {}): AlertMonitorEnv => ({
  DB: env.DB, ALERT_EMAIL: { send: async message => { sent.push(message as EmailMessageBuilder); return { messageId: `mail-${sent.length}` }; } },
  ALERT_FROM: "alerts@example.test", ALERT_TO: "owner@example.test", ALERT_ENVIRONMENT: "dev", ALERT_METRICS_DATASET: "test", ...overrides,
});
let now: number;
beforeEach(async () => {
  now = Date.now(); sent.length = 0;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM alert_deliveries"), env.DB.prepare("DELETE FROM inbound_media_rejections"),
    env.DB.prepare("DELETE FROM clients"), env.DB.prepare("DELETE FROM users"),
  ]);
  await env.DB.prepare("INSERT INTO users (id,email,created_at,updated_at) VALUES ('owner','owner@example.test',?,?)").bind(now, now).run();
  await env.DB.prepare("INSERT INTO clients (id,user_id,platform,status,created_at,updated_at,polling_started_at) VALUES ('client','owner','wechat','connected',?,?,?)").bind(now - 30 * 60_000, now, now - 30 * 60_000).run();
});
const run = (time = now, overrides: Partial<AlertMonitorEnv> = {}) => runAlertMonitor(monitorEnv(overrides), { metrics: quietMetrics, now: () => time });

describe("Cloudflare scheduled polling alerts", () => {
  it("reports stalled polling with zero errors, deduplicates, and re-alerts after recovery", async () => {
    await run();
    expect(sent.map(mail => mail.subject)).toEqual(["[Chat Gateway] poll_stalled"]);
    expect(sent[0]?.text).toContain("never");
    await run(now + 60_000); expect(sent).toHaveLength(1);
    await env.DB.prepare("UPDATE clients SET last_successful_poll_at = ?").bind(now + 60_000).run();
    await run(now + 120_000); expect(sent).toHaveLength(1);
    await run(now + 17 * 60_000); expect(sent).toHaveLength(2);
  });
  it("claims overlapping stale-poll emails atomically and retries rejected deliveries", async () => {
    let attempts = 0;
    await run(now, { ALERT_EMAIL: { send: async () => { attempts++; throw new Error("email unavailable"); } } });
    expect(attempts).toBe(1); expect(sent).toHaveLength(0);
    await Promise.all([run(), run()]);
    expect(sent.map(mail => mail.subject)).toEqual(["[Chat Gateway] poll_stalled"]);
  });
  it("delivers D1 evidence before an external metrics request can hang", async () => {
    let entered: () => void = () => undefined, release: () => void = () => undefined;
    const reachedMetrics = new Promise<void>(resolve => { entered = resolve; });
    const pendingMetrics = new Promise<[]>(resolve => { release = () => resolve([]); });
    const work = runAlertMonitor(monitorEnv(), { now: () => now, metrics: {
      dlqDepths: () => { entered(); return pendingMetrics; }, doDurationMs: async () => [],
    } });
    await reachedMetrics;
    try { expect(sent.map(mail => mail.subject)).toEqual(["[Chat Gateway] poll_stalled"]); }
    finally { release(); await work; }
  });
  it("reports repeated size errors without putting raw provider text into email", async () => {
    await env.DB.prepare("UPDATE clients SET last_successful_poll_at=?, consecutive_failures=187,last_error_code=?").bind(now, "inbound WeChat media exceeds the 10 MiB hard limit").run();
    await run();
    expect(sent[0]?.subject).toContain("client_failures");
    expect(sent[0]?.text).toContain("media_too_large"); expect(sent[0]?.text).toContain("187");
    await env.DB.prepare("UPDATE clients SET last_error_code='private provider payload with token'").run();
    await run(now + 6 * 60 * 60_000 + 1);
    expect(sent.every(mail => !mail.text?.includes("private provider payload"))).toBe(true);
  });
  it.each(["pairing", "disconnected", "needs_reauth"])("does not treat %s as a stuck active poller", async status => {
    await env.DB.prepare("UPDATE clients SET status=?,consecutive_failures=10").bind(status).run();
    await run(); expect(sent).toHaveLength(0);
  });
  it("excludes disabled owners", async () => {
    await env.DB.prepare("UPDATE users SET disabled=1").run();
    await run(); expect(sent).toHaveLength(0);
  });
  it("keeps a separate reconnect grace anchor that failing health writes cannot extend", async () => {
    await updateClientStatus(env.DB, "client", "disconnected", now);
    await updateClientStatus(env.DB, "client", "connected", now + 1);
    await run(now + 60_000); expect(sent).toHaveLength(0);
    await updateClientStatus(env.DB, "client", "connected", now + 5 * 60_000);
    await updateClientHealth(env.DB, "client", { last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: now + 20 * 60_000 });
    expect((await getClient(env.DB, "client"))?.polling_started_at).toBe(now + 1);
    await run(now + 20 * 60_000); expect(sent[0]?.subject).toContain("poll_stalled");
  });
  it("uses a deployment threshold and fails closed on malformed values", async () => {
    await run(now, { ALERT_POLL_STALE_AFTER_MINUTES: "60" }); expect(sent).toHaveLength(0);
    await run(now, { ALERT_POLL_STALE_AFTER_MINUTES: "0" }); expect(sent[0]?.subject).toContain("poll_stalled");
  });
  it("does not lose incident alerts during a separate polling-query outage", async () => {
    await env.DB.prepare("INSERT INTO inbound_media_rejections VALUES ('client','oversize','file','media_too_large',?)").bind(now).run();
    const db = {
      prepare(sql: string) { if (sql.includes("COALESCE(c.polling_started_at")) throw new Error("polling query unavailable"); return env.DB.prepare(sql); },
      batch: env.DB.batch.bind(env.DB),
    } as D1Database;
    await run(now, { DB: db });
    expect(sent.map(mail => mail.subject)).toEqual(["[Chat Gateway] inbound_media_rejected"]);
  });
  it("deduplicates rejection incidents for the full observation window, then reports a new incident", async () => {
    await updateClientStatus(env.DB, "client", "disconnected", now);
    await env.DB.prepare("INSERT INTO inbound_media_rejections VALUES ('client','oversize','file','media_too_large',?)").bind(now).run();
    await run(); expect(sent[0]?.subject).toBe("[Chat Gateway] inbound_media_rejected");
    expect(sent[0]?.text).toContain("10 MiB");
    await run(now + 6 * 60 * 60_000 + 1); expect(sent).toHaveLength(1);
    const later = now + 24 * 60 * 60_000 + 1;
    await run(later); expect(sent).toHaveLength(1);
    await env.DB.prepare("INSERT INTO inbound_media_rejections VALUES ('client','new-oversize','image','media_too_large',?)").bind(later).run();
    await run(later); expect(sent).toHaveLength(2);
  });
});
