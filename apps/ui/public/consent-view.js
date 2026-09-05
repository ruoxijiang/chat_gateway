const SCOPE_DETAILS = {
  "clients:read": ["View connections and contacts", "View connection status and contacts, but not message content."],
  "clients:manage": ["Manage connections", "Start, complete, or disconnect a connection pairing."],
  "messages:read": ["Read messages", "Read message history for the selected connections."],
  "messages:send": ["Send messages", "Send replies in existing conversations for the selected connections."],
  "media:write": ["Upload media", "Upload media for messages in the selected connections."],
  "admin:metadata": ["View admin metadata", "View users and connection metadata across the gateway."],
  "admin:content": ["Read admin content", "Read message content across the gateway."],
};

export function consentPermissionView(requestedScopes) {
  const permissions = requestedScopes.map((scope) => {
    const [label, detail] = SCOPE_DETAILS[scope] || [scope, "Requested permission"];
    return { id: scope, label, detail };
  });
  return permissions.length > 0
    ? { canApprove: true, permissions, emptyMessage: "" }
    : {
      canApprove: false,
      permissions,
      emptyMessage: "This MCP client did not request any Chat Gateway permissions. It cannot be approved until it requests the scopes it needs.",
    };
}
