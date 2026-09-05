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

function freshness(value, label, now) {
  if (value === null) return { text: `${label}: never`, dateTime: null };
  if (value === undefined) return { text: `${label}: unknown`, dateTime: null };
  const then = new Date(value);
  const seconds = Math.max(0, Math.floor((now - value) / 1000));
  const relative = seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` : seconds < 86400 ? `${Math.floor(seconds / 3600)}h ago` : `${Math.floor(seconds / 86400)}d ago`;
  return { text: `${label}: ${then.toLocaleString()} (${relative})`, dateTime: then.toISOString() };
}

export function dashboardView(page, now = Date.now()) {
  const clients = page.data.map((client) => ({
    id: client.id,
    label: client.label ?? `${client.platform === "wechat" ? "WeChat" : client.platform} client`,
    status: STATUS_LABELS[client.status],
    statusTone: client.status,
    health: healthLabel(client),
    lastPoll: freshness(client.last_successful_poll_at, "Last successful poll", now),
    healthUpdated: freshness(client.health_updated_at, "Health updated", now),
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
