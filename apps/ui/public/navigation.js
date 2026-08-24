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
