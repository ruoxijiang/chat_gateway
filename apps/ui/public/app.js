import { dashboardRequestPath, dashboardView } from "/dashboard.js";
import { pairingView } from "/pairing.js";
import { openPairingEventStream } from "/pairing-stream.js";
import { pairingPageUrl } from "/pairing-navigation.js";
import { collectAdminPages } from "/admin-pagination.js";

/* The deliberately small UI for the Phase-7 session and consent routes.
 * Dynamic values always use textContent (not HTML interpolation): OAuth
 * client metadata, labels, and IDs must remain text even if a registrant
 * supplied adversarial strings. */
const app = document.querySelector("#app");

function make(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function cookie(name) {
  for (const part of document.cookie.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key !== name) continue;
    try { return decodeURIComponent(value.join("=")); } catch { return undefined; }
  }
  return undefined;
}

function safeReturnTo(value) {
  if (typeof value !== "string" || value.includes("\\")) return "/";
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin ? `${url.pathname}${url.search}${url.hash}` : "/";
  } catch {
    return "/";
  }
}

async function json(response) {
  const value = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(value?.error?.message || "The request could not be completed.");
  return value;
}

function showError(target, message) {
  target.textContent = message;
  target.className = "error";
}

function navigation() {
  const nav = make("nav"); nav.className = "actions";
  const dashboard = make("button", "Dashboard"); dashboard.type = "button";
  dashboard.addEventListener("click", () => location.assign("/"));
  nav.append(dashboard);
  return nav;
}

function dashboardClient(client) {
  const card = make("article"); card.className = "client-card";
  card.append(make("h2", client.label));
  const status = make("p", client.status); status.className = "status";
  const health = make("p", client.health); health.className = "muted";
  const lastPoll = make("p", client.lastPoll); lastPoll.className = "muted";
  const healthUpdated = make("p", client.healthUpdated); healthUpdated.className = "muted";
  const tier = make("p", client.pollTier); tier.className = "muted";
  card.append(status, health, lastPoll, healthUpdated, tier);
  const actions = make("div"); actions.className = "actions";
  const inbox = make("button", "Inbox"); inbox.type = "button";
  inbox.addEventListener("click", () => location.assign(`/?inbox_client_id=${encodeURIComponent(client.id)}`));
  const repair = make("button", "Re-pair"); repair.type = "button";
  repair.addEventListener("click", async () => {
    repair.disabled = true;
    try {
      const response = await fetch(`/api/clients/${encodeURIComponent(client.id)}/re-pair`, {
        method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: "{}",
      });
      const paired = await json(response);
      location.assign(pairingPageUrl(paired.id, response.headers.get("Location"), paired.pairing_session_id, location.origin));
    } catch (cause) { repair.disabled = false; card.append(make("p", cause instanceof Error ? cause.message : "Re-pairing could not start.")); }
  });
  const remove = make("button", "Remove"); remove.type = "button";
  remove.addEventListener("click", async () => {
    if (!confirm(`Remove ${client.label}? Saved messages stay available.`)) return;
    remove.disabled = true;
    try { await json(await fetch(`/api/clients/${encodeURIComponent(client.id)}`, { method: "DELETE", headers: { "x-csrf-token": cookie("cg_csrf") || "" } })); location.reload(); }
    catch (cause) { remove.disabled = false; card.append(make("p", cause instanceof Error ? cause.message : "Removal failed.")); }
  });
  actions.append(inbox, repair, remove); card.append(actions);
  return card;
}

async function fetchDashboardPage(cursor) {
  const response = await fetch(dashboardRequestPath(cursor), { headers: { accept: "application/json" } });
  if (response.status === 401) { location.assign("/login?return_to=%2F"); return null; }
  return json(response);
}

