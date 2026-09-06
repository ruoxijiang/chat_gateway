import { dashboardRequestPath, dashboardView } from "/dashboard.js";
import { pairingView } from "/pairing.js";
import { openPairingEventStream } from "/pairing-stream.js";
import { pairingPageUrl } from "/pairing-navigation.js";
import { collectAdminPages } from "/admin-pagination.js";
import { applicationRoute, isClientRoutableUrl, isPlainPrimaryClick, navigationItems } from "/navigation.js";
import { inboxMessageView } from "/inbox-view.js";
import { adminClientMetadataView } from "/admin-client-metadata.js";
import { consentPermissionView } from "/consent-view.js";

/* The deliberately small UI for the Phase-7 session and consent routes.
 * Dynamic values always use textContent (not HTML interpolation): OAuth
 * client metadata, labels, and IDs must remain text even if a registrant
 * supplied adversarial strings. */
const app = document.querySelector("#app");
let currentViewer = null;
let activePairingStream = null;
let activeRenderGeneration = 0;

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

function pageUrl(page, extra = {}) {
  const url = new URL("/", location.origin);
  url.searchParams.set("page", page);
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  return `${url.pathname}${url.search}`;
}

function stopPairingStream() {
  activePairingStream?.close();
  activePairingStream = null;
}

function isActiveRender(generation) {
  return generation === activeRenderGeneration;
}

function navigate(url, { replace = false } = {}) {
  const destination = new URL(url, location.origin);
  if (!isClientRoutableUrl(destination.href, location.origin)) {
    location.assign(destination.href);
    return;
  }
  history[replace ? "replaceState" : "pushState"]({}, "", `${destination.pathname}${destination.search}${destination.hash}`);
  window.scrollTo({ top: 0, behavior: "auto" });
  void renderApplication();
}

function navigation(active) {
  const nav = make("nav"); nav.className = "app-nav"; nav.setAttribute("aria-label", "Application");
  const brand = make("a", "Chat Gateway"); brand.className = "app-brand"; brand.href = pageUrl("dashboard");
  brand.addEventListener("click", (event) => { if (isPlainPrimaryClick(event)) { event.preventDefault(); navigate(brand.href); } });
  nav.append(brand);
  const links = make("div"); links.className = "app-nav-links";
  for (const { page, label, current } of navigationItems(currentViewer, active)) {
    const link = make("a", label); link.href = pageUrl(page);
    if (current) link.setAttribute("aria-current", "page");
    link.addEventListener("click", (event) => { if (isPlainPrimaryClick(event)) { event.preventDefault(); navigate(link.href); } });
    links.append(link);
  }
  nav.append(links);
  const signOut = make("button", "Sign out"); signOut.type = "button";
  signOut.addEventListener("click", async () => {
    signOut.disabled = true;
    try { await fetch("/logout", { method: "POST", headers: { "x-csrf-token": cookie("cg_csrf") || "" } }); }
    finally { location.assign("/login"); }
  });
  signOut.className = "text-button"; nav.append(signOut);
  return nav;
}

async function loadViewer() {
  const response = await fetch("/api/me", { headers: { accept: "application/json" } });
  if (response.status === 401) {
    location.assign(`/login?return_to=${encodeURIComponent(`${location.pathname}${location.search}${location.hash}`)}`);
    return null;
  }
  return json(response);
}

