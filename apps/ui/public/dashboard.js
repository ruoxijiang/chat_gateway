// Browser counterpart to src/dashboard.ts. It intentionally has no DOM side
// effects so app.js owns safe textContent-based rendering.
const STATUS_LABELS = {
  pairing: "Pairing in progress",
  connected: "Connected",
  disconnected: "Disconnected",
  needs_reauth: "Needs reauthentication",
};

const POLL_TIER_LABELS = { hot: "Active polling", warm: "Warm polling", idle: "Idle polling" };

function healthLabel(client) {
  if (client.consecutive_failures > 0) {
    const error = client.last_error_code ? ` (error ${client.last_error_code})` : "";
    return `Needs attention — ${client.consecutive_failures} consecutive failures${error}`;
  }
  if (client.last_successful_poll_at === null) return "Waiting for the first successful poll";
  return "Healthy — last poll succeeded";
}

export function dashboardView(page) {
  const clients = page.data.map((client) => ({
    id: client.id,
    label: client.label ?? `${client.platform === "wechat" ? "WeChat" : client.platform} client`,
    status: STATUS_LABELS[client.status],
    health: healthLabel(client),
    pollTier: POLL_TIER_LABELS[client.poll_tier],
  }));
  return {
    heading: "Your clients",
    emptyMessage: clients.length === 0 ? "No connected accounts yet." : null,
    clients,
    nextCursor: page.has_more ? page.next_cursor : null,
  };
}

export function dashboardRequestPath(cursor) {
  return cursor === null ? "/api/clients" : `/api/clients?cursor=${encodeURIComponent(cursor)}`;
}