async function renderDashboard() {
  app.replaceChildren(make("p", "Loading your clients…"));
  let page;
  try {
    page = await fetchDashboardPage(null);
    if (!page) return;
  } catch (cause) {
    app.replaceChildren(make("p", cause instanceof Error ? cause.message : "Your clients could not be loaded.")); return;
  }
  const view = dashboardView(page);
  const panel = make("section"); panel.className = "panel";
  panel.append(navigation(), make("h1", view.heading));
  // This is the affirmative acknowledgement recorded immediately before a
  // pairing attempt. Keep the wording tied to the disclosure shown beside it:
  // a generic "Add" button would make the acknowledgement too implicit.
  const add = make("button", "I understand — add WeChat"); add.type = "button";
  add.addEventListener("click", async () => {
    add.disabled = true;
    try {
      await json(await fetch("/api/disclosures/wechat-pairing-risk", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ acknowledged: true, text_version: "2026-08-23" }) }));
      const response = await fetch("/api/clients", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ platform: "wechat" }) });
      const created = await json(response);
      location.assign(pairingPageUrl(created.id, response.headers.get("Location"), created.pairing_session_id, location.origin));
    } catch (cause) { add.disabled = false; panel.append(make("p", cause instanceof Error ? cause.message : "Pairing could not start.")); }
  });
  panel.append(
    make("p", "Pairing connects this bot to your personal WeChat identity. Automated or high-volume behavior can trigger restrictions against your personal account."),
    make("p", "Only the paired WeChat owner can send inbound messages in this version."),
    add,
  );
  if (view.emptyMessage) panel.append(make("p", view.emptyMessage));
  else {
    const clients = make("div"); clients.className = "client-list";
    for (const client of view.clients) clients.append(dashboardClient(client));
    panel.append(clients);
    let nextCursor = view.nextCursor;
    if (nextCursor) {
      const more = make("button", "Load more clients"); more.type = "button";
      more.addEventListener("click", async () => {
        more.disabled = true;
        try {
          const nextPage = await fetchDashboardPage(nextCursor);
          if (!nextPage) return;
          const nextView = dashboardView(nextPage);
          for (const client of nextView.clients) clients.append(dashboardClient(client));
          nextCursor = nextView.nextCursor;
          if (!nextCursor) more.remove();
          else more.disabled = false;
        } catch (cause) {
          more.disabled = false;
          app.append(make("p", cause instanceof Error ? cause.message : "More clients could not be loaded."));
        }
      });
      panel.append(more);
    }
  }
  app.replaceChildren(panel);
}

function renderPairing() {
  const params = new URL(location.href).searchParams;
  const clientId = params.get("pairing_client_id");
  const pairingSessionId = params.get("pairing_session_id");
  if (!clientId || !pairingSessionId) { app.replaceChildren(make("p", "This pairing attempt is missing its identifier.")); return; }
  const panel = make("section"); panel.className = "panel";
  const title = make("h1", "Preparing pairing");
  const detail = make("p", "Connecting to WeChat…");
  const content = make("div");
  panel.append(title, detail, content); app.replaceChildren(panel);
  let stream;
  function render(event) {
    const view = pairingView(event);
    title.textContent = view.title; detail.textContent = view.detail; content.replaceChildren();
    if (view.qrCodeUrl) {
      // design-spec §11: qrcode_img_content is the QR image URL. Render it
      // in the pairing view (the link remains an accessible fallback for a
      // browser that cannot load a cross-origin image).
      const image = make("img"); image.src = view.qrCodeUrl; image.alt = "WeChat pairing QR code"; image.referrerPolicy = "no-referrer";
      const link = make("a", "Open pairing QR code"); link.href = view.qrCodeUrl; link.target = "_blank"; link.rel = "noreferrer";
      content.append(image, link);
    }
    if (view.verifyCode) {
      const form = make("form"); const label = make("label", "Verification code");
      const input = make("input"); input.name = "code"; input.required = true; input.autocomplete = "one-time-code"; label.append(input);
      const submit = make("button", "Submit code"); submit.type = "submit"; form.append(label, submit);
      form.addEventListener("submit", async (e) => { e.preventDefault(); submit.disabled = true; try {
        await json(await fetch(`/api/clients/${encodeURIComponent(clientId)}/verify-code`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ code: input.value, pairing_session_id: pairingSessionId }) }));
      } catch (cause) { content.append(make("p", cause instanceof Error ? cause.message : "The code could not be submitted.")); submit.disabled = false; } });
      content.append(form);
    }
    if (view.terminal) stream?.close();
  }
  stream = openPairingEventStream(clientId, pairingSessionId, {
    onEvent: render,
    onMalformedEvent: () => { detail.textContent = "Pairing data could not be read."; },
    onReconnect: () => { detail.textContent = "Reconnecting to pairing…"; },
  });
}