function dashboardClient(client) {
  const card = make("article"); card.className = "client-card elevated";
  card.append(make("h2", client.label));
  const status = make("p", client.status); status.className = `status status-chip status-${client.statusTone}`;
  const health = make("p", client.health); health.className = "muted";
  const lastPoll = make("time", client.lastPoll.text); lastPoll.className = "muted";
  if (client.lastPoll.dateTime) lastPoll.dateTime = client.lastPoll.dateTime;
  const healthUpdated = make("time", client.healthUpdated.text); healthUpdated.className = "muted";
  if (client.healthUpdated.dateTime) healthUpdated.dateTime = client.healthUpdated.dateTime;
  const tier = make("p", client.pollTier); tier.className = "muted";
  card.append(status, health, lastPoll, healthUpdated, tier);
  const actions = make("div"); actions.className = "actions";
  const inbox = make("button", "Inbox"); inbox.type = "button";
  inbox.addEventListener("click", () => navigate(`/?inbox_client_id=${encodeURIComponent(client.id)}`));
  const repair = make("button", "Re-pair"); repair.type = "button";
  repair.addEventListener("click", async () => {
    repair.disabled = true;
    try {
      const response = await fetch(`/api/clients/${encodeURIComponent(client.id)}/re-pair`, {
        method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: "{}",
      });
      const paired = await json(response);
      navigate(pairingPageUrl(paired.id, response.headers.get("Location"), paired.pairing_session_id, location.origin));
    } catch (cause) { repair.disabled = false; card.append(make("p", cause instanceof Error ? cause.message : "Re-pairing could not start.")); }
  });
  const remove = make("button", "Remove"); remove.type = "button"; remove.className = "destructive-button";
  remove.addEventListener("click", async () => {
    if (!confirm(`Remove ${client.label}? Saved messages stay available.`)) return;
    remove.disabled = true;
    try { await json(await fetch(`/api/clients/${encodeURIComponent(client.id)}`, { method: "DELETE", headers: { "x-csrf-token": cookie("cg_csrf") || "" } })); navigate(pageUrl("dashboard"), { replace: true }); }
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

async function renderDashboard(generation) {
  app.replaceChildren(make("p", "Loading your clients…"));
  let page;
  try {
    page = await fetchDashboardPage(null);
    if (!page) return;
  } catch (cause) {
    if (isActiveRender(generation)) app.replaceChildren(make("p", cause instanceof Error ? cause.message : "Your clients could not be loaded."));
    return;
  }
  if (!isActiveRender(generation)) return;
  const view = dashboardView(page);
  const panel = make("section"); panel.className = "panel app-page dashboard-page";
  panel.append(navigation("dashboard"), make("h1", view.heading));
  const content = make("section"); content.className = "dashboard-client-list";
  content.setAttribute("role", "region"); content.setAttribute("aria-label", "WeChat connections"); content.tabIndex = 0;
  // This is the affirmative acknowledgement recorded immediately before a
  // pairing attempt. Keep the wording tied to the disclosure shown beside it:
  // a generic "Add" button would make the acknowledgement too implicit.
  const addForm = make("form");
  const connectionName = make("label", "Connection name (optional)");
  const nameInput = make("input"); nameInput.name = "label"; nameInput.maxLength = 128; nameInput.autocomplete = "off";
  connectionName.append(nameInput);
  const add = make("button", "I understand — add WeChat"); add.type = "submit";
  addForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    add.disabled = true;
    try {
      await json(await fetch("/api/disclosures/wechat-pairing-risk", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ acknowledged: true, text_version: "2026-08-23" }) }));
      const label = nameInput.value;
      const response = await fetch("/api/clients", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ platform: "wechat", ...(label ? { label } : {}) }) });
      const created = await json(response);
      navigate(pairingPageUrl(created.id, response.headers.get("Location"), created.pairing_session_id, location.origin));
    } catch (cause) { add.disabled = false; content.append(make("p", cause instanceof Error ? cause.message : "Pairing could not start.")); }
  });
  content.append(
    make("p", "Pairing connects this bot to your personal WeChat identity. Automated or high-volume behavior can trigger restrictions against your personal account."),
    make("p", "Only the paired WeChat owner can send inbound messages in this version."),
    addForm,
  );
  addForm.append(connectionName, add);
  if (view.emptyMessage) content.append(make("p", view.emptyMessage));
  else {
    const clients = make("div"); clients.className = "client-list";
    for (const client of view.clients) clients.append(dashboardClient(client));
    content.append(clients);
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
          content.append(make("p", cause instanceof Error ? cause.message : "More clients could not be loaded."));
        }
      });
      content.append(more);
    }
  }
  panel.append(content);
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
    if (view.terminal) stopPairingStream();
  }
  activePairingStream = openPairingEventStream(clientId, pairingSessionId, {
    onEvent: render,
    onMalformedEvent: () => { detail.textContent = "Pairing data could not be read."; },
    onReconnect: () => { detail.textContent = "Reconnecting to pairing…"; },
  });
}

