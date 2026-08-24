import { describe, expect, it } from "vitest";
import { navigationItems } from "../public/navigation.js";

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
});
