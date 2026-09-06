import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync("apps/ui/public/app.js", "utf8");
const css = readFileSync("apps/ui/public/app.css", "utf8");

describe("T15.1 responsive Material-pattern SPA shell", () => {
  it("keeps application navigation in browser history and reserves full navigation for auth/external paths", () => {
    expect(app).toContain("history[replace ? \"replaceState\" : \"pushState\"]");
    expect(app).toContain('window.addEventListener("popstate"');
    expect(app).toContain("location.assign(returnTo)");
    expect(app).toContain("if (isPlainPrimaryClick(event)) { event.preventDefault(); navigate(link.href); }");
    expect(app).not.toContain("location.reload");
  });

  it("discards an obsolete dashboard response after History API navigation", () => {
    expect(app).toContain("let activeRenderGeneration = 0");
    expect(app).toContain("if (!isActiveRender(generation)) return;");
    expect(app).toContain("return renderDashboard(generation);");
  });

  it("retains the responsive app bar, card grid, focus treatment, and bounded inbox media", () => {
    expect(css).toContain(".app-nav");
    expect(css).toContain(".status-chip");
    expect(css).toContain("grid-template-columns: repeat(auto-fit");
    expect(css).toContain("button:focus-visible");
    expect(css).toContain(".message img, .message video");
    expect(css).toContain("@media (max-width: 42rem)");
  });

  it("keeps the document viewport fixed while long signed-in lists scroll in their own regions", () => {
    expect(css).toContain("overflow: hidden");
    expect(css).toContain("height: 100dvh");
    expect(css).toContain("main > .panel.app-page { overflow-y: hidden; }");
    expect(css).toContain(".inbox-list");
    expect(css).toContain(".dashboard-client-list");
    expect(css).toContain(".mcp-grant-list");
    expect(app).toContain('conversationsContainer.className = "inbox-list"');
    expect(app).toContain('conversationsContainer.setAttribute("role", "region")');
    expect(app).toContain('conversationsContainer.setAttribute("aria-label", "Conversations and messages")');
    expect(app).toContain('content.setAttribute("role", "region")');
    expect(app).toContain('grantsContainer.setAttribute("role", "region")');
    expect(app).not.toContain('app.append(make("p", cause instanceof Error ? cause.message : "More clients could not be loaded."))');
    expect(app).not.toContain('panel.append(make("p", "No observed conversations yet."))');
  });
});