async function renderInbox() {
  const clientId = new URL(location.href).searchParams.get("inbox_client_id");
  const panel = make("section"); panel.className = "panel app-page inbox-page";
  panel.append(navigation("inbox"), make("h1", "Inbox")); app.replaceChildren(panel);
  if (!clientId) {
    const connections = make("section"); connections.className = "inbox-list";
    connections.setAttribute("role", "region"); connections.setAttribute("aria-label", "WeChat connections"); connections.tabIndex = 0;
    panel.append(connections);
    try {
      const page = await fetchDashboardPage(null);
      if (!page) return;
      if (!page.data.length) { connections.append(make("p", "Add a WeChat connection before opening its inbox.")); return; }
      connections.append(make("p", "Choose a connection to view its observed conversations."));
      const choices = make("div"); choices.className = "client-list";
      for (const client of page.data) {
        const link = make("a", client.label || `${client.platform} client`);
        link.href = pageUrl("inbox", { inbox_client_id: client.id });
        link.addEventListener("click", (event) => { if (isPlainPrimaryClick(event)) { event.preventDefault(); navigate(link.href); } });
        choices.append(link);
      }
      connections.append(choices);
    } catch (cause) { connections.append(make("p", cause instanceof Error ? cause.message : "The inbox could not be loaded.")); }
    return;
  }
  let conversationsContainer;
  try {
    conversationsContainer = make("div"); conversationsContainer.className = "inbox-list";
    conversationsContainer.setAttribute("role", "region"); conversationsContainer.setAttribute("aria-label", "Conversations and messages");
    conversationsContainer.tabIndex = 0;
    let firstPage = true;
    function messageView(message) {
      const view = inboxMessageView(message);
      const row = make("article"); row.className = `message message-${message.direction}`;
      const heading = make("p", `${view.direction} · ${view.status}`); heading.className = "message-meta status-chip";
      const when = make("time", `${new Date(message.sentAt).toLocaleString()} (${view.relativeAge})`); when.dateTime = view.dateTime;
      row.append(heading, when);
      if (view.body) row.append(make("p", view.body));
      if (view.attachmentId) {
        const url = `/api/inbox/attachments/${encodeURIComponent(view.attachmentId)}`;
        if (view.media === "image") { const image = make("img"); image.src = url; image.alt = view.caption || "Received image"; row.append(image); }
        else if (view.media === "audio") { const audio = make("audio"); audio.src = url; audio.controls = true; row.append(audio); }
        else if (view.media === "video") { const video = make("video"); video.src = url; video.controls = true; row.append(video); }
        else { const download = make("a", "Download attachment"); download.href = url; row.append(download); }
        if (view.caption) row.append(make("p", view.caption));
      }
      return row;
    }
    async function appendMessages(conversation, container, cursor) {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const messages = await json(await fetch(`/api/conversations/${encodeURIComponent(conversation.id)}/messages${query}`));
      for (const message of messages.data) container.append(messageView(message));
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
      if (firstPage && !conversations.data.length) { conversationsContainer.append(make("p", "No observed conversations yet.")); return; }
      firstPage = false;
      for (const conversation of conversations.data) {
      const article = make("article"); article.className = "client-card elevated";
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
          catch (cause) { more.disabled = false; conversationsContainer.append(make("p", cause instanceof Error ? cause.message : "More conversations could not be loaded.")); }
        });
        conversationsContainer.append(more);
      }
    }
    panel.append(conversationsContainer);
    await appendConversations(null);
  } catch (cause) { (conversationsContainer || panel).append(make("p", cause instanceof Error ? cause.message : "The inbox could not be loaded.")); }
}

