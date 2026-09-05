import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

class Element {
  children: Element[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Array<(event: Event) => void>>();
  private text = "";
  className = "";
  hidden = false;
  disabled = false;
  value = "";
  id = "";

  constructor(readonly tagName: string) {}

  get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(""); }
  set textContent(value: string) { this.text = value; this.children = []; }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.text = ""; this.children = [...nodes]; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  addEventListener(type: string, listener: (event: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
  }
  querySelectorAll() { return []; }
  tags(name: string): Element[] { return [...(this.tagName === name ? [this] : []), ...this.children.flatMap((child) => child.tags(name))]; }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}

type ConsentResponse = Response | Promise<Response>;

async function renderConsent(options: { consentId?: string; me: ConsentResponse; consent?: ConsentResponse }) {
  const app = new Element("main");
  const listeners = new Map<string, () => void>();
  let assigned = "";
  let href = `https://ui.example.test/consent${options.consentId === undefined ? "" : `?consent_id=${options.consentId}`}`;
  const previous = {
    document: (globalThis as any).document,
    fetch: globalThis.fetch,
    history: (globalThis as any).history,
    location: (globalThis as any).location,
    window: (globalThis as any).window,
  };
  (globalThis as any).document = { cookie: "", querySelector: () => app, createElement: (tag: string) => new Element(tag) };
  (globalThis as any).location = {
    get href() { return href; },
    get origin() { return new URL(href).origin; },
    get pathname() { return new URL(href).pathname; },
    get search() { return new URL(href).search; },
    get hash() { return new URL(href).hash; },
    assign(value: string) { assigned = value; },
  };
  (globalThis as any).history = { pushState() {}, replaceState() {} };
  (globalThis as any).window = { addEventListener: (type: string, listener: () => void) => listeners.set(type, listener), scrollTo() {} };
  globalThis.fetch = async (input) => {
    const path = new URL(String(input), "https://ui.example.test").pathname;
    if (path === "/api/me") return options.me;
    if (path === "/consent" && options.consent) return options.consent;
    if (path === "/api/clients") return Response.json({ data: [], has_more: false, next_cursor: null });
    throw new Error(`Unexpected fetch ${path}`);
  };

  const source = readFileSync("apps/ui/public/app.js", "utf8").replace(/^import .*;\n/gm, "");
  const stubs = `
    const dashboardRequestPath = () => "/api/clients";
    const dashboardView = () => ({ heading: "Dashboard", emptyMessage: "No clients", clients: [], nextCursor: null });
    const pairingView = () => ({ title: "Pairing", detail: "", terminal: true });
    const openPairingEventStream = () => ({ close() {} });
    const pairingPageUrl = () => "/";
    const collectAdminPages = async () => [];
    const applicationRoute = () => "dashboard";
    const isClientRoutableUrl = () => true;
    const isPlainPrimaryClick = () => true;
    const navigationItems = (_viewer, active) => ["dashboard", "inbox", "mcp", "account"].map((page) => ({ page, label: page === "mcp" ? "Connected MCP apps" : page[0].toUpperCase() + page.slice(1), current: page === active }));
    const inboxMessageView = () => ({});
    const adminClientMetadataView = () => ({ empty: true, message: "" });
    const consentPermissionView = (scopes) => ({ canApprove: scopes.length > 0, permissions: [], emptyMessage: "No permissions" });
  `;
  try {
    await import(`data:text/javascript;base64,${Buffer.from(`${stubs}\n${source}`).toString("base64")}#${crypto.randomUUID()}`);
    await settle();
    return {
      app,
      assigned: () => assigned,
      navigate(path: string) { href = `https://ui.example.test${path}`; listeners.get("popstate")?.(); },
      restore() { Object.assign(globalThis as any, previous); },
    };
  } catch (error) {
    Object.assign(globalThis as any, previous);
    throw error;
  }
}

describe.sequential("T15.3 consent shell behavior", () => {
  it("renders signed-in navigation for a successful consent request", async () => {
    const screen = await renderConsent({
      consentId: "consent", me: Response.json({ email: "owner@example.test", isAdmin: false }),
      consent: Response.json({ oauth_client: { name: "MCP" }, requested_scopes: ["clients:read"], selectable_clients: [], preselected_client_ids: [] }),
    });
    try {
      expect(screen.app.textContent).toContain("Approve access");
      expect(screen.app.tags("a").map((link) => link.textContent)).toEqual(["Chat Gateway", "Dashboard", "Inbox", "Connected MCP apps", "Account"]);
    } finally { screen.restore(); }
  });

  it("retains signed-in navigation for missing and unavailable consent requests", async () => {
    const missing = await renderConsent({ me: Response.json({ email: "owner@example.test", isAdmin: false }) });
    try {
      expect(missing.app.textContent).toContain("missing its identifier");
      expect(missing.app.tags("a")).toHaveLength(5);
    } finally { missing.restore(); }
    const unavailable = await renderConsent({
      consentId: "expired", me: Response.json({ email: "owner@example.test", isAdmin: false }),
      consent: Response.json({ error: { message: "Consent request was not found." } }, { status: 404 }),
    });
    try {
      expect(unavailable.app.textContent).toContain("Consent request was not found.");
      expect(unavailable.app.tags("a")).toHaveLength(5);
    } finally { unavailable.restore(); }
  });

  it("keeps the existing full login redirect for an unauthenticated consent route", async () => {
    const screen = await renderConsent({ consentId: "expired", me: Response.json({ error: { message: "Unauthenticated" } }, { status: 401 }) });
    try { expect(screen.assigned()).toContain("/login?return_to=%2Fconsent%3Fconsent_id%3Dexpired"); }
    finally { screen.restore(); }
  });

  it("does not let a delayed consent response overwrite a newer SPA route", async () => {
    const pending = deferred<Response>();
    const screen = await renderConsent({ consentId: "late", me: Response.json({ email: "owner@example.test", isAdmin: false }), consent: pending.promise });
    try {
      expect(screen.app.tags("a")).toHaveLength(5);
      screen.navigate("/?page=dashboard");
      await settle();
      expect(screen.app.textContent).toContain("Dashboard");
      pending.resolve(Response.json({ oauth_client: { name: "Late MCP" }, requested_scopes: [], selectable_clients: [], preselected_client_ids: [] }));
      await settle();
      expect(screen.app.textContent).toContain("Dashboard");
      expect(screen.app.textContent).not.toContain("Late MCP is requesting");
    } finally { screen.restore(); }
  });
});
