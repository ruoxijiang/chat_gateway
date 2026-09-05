/** Pure route model for the session-derived application shell. The browser
 * may use it for presentation only; API routes remain the authority. */
export function navigationItems(viewer, active) {
  const items = [
    { page: "dashboard", label: "Dashboard" },
    { page: "inbox", label: "Inbox" },
    { page: "mcp", label: "Connected MCP apps" },
    { page: "account", label: "Account" },
  ];
  if (viewer?.isAdmin === true) items.push({ page: "admin", label: "Admin" });
  return items.map((item) => ({ ...item, current: item.page === active }));
}

/** Returns the client-rendered application section for a same-origin SPA URL.
 * Authentication and consent remain Worker-owned full navigations; this is a
 * presentation router only and never determines whether a viewer is allowed
 * to see a section. */
export function applicationRoute(input, origin = "https://chat-gateway-ui.example.test") {
  const url = new URL(input, origin);
  if (url.origin !== origin || url.pathname !== "/") return null;
  if (url.searchParams.has("pairing_client_id")) return "pairing";
  if (url.searchParams.has("inbox_client_id")) return "inbox";
  if (url.searchParams.has("admin")) return "admin";
  const page = url.searchParams.get("page");
  return ["inbox", "mcp", "account", "admin"].includes(page) ? page : "dashboard";
}

export function isClientRoutableUrl(input, origin) {
  return applicationRoute(input, origin) !== null;
}

export function isPlainPrimaryClick(event) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