async function renderAdmin() {
  const panel = make("section"); panel.className = "panel";
  panel.append(navigation("admin"), make("h1", "Administration"), make("p", "Metadata is available by default. Conversation and message content require a separate, audit-logged action."));
  app.replaceChildren(panel);
  const management = make("section"); management.className = "panel";
  management.append(make("h2", "User management"), make("p", "Deactivating a user retains their data but ends access and requires a fresh platform pairing after reactivation."));
  const createForm = make("form");
  const emailLabel = make("label", "Email"); const email = make("input"); email.type = "email"; email.required = true; email.autocomplete = "off"; emailLabel.append(email);
  const passwordLabel = make("label", "Initial password"); const initialPassword = make("input"); initialPassword.type = "password"; initialPassword.minLength = 8; initialPassword.required = true; initialPassword.autocomplete = "new-password"; passwordLabel.append(initialPassword);
  const create = make("button", "Add user"); create.type = "submit";
  const result = make("p"); createForm.append(emailLabel, passwordLabel, create, result); management.append(createForm);
  const users = make("div"); management.append(users); panel.append(management);
  async function loadUsers() {
    users.replaceChildren(make("p", "Loading users…"));
    try {
      const rows = await json(await fetch("/api/users", { headers: { accept: "application/json" } }));
      users.replaceChildren();
      if (!rows.length) users.append(make("p", "No ordinary users yet."));
      for (const user of rows) {
        const card = make("article"); card.className = "client-card elevated";
        card.append(make("h3", user.email), make("p", user.disabled ? "Deactivated" : "Active"));
        const actions = make("div"); actions.className = "actions";
        const reset = make("button", "Reset password"); reset.type = "button";
        reset.addEventListener("click", async () => {
          const newPassword = prompt(`Set a new password for ${user.email} (8+ characters)`);
          if (!newPassword) return;
          reset.disabled = true;
          try { await json(await fetch(`/api/users/${encodeURIComponent(user.id)}/password`, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ newPassword }) })); card.append(make("p", "Password reset.")); }
          catch (cause) { card.append(make("p", cause instanceof Error ? cause.message : "Password could not be reset.")); }
          finally { reset.disabled = false; }
        });
        const lifecycle = make("button", user.disabled ? "Reactivate" : "Deactivate"); lifecycle.type = "button";
        if (!user.disabled) lifecycle.className = "destructive-button";
        lifecycle.addEventListener("click", async () => {
          if (!user.disabled && !confirm(`Deactivate ${user.email}? Their saved data will remain.`)) return;
          lifecycle.disabled = true;
          try { await json(await fetch(`/api/users/${encodeURIComponent(user.id)}/${user.disabled ? "reactivate" : "deactivate"}`, { method: "POST", headers: { "x-csrf-token": cookie("cg_csrf") || "" } })); await loadUsers(); }
          catch (cause) { lifecycle.disabled = false; card.append(make("p", cause instanceof Error ? cause.message : "User status could not be changed.")); }
        });
        actions.append(reset, lifecycle); card.append(actions); users.append(card);
      }
    } catch (cause) { users.replaceChildren(make("p", cause instanceof Error ? cause.message : "User management is unavailable.")); }
  }
  createForm.addEventListener("submit", async (event) => {
    event.preventDefault(); create.disabled = true; result.textContent = "";
    try {
      await json(await fetch("/api/users", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ email: email.value, initialPassword: initialPassword.value }) }));
      email.value = ""; initialPassword.value = ""; result.textContent = "User created. Share the initial password out of band."; await loadUsers();
    } catch (cause) { result.textContent = cause instanceof Error ? cause.message : "User could not be created."; }
    finally { create.disabled = false; }
  });
  await loadUsers();
  try {
    async function all(path) {
      return collectAdminPages(async (cursor) => json(await fetch(`${path}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`)));
    }
    const users = await all("/api/admin/users");
    if (!users.length) { panel.append(make("p", "No users found.")); return; }
    for (const user of users) {
      const card = make("article"); card.className = "client-card elevated";
      card.append(make("h2", user.email));
      const clients = make("button", "Show client metadata"); clients.type = "button";
      const details = make("div"); details.className = "admin-client-details"; details.hidden = true;
      details.id = `admin-client-metadata-${user.id}`; details.setAttribute("aria-live", "polite");
      clients.setAttribute("aria-controls", details.id); clients.setAttribute("aria-expanded", "false");
      clients.addEventListener("click", async () => {
        if (details.dataset.loaded === "true") {
          details.hidden = !details.hidden;
          clients.textContent = details.hidden ? "Show client metadata" : "Hide client metadata";
          clients.setAttribute("aria-expanded", String(!details.hidden));
          return;
        }
        clients.disabled = true;
        details.hidden = false; details.replaceChildren(make("p", "Loading client metadata…"));
        clients.setAttribute("aria-expanded", "true");
        try {
          const page = await all(`/api/admin/users/${encodeURIComponent(user.id)}/clients`);
          const view = adminClientMetadataView(page);
          details.replaceChildren(); details.dataset.loaded = "true";
          if (view.empty) details.append(make("p", view.message));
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
            clientCard.append(conversations); details.append(clientCard);
          }
          clients.textContent = "Hide client metadata";
        } catch (cause) {
          details.replaceChildren(make("p", cause instanceof Error ? cause.message : "Client metadata could not be loaded."));
          clients.textContent = "Retry client metadata";
        }
        finally { clients.disabled = false; }
      });
      card.append(clients, details); panel.append(card);
    }
  } catch (cause) { panel.append(make("p", cause instanceof Error ? cause.message : "Administration is unavailable.")); }
}

