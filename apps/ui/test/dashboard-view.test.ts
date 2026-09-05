import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { components } from "@chat-gateway/contracts/openapi-types";
import { dashboardRequestPath, dashboardView } from "../public/dashboard.js";
import { proxyDashboardClients } from "../src/dashboard.js";

// T10.1 — these are C1.2-generated wire shapes, not a live API fixture.
// Keeping the UI's fixture typed against the generated contract catches a
// schema rename before a browser gets a misleading status screen.
const connectedClient = {
  id: "b1c1f2f1-2e3a-4a0d-a6cb-9e4ebd0d45d4",
  user_id: "2a61cdf7-3575-4d51-b503-a3fa1feb73a0",
  platform: "wechat",
  status: "connected",
  label: "Alice's WeChat",
  ilink_bot_id: "bot-42",
  ilink_user_id: "wx-user-42",
  allow_from: [],
  last_successful_poll_at: 1_775_680_000_000,
  consecutive_failures: 0,
  last_error_code: null,
  health_updated_at: 1_775_680_010_000,
  poll_tier: "warm",
  capabilities: { roster: false, history: false, typing: true },
  pairing_session_id: null,
  created_at: 1_775_670_000_000,
  updated_at: 1_775_680_010_000,
} satisfies components["schemas"]["Client"];

describe("T10.1 dashboard view", () => {
  it("renders the C1.2 client label, connection status, and healthy poll state", () => {
    const view = dashboardView({ data: [connectedClient], has_more: false, next_cursor: null });

    expect(view.heading).toBe("Your clients");
    expect(view.emptyMessage).toBeNull();
    expect(view.clients).toEqual([
      expect.objectContaining({
        id: connectedClient.id,
        label: "Alice's WeChat",
        status: "Connected",
        statusTone: "connected",
        health: "Healthy — last poll succeeded",
        pollTier: "Warm polling",
      }),
    ]);
  });

  it("makes a stale/error health state distinguishable from its connection status", () => {
    const view = dashboardView({
      data: [{ ...connectedClient, status: "needs_reauth", label: null, consecutive_failures: 3, last_error_code: "-14" }],
      has_more: false,
      next_cursor: null,
    });

    expect(view.clients[0]).toMatchObject({
      label: "WeChat client",
      status: "Needs reauthentication",
      health: "Needs attention — 3 consecutive failures (error -14)",
    });
  });

  it("shows distinct exact and fixed-clock relative freshness facts", () => {
    const view = dashboardView({ data: [connectedClient], has_more: false, next_cursor: null }, connectedClient.health_updated_at + 65_000);
    expect(view.clients[0]!.lastPoll).toMatchObject({ text: expect.stringContaining("1m ago"), dateTime: new Date(connectedClient.last_successful_poll_at).toISOString() });
    expect(view.clients[0]!.healthUpdated).toMatchObject({ text: expect.stringContaining("1m ago"), dateTime: new Date(connectedClient.health_updated_at).toISOString() });
    const never = dashboardView({ data: [{ ...connectedClient, last_successful_poll_at: null, health_updated_at: null }], has_more: false, next_cursor: null }, 1);
    expect(never.clients[0]).toMatchObject({ lastPoll: { text: "Last successful poll: never", dateTime: null }, healthUpdated: { text: "Health updated: never", dateTime: null } });
    const unknown = dashboardView({ data: [{ ...connectedClient, last_successful_poll_at: undefined }], has_more: false, next_cursor: null }, 1);
    expect(unknown.clients[0]!.lastPoll).toEqual({ text: "Last successful poll: unknown", dateTime: null });
  });

  it("renders an explicit empty state", () => {
    expect(dashboardView({ data: [], has_more: false, next_cursor: null })).toMatchObject({
      clients: [],
      emptyMessage: "No connected accounts yet.",
    });
  });

  it("retains the C1.2 cursor when another page is available, so the UI can list every owned client", () => {
    const view = dashboardView({ data: [connectedClient], has_more: true, next_cursor: "opaque-next-page" });
    expect(view.nextCursor).toBe("opaque-next-page");
    expect(dashboardRequestPath(view.nextCursor)).toBe("/api/clients?cursor=opaque-next-page");
  });
});

describe("T10.1 dashboard session bridge", () => {
  it("routes the browser's same-origin /api/clients request through the fixture-backed API binding", async () => {
    const response = await SELF.fetch("https://example.com/api/clients", { headers: { cookie: "cg_session=fixture-session" } });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ data: [expect.objectContaining({ label: "Fixture WeChat", status: "connected" })] });
  });

  it("forwards only the host-only UI session and preserves the C1.2 page body", async () => {
    let forwarded: Request | undefined;
    const response = await proxyDashboardClients(
      new Request("https://chat-gateway-ui.example.test/api/clients?limit=25", {
        headers: { cookie: "cg_session=opaque; cg_csrf=browser-readable; other=not-forwarded", authorization: "do-not-forward" },
      }),
      {
        API: {
          fetch: async (request: Request) => {
            forwarded = request;
            return Response.json({ data: [connectedClient], has_more: false, next_cursor: null });
          },
        },
      } as unknown as Pick<Env, "API">,
    );

    expect(forwarded?.url).toBe("https://chat-gateway-api.internal/_internal/ui/clients?limit=25");
    expect(forwarded?.method).toBe("GET");
    expect(forwarded?.headers.get("cookie")).toBe("cg_session=opaque");
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect(await response.json()).toEqual({ data: [connectedClient], has_more: false, next_cursor: null });
  });
});
