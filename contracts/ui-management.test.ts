import { describe, expect, it } from "vitest";
import {
  INLINE_ATTACHMENT_CONTENT_TYPES,
  normalizeOptionalClientLabel,
  PRIVATE_ATTACHMENT_HEADERS,
  PRIVATE_UI_ROUTE_CONTRACTS,
} from "./ui-management.js";

describe("T14.1 private management contract", () => {
  it("normalizes optional client labels once for every caller", () => {
    expect(normalizeOptionalClientLabel(undefined)).toBeNull();
    expect(normalizeOptionalClientLabel(" \t ")).toBeNull();
    expect(normalizeOptionalClientLabel("  Cafe\u0301  ")).toBe("Café");
    expect(() => normalizeOptionalClientLabel("x".repeat(129))).toThrow(RangeError);
  });

  it("makes every private state mutation CSRF-protected", () => {
    for (const route of PRIVATE_UI_ROUTE_CONTRACTS) {
      if (route.method !== "GET") expect(route.csrf).toBe(true);
    }
  });

  it("makes MCP display-name updates owner-only private mutations", () => {
    expect(PRIVATE_UI_ROUTE_CONTRACTS).toContainEqual({
      method: "PATCH",
      path: "/ui/mcp-grants/:grantId/display-name",
      authority: "session_owner",
      csrf: true,
      request: "UpdateMcpAppDisplayNameRequest",
      response: "McpAppDisplayName",
    });
  });

  it("pins the private media safety policy", () => {
    expect(PRIVATE_ATTACHMENT_HEADERS).toEqual({ cacheControl: "private, no-store", contentTypeOptions: "nosniff" });
    expect(INLINE_ATTACHMENT_CONTENT_TYPES).toContain("image/png");
    expect(INLINE_ATTACHMENT_CONTENT_TYPES).not.toContain("text/html");
  });
});
