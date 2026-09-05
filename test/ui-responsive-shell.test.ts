import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync("apps/ui/public/app.js", "utf8");
const css = readFileSync("apps/ui/public/app.css", "utf8");

describe("T15.1 responsive Material-pattern SPA shell", () => {
  it("keeps application navigation in browser history and reserves full navigation for auth/external paths", () => {
    expect(app).toContain("history[replace ? \"replaceState\" : \"pushState\"]");
    expect(app).toContain('window.addEventListener("popstate"');
    expect(app).toContain("location.assign(returnTo)");
    expect(app).toContain("link.addEventListener(\"click\", (event) => { event.preventDefault(); navigate(link.href); });");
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
});