function renderAccount() {
  const panel = make("section"); panel.className = "panel";
  panel.append(navigation("account"), make("h1", "Account"), make("p", currentViewer?.email || ""));
  const form = make("form");
  const oldLabel = make("label", "Current password"); const oldPassword = make("input"); oldPassword.type = "password"; oldPassword.required = true; oldPassword.autocomplete = "current-password"; oldLabel.append(oldPassword);
  const newLabel = make("label", "New password"); const newPassword = make("input"); newPassword.type = "password"; newPassword.required = true; newPassword.minLength = 8; newPassword.autocomplete = "new-password"; newLabel.append(newPassword);
  const submit = make("button", "Change password"); submit.type = "submit";
  const result = make("p");
  form.append(oldLabel, newLabel, submit, result);
  form.addEventListener("submit", async (event) => {
    event.preventDefault(); submit.disabled = true; result.textContent = "";
    try {
      await json(await fetch("/account/password", { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ oldPassword: oldPassword.value, newPassword: newPassword.value }) }));
      oldPassword.value = ""; newPassword.value = ""; result.textContent = "Password changed. Other signed-in sessions were invalidated.";
    } catch (cause) { result.textContent = cause instanceof Error ? cause.message : "Password could not be changed."; }
    finally { submit.disabled = false; }
  });
  panel.append(form); app.replaceChildren(panel);
}

