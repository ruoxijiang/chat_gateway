import { describe, expect, it } from "vitest";
import { applicationRoute, isClientRoutableUrl, isPlainPrimaryClick, navigationItems } from "../public/navigation.js";

describe("T14.4 application navigation", () => {
  it("keeps each user-facing section reachable without treating query state as admin authority", () => {
    expect(navigationItems({ email: "member@example.test", isAdmin: false }, "inbox")).toEqual([
      { page: "dashboard", label: "Dashboard", current: false },
      { page: "inbox", label: "Inbox", current: true },
      { page: "mcp", label: "Connected MCP apps", current: false },
      { page: "account", label: "Account", current: false },
    ]);
  });

  it("renders the Admin entry only from the server-derived viewer role", () => {
    expect(navigationItems(undefined, "admin").some((item) => item.page === "admin")).toBe(false);
    expect(navigationItems({ email: "admin@example.test", isAdmin: true }, "admin")).toContainEqual(
      { page: "admin", label: "Admin", current: true },
    );
  });

  it("recognizes only same-origin application routes for History API navigation", () => {
    const origin = "https://ui.example.test";
    expect(applicationRoute("/?page=inbox", origin)).toBe("inbox");
    expect(applicationRoute("/?inbox_client_id=client", origin)).toBe("inbox");
    expect(applicationRoute("/?pairing_client_id=client&pairing_session_id=session", origin)).toBe("pairing");
    expect(applicationRoute("/login", origin)).toBeNull();
    expect(applicationRoute("https://other.example.test/?page=account", origin)).toBeNull();
    expect(isClientRoutableUrl("/?page=account", origin)).toBe(true);
    expect(isClientRoutableUrl("/consent?consent_id=opaque", origin)).toBe(false);
  });

  it("keeps standard browser behavior for modified application-link clicks", () => {
    expect(isPlainPrimaryClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false })).toBe(true);
    expect(isPlainPrimaryClick({ button: 1, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false })).toBe(false);
    expect(isPlainPrimaryClick({ button: 0, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false })).toBe(false);
  });
});
