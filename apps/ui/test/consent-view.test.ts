import { describe, expect, it } from "vitest";
import { consentPermissionView } from "../public/consent-view.js";

describe("MCP consent permissions", () => {
  it("uses clear descriptions for the exact requested permission set", () => {
    expect(consentPermissionView(["clients:read", "messages:send"])).toEqual({
      canApprove: true,
      emptyMessage: "",
      permissions: [
        { id: "clients:read", label: "View connections and contacts", detail: "View connection status and contacts, but not message content." },
        { id: "messages:send", label: "Send messages", detail: "Send replies in existing conversations for the selected connections." },
      ],
    });
  });

  it("does not turn an empty scope request into an approvable grant", () => {
    expect(consentPermissionView([])).toMatchObject({ canApprove: false, permissions: [] });
  });
});
