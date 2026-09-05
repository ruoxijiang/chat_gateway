import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const consentApp = readFileSync(new URL("../apps/ui/public/app.js", import.meta.url), "utf8");

describe("T7.5 consent screen", () => {
  it("renders only individually selectable client rows — never an account-wide or future-client option", () => {
    // The user-facing screen is intentionally a tiny static JS app rather
    // than a framework bundle. Pin its consent control semantics directly:
    // data arrives as a list of ids, every control is rendered from exactly
    // that list, and no account-wide shortcut may quietly reappear.
    expect(consentApp).toContain('selection("Clients", clients, selectedClients, "client")');
    expect(consentApp).toContain('input.type = "checkbox"; input.name = prefix; input.value = item.id');
    expect(consentApp).not.toMatch(/all\s+(?:my\s+)?clients/i);
    expect(consentApp).not.toMatch(/future-client option/i);
  });

  it("uses only the server's explicit active-grant ids for re-consent preselection", () => {
    expect(consentApp).toContain("new Set(request.preselected_client_ids || [])");
    expect(consentApp).not.toContain("selectAll");
  });

  it("does not make a zero-scope consent request approvable", () => {
    expect(consentApp).toContain("consentPermissionView(request.requested_scopes || [])");
    expect(consentApp).toContain("if (!permissionView.canApprove) approve.disabled = true");
  });

  it("offers an optional personal MCP-app name only for successful approval", () => {
    expect(consentApp).toContain('make("label", "Your name for this MCP app (optional)")');
    expect(consentApp).toContain("nameInput.value = request.owner_display_name || \"\"");
    expect(consentApp).toContain("const displayName = nameInput.value.trim() ? nameInput.value : undefined");
    expect(consentApp).toContain("...(displayName === undefined ? {} : { display_name: displayName })");
  });

  it("keeps signed-in navigation available for every consent outcome", () => {
    expect(consentApp).toContain("async function renderConsent(generation)");
    expect(consentApp).toContain('panel.append(navigation(), make("h1", "Approve access"))');
    expect(consentApp).toContain('panel.replaceChildren(navigation(), make("h1", "Approve access")');
    expect(consentApp).toContain("if (!isActiveRender(generation)) return;");
  });

  it("keeps login continuation same-origin even for browser backslash URL parsing", () => {
    // WHATWG treats `/\\evil.example` as a network-path reference. The
    // continuation must therefore be resolved and origin-checked, not merely
    // checked with startsWith("/").
    expect(consentApp).toContain('new URL(value, location.origin)');
    expect(consentApp).toContain("url.origin === location.origin");
    expect(consentApp).toContain('value.includes("\\\\")');
  });
});