async function renderInbox() {
  const clientId = new URL(location.href).searchParams.get("inbox_client_id");
  if (!clientId) return renderDashboard();
  const panel = make("section"); panel.className = "panel";
  panel.append(navigation(), make("h1", "Inbox")); app.replaceChildren(panel);
  try {
    const conversationsContainer = make("div");
    let firstPage = true;
    async function appendMessages(conversation, container, cursor) {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const messages = await json(await fetch(`/api/conversations/${encodeURIComponent(conversation.id)}/messages${query}`));
      for (const message of messages.data) container.append(make("p", `${message.direction}: ${message.body || `[${message.content_type}]`}`));
      if (messages.has_more && messages.next_cursor) {
        const more = make("button", "Load older messages"); more.type = "button";
        more.addEventListener("click", async () => {
          more.disabled = true;
          try { await appendMessages(conversation, container, messages.next_cursor); more.remove(); }
          catch (cause) { more.disabled = false; container.append(make("p", cause instanceof Error ? cause.message : "Older messages could not be loaded.")); }
        });
        container.append(more);
      }
    }
    async function appendConversations(cursor) {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const conversations = await json(await fetch(`/api/clients/${encodeURIComponent(clientId)}/conversations${query}`));
      if (firstPage && !conversations.data.length) { panel.append(make("p", "No observed conversations yet.")); return; }
      firstPage = false;
      for (const conversation of conversations.data) {
      const article = make("article"); article.className = "client-card";
      article.append(make("h2", conversation.display_name || conversation.external_id));
        const messageContainer = make("div"); article.append(messageContainer);
        await appendMessages(conversation, messageContainer, null);
        conversationsContainer.append(article);
      }
      if (conversations.has_more && conversations.next_cursor) {
        const more = make("button", "Load more conversations"); more.type = "button";
        more.addEventListener("click", async () => {
          more.disabled = true;
          try { await appendConversations(conversations.next_cursor); more.remove(); }
          catch (cause) { more.disabled = false; panel.append(make("p", cause instanceof Error ? cause.message : "More conversations could not be loaded.")); }
        });
        conversationsContainer.append(more);
      }
    }
    panel.append(conversationsContainer);
    await appendConversations(null);
  } catch (cause) { panel.append(make("p", cause instanceof Error ? cause.message : "The inbox could not be loaded.")); }
}

async function renderAdmin() {
  const panel = make("section"); panel.className = "panel";
  panel.append(make("h1", "Administration"), make("p", "Metadata is available by default. Conversation and message content require a separate, audit-logged action."));
  app.replaceChildren(panel);
  try {
    async function all(path) {
      return collectAdminPages(async (cursor) => json(await fetch(`${path}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`)));
    }
    const users = await all("/api/admin/users");
    if (!users.length) { panel.append(make("p", "No users found.")); return; }
    for (const user of users) {
      const card = make("article"); card.className = "client-card";
      card.append(make("h2", user.email));
      const clients = make("button", "View client metadata"); clients.type = "button";
      clients.addEventListener("click", async () => {
        clients.disabled = true;
        try {
          const page = await all(`/api/admin/users/${encodeURIComponent(user.id)}/clients`);
          const list = make("div");
          for (const client of page) {
            const clientCard = make("section"); clientCard.append(make("h3", client.label || `${client.platform} client`), make("p", client.status));
            const conversations = make("button", "View conversations (audited)"); conversations.type = "button";
            conversations.addEventListener("click", async () => {
              conversations.disabled = true;
              try {
                const conversationPage = await all(`/api/admin/users/${encodeURIComponent(user.id)}/clients/${encodeURIComponent(client.id)}/conversations`);
                const conversationList = make("div");
                for (const conversation of conversationPage) {
                  const row = make("section"); row.append(make("p", conversation.display_name || conversation.external_id));
                  const messages = make("button", "View message bodies (audited)"); messages.type = "button";
                  messages.addEventListener("click", async () => {
                    messages.disabled = true;
                    try {
                      const messagePage = await all(`/api/admin/users/${encodeURIComponent(user.id)}/clients/${encodeURIComponent(client.id)}/conversations/${encodeURIComponent(conversation.id)}/messages`);
                      const body = make("div"); for (const message of messagePage) body.append(make("p", `${message.direction}: ${message.body || `[${message.content_type}]`}`)); row.append(body);
                    } catch (cause) { messages.disabled = false; row.append(make("p", cause instanceof Error ? cause.message : "Message content could not be loaded.")); }
                  });
                  row.append(messages); conversationList.append(row);
                }
                clientCard.append(conversationList);
              } catch (cause) { conversations.disabled = false; clientCard.append(make("p", cause instanceof Error ? cause.message : "Conversations could not be loaded.")); }
            });
            clientCard.append(conversations); list.append(clientCard);
          }
          card.append(list);
        } catch (cause) { clients.disabled = false; card.append(make("p", cause instanceof Error ? cause.message : "Client metadata could not be loaded.")); }
      });
      card.append(clients); panel.append(card);
    }
  } catch (cause) { panel.append(make("p", cause instanceof Error ? cause.message : "Administration is unavailable.")); }
}