async function renderMcpApps() {
  const panel = make("section"); panel.className = "panel app-page mcp-page";
  const grantsContainer = make("section"); grantsContainer.className = "mcp-grant-list";
  grantsContainer.setAttribute("role", "region"); grantsContainer.setAttribute("aria-label", "Connected MCP apps"); grantsContainer.tabIndex = 0;
  grantsContainer.append(make("p", "These apps have an active, client-specific authorization grant. Revoking access immediately denies the gateway grant."));
  panel.append(navigation("mcp"), make("h1", "Connected MCP apps"), grantsContainer);
  app.replaceChildren(panel);
  try {
    const grants = await json(await fetch("/api/mcp-grants", { headers: { accept: "application/json" } }));
    if (!grants.length) { grantsContainer.append(make("p", "No MCP apps are connected.")); return; }
    for (const grant of grants) {
      const card = make("article"); card.className = "client-card elevated";
      const connections = grant.clients.map((client) => client.label || `${client.platform} connection`).join(", ") || "none";
      const title = make("h2", grant.application.displayName || grant.application.name);
      const reportedName = make("p", `Reported by MCP client: ${grant.application.name}`); reportedName.className = "muted";
      card.append(title, reportedName, make("p", `Permissions: ${grant.scopes.join(", ") || "none"}`), make("p", `Connections: ${connections}`));
      const nameForm = make("form"); nameForm.className = "compact-form";
      const nameLabel = make("label", "Your name for this MCP app (optional)");
      const nameInput = make("input"); nameInput.maxLength = 128; nameInput.value = grant.application.displayName || ""; nameInput.autocomplete = "off";
      const saveName = make("button", "Save name"); saveName.type = "submit";
      const nameResult = make("p"); nameResult.className = "muted";
      nameLabel.append(nameInput); nameForm.append(nameLabel, saveName, nameResult);
      nameForm.addEventListener("submit", async (event) => {
        event.preventDefault(); saveName.disabled = true; nameResult.textContent = "";
        try {
          const updated = await json(await fetch(`/api/mcp-grants/${encodeURIComponent(grant.grantId)}/display-name`, {
            method: "PATCH", headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" }, body: JSON.stringify({ displayName: nameInput.value }),
          }));
          title.textContent = updated.displayName || grant.application.name;
          nameInput.value = updated.displayName || "";
          nameResult.textContent = updated.displayName ? "Name saved." : "Custom name cleared.";
        } catch (cause) { nameResult.textContent = cause instanceof Error ? cause.message : "The name could not be saved."; }
        finally { saveName.disabled = false; }
      });
      card.append(nameForm);
      const revoke = make("button", "Revoke access"); revoke.type = "button"; revoke.className = "destructive-button";
      revoke.addEventListener("click", async () => {
        if (!confirm(`Revoke ${grant.application.name}'s access?`)) return;
        revoke.disabled = true;
        try { await json(await fetch(`/api/mcp-grants/${encodeURIComponent(grant.grantId)}`, { method: "DELETE", headers: { "x-csrf-token": cookie("cg_csrf") || "" } })); card.remove(); }
        catch (cause) { revoke.disabled = false; card.append(make("p", cause instanceof Error ? cause.message : "Access could not be revoked.")); }
      });
      card.append(revoke); grantsContainer.append(card);
    }
  } catch (cause) { grantsContainer.append(make("p", cause instanceof Error ? cause.message : "Connected apps could not be loaded.")); }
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

async function renderConsent(generation) {
  app.replaceChildren(make("p", "Loading your session…"));
  try { currentViewer = await loadViewer(); } catch (cause) {
    if (isActiveRender(generation)) app.replaceChildren(make("p", cause instanceof Error ? cause.message : "Your session could not be verified."));
    return;
  }
  if (!isActiveRender(generation) || !currentViewer) return;
  const consentId = new URL(location.href).searchParams.get("consent_id");
  const panel = make("section"); panel.className = "panel";
  panel.append(navigation(), make("h1", "Approve access"));
  app.replaceChildren(panel);
  if (!consentId) { panel.append(make("p", "This consent request is missing its identifier.")); return; }
  panel.append(make("p", "Loading consent request…"));
  let request;
  try {
    request = await json(await fetch(`/consent?consent_id=${encodeURIComponent(consentId)}`, { headers: { accept: "application/json" } }));
  } catch (cause) {
    if (isActiveRender(generation)) panel.replaceChildren(navigation(), make("h1", "Approve access"), make("p", cause instanceof Error ? cause.message : "The consent request could not be loaded."));
    return;
  }
  if (!isActiveRender(generation)) return;
  panel.replaceChildren(navigation(), make("h1", "Approve access"), make("p", `${request.oauth_client.name} is requesting access to the clients you select below.`));
  panel.append(make("p", "Each checked client is granted individually. Clients you add later are never included automatically."));
  const selectedClients = new Set(request.preselected_client_ids || []);
  const permissionView = consentPermissionView(request.requested_scopes || []);
  const selectedScopes = new Set(permissionView.permissions.map((scope) => scope.id));
  const clients = (request.selectable_clients || []).map((client) => ({
    id: client.id,
    label: client.label || `${client.platform} client`,
    detail: client.id,
  }));
  const form = make("form");
  const permissions = selection("Permissions", permissionView.permissions, selectedScopes, "scope");
  if (!permissionView.canApprove) permissions.append(make("p", permissionView.emptyMessage));
  const nameLabel = make("label", "Your name for this MCP app (optional)");
  const nameInput = make("input"); nameInput.maxLength = 128; nameInput.value = request.owner_display_name || ""; nameInput.autocomplete = "off";
  nameLabel.append(nameInput);
  form.append(selection("Clients", clients, selectedClients, "client"), permissions, nameLabel);
  const error = make("p"); error.hidden = true;
  const actions = make("div"); actions.className = "actions";
  const deny = make("button", "Deny"); deny.type = "button";
  const approve = make("button", "Approve selected clients"); approve.type = "submit";
  if (!permissionView.canApprove) approve.disabled = true;
  actions.append(deny, approve); form.append(error, actions);
  async function decide(approved) {
    error.hidden = true; approve.disabled = true; deny.disabled = true;
    const clientIds = [...form.querySelectorAll('input[name="client"]:checked')].map((input) => input.value);
    const grantedScopes = [...form.querySelectorAll('input[name="scope"]:checked')].map((input) => input.value);
    const displayName = nameInput.value.trim() ? nameInput.value : undefined;
    if (approved && clientIds.length === 0) throw new Error("Select at least one client to approve access.");
    const result = await json(await fetch("/consent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-csrf-token": cookie("cg_csrf") || "" },
      body: JSON.stringify({ consent_id: consentId, approved, ...(approved ? { client_ids: clientIds, scopes: grantedScopes, ...(displayName === undefined ? {} : { display_name: displayName }) } : {}) }),
    }));
    location.assign(result.redirect_to);
  }
  form.addEventListener("submit", async (event) => { event.preventDefault(); try { await decide(true); } catch (cause) { error.hidden = false; showError(error, cause instanceof Error ? cause.message : "Approval failed."); approve.disabled = false; deny.disabled = false; } });
  deny.addEventListener("click", async () => { try { await decide(false); } catch (cause) { error.hidden = false; showError(error, cause instanceof Error ? cause.message : "Denial failed."); approve.disabled = false; deny.disabled = false; } });
  panel.append(form); app.replaceChildren(panel);
}

async function renderApplication() {
  const generation = ++activeRenderGeneration;
  stopPairingStream();
  if (location.pathname === "/login") return renderLogin();
  if (location.pathname === "/consent") return renderConsent(generation);
  try { currentViewer = await loadViewer(); } catch (cause) {
    if (isActiveRender(generation)) app.replaceChildren(make("p", cause instanceof Error ? cause.message : "Your session could not be verified."));
    return;
  }
  if (!isActiveRender(generation) || !currentViewer) return;
  const route = applicationRoute(location.href, location.origin);
  if (route === "pairing") return renderPairing();
  if (route === "inbox") return renderInbox();
  if (route === "mcp") return renderMcpApps();
  if (route === "account") return renderAccount();
  if (route === "admin") return renderAdmin();
  return renderDashboard(generation);
}

window.addEventListener("popstate", () => { void renderApplication(); });
void renderApplication();