function renderLogin() {
  const query = new URL(location.href).searchParams;
  const returnTo = safeReturnTo(query.get("return_to"));
  const panel = make("section"); panel.className = "panel";
  panel.append(make("h1", "Sign in"), make("p", "Sign in to review the requested access."));
  const form = make("form");
  const error = make("p"); error.hidden = true;
  for (const [name, label, type] of [["email", "Email", "email"], ["password", "Password", "password"]]) {
    const field = make("label", label);
    const input = make("input"); input.name = name; input.type = type; input.required = true;
    field.append(input); form.append(field);
  }
  const submit = make("button", "Sign in"); submit.type = "submit"; form.append(submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault(); error.hidden = true; submit.disabled = true;
    const data = new FormData(form);
    try {
      const response = await fetch("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: data.get("email"), password: data.get("password") }) });
      if (!response.ok) await json(response);
      location.assign(returnTo);
    } catch (cause) {
      error.hidden = false; showError(error, cause instanceof Error ? cause.message : "Sign-in failed.");
      submit.disabled = false;
    }
  });
  panel.append(error, form); app.replaceChildren(panel);
}

function selection(legend, items, checked, prefix) {
  const section = make("fieldset");
  section.append(make("legend", legend));
  const choices = make("div"); choices.className = "choices";
  for (const item of items) {
    const label = make("label"); label.className = "choice";
    const input = make("input"); input.type = "checkbox"; input.name = prefix; input.value = item.id; input.checked = checked.has(item.id);
    const content = make("span");
    content.append(make("strong", item.label), make("small", item.detail));
    label.append(input, content); choices.append(label);
  }
  section.append(choices); return section;
}

async function renderConsent() {
  const consentId = new URL(location.href).searchParams.get("consent_id");
  if (!consentId) { app.replaceChildren(make("p", "This consent request is missing its identifier.")); return; }
  app.replaceChildren(make("p", "Loading consent request…"));
  let request;
  try {
    request = await json(await fetch(`/consent?consent_id=${encodeURIComponent(consentId)}`, { headers: { accept: "application/json" } }));
  } catch (cause) {
    app.replaceChildren(make("p", cause instanceof Error ? cause.message : "The consent request could not be loaded.")); return;
  }
  const panel = make("section"); panel.className = "panel";
  panel.append(make("h1", "Approve access"), make("p", `${request.oauth_client.name} is requesting access to the clients you select below.`));
  panel.append(make("p", "Each checked client is granted individually. Clients you add later are never included automatically."));
  const selectedClients = new Set(request.preselected_client_ids || []);
  const selectedScopes = new Set(request.requested_scopes || []);
  const clients = (request.selectable_clients || []).map((client) => ({
    id: client.id,
    label: client.label || `${client.platform} client`,
    detail: client.id,
  }));
  const scopes = (request.requested_scopes || []).map((scope) => ({ id: scope, label: scope, detail: "Requested permission" }));
  const form = make("form");
  form.append(selection("Clients", clients, selectedClients, "client"), selection("Permissions", scopes, selectedScopes, "scope"));
  const error = make("p"); error.hidden = true;
  const actions = make("div"); actions.className = "actions";
  const deny = make("button", "Deny"); deny.type = "button";
  const approve = make("button", "Approve selected clients"); approve.type = "submit";
  actions.append(deny, approve); form.append(error, actions);
  async function decide(approved) {
    error.hidden = true; approve.disabled = true; deny.disabled = true;
    const clientIds = [...form.querySelectorAll('input[name="client"]:checked')].map((input) => input.value);
    const grantedScopes = [...form.querySelectorAll('input[name="scope"]:checked')].map((input) => input.value);
    if (approved && clientIds.length === 0) throw new Error("Select at least one client to approve access.");
    const result = await json(await fetch("/consent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" },
      body: JSON.stringify({ consent_id: consentId, approved, ...(approved ? { client_ids: clientIds, scopes: grantedScopes } : {}) }),
    }));
    location.assign(result.redirect_to);
  }
  form.addEventListener("submit", async (event) => { event.preventDefault(); try { await decide(true); } catch (cause) { error.hidden = false; showError(error, cause instanceof Error ? cause.message : "Approval failed."); approve.disabled = false; deny.disabled = false; } });
  deny.addEventListener("click", async () => { try { await decide(false); } catch (cause) { error.hidden = false; showError(error, cause instanceof Error ? cause.message : "Denial failed."); approve.disabled = false; deny.disabled = false; } });
  panel.append(form); app.replaceChildren(panel);
}

if (location.pathname === "/login") renderLogin();
else if (location.pathname === "/consent") renderConsent();
else if (new URL(location.href).searchParams.has("pairing_client_id")) renderPairing();
else if (new URL(location.href).searchParams.has("inbox_client_id")) renderInbox();
else if (new URL(location.href).searchParams.has("admin")) renderAdmin();
else renderDashboard();
