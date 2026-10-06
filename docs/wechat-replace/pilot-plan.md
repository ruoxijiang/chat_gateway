# WR1 — disposable Matrix browser-messenger pilot

Date: 2026-10-06. Status: **infrastructure deployed; human E2EE acceptance pending**.
This is an independent product experiment, not a Chat Gateway adapter or a
production launch. The user authorized use of the existing `matrix_server`
Lightsail VPS and the `matrix-stage.gtkrab.net` identity; the separate
`chat-stage.gtkrab.net` name is for Element Web. A second web client,
FluffyChat, uses `fluffy-stage.gtkrab.net`. These names point to the same VPS,
but each web client and the homeserver have distinct browser origins.

## Scope and architecture

- Ubuntu 24.04 VPS, 2 vCPU, 3.8 GiB RAM, 80 GB disk.
- Caddy on host terminates HTTPS on TCP 443 using TLS-ALPN-01, since TCP 80 is
  not open. `matrix-stage.gtkrab.net` proxies only Matrix client endpoints to
  Synapse. `chat-stage.gtkrab.net` serves Element Web and
  `fluffy-stage.gtkrab.net` serves FluffyChat Web. No federation listener or
  public admin route is exposed; services publish only loopback ports.
- Synapse v1.161.0, PostgreSQL 16.15, Element Web v1.12.30, and FluffyChat Web
  v2.10.0 run via Compose. FluffyChat is a parallel client, not a replacement;
  both use the same Matrix accounts and rooms. Its web configuration sets the
  pilot homeserver as the default.
  PostgreSQL and Synapse data persist on the VPS. Secrets and the signing key
  remain on the VPS, outside Git.
- Administrator-created password accounts only. Public signup and guest access
  are disabled at Synapse. Element hides registration, public-room creation,
  calls, and identity-server features for this pilot. FluffyChat may display
  UI for features the server does not offer; the server-side policy remains
  authoritative.
- New locally created rooms default to E2EE (`all`). This is a default, **not
  a proved mandatory-encryption policy** for arbitrary Matrix clients. The
  server still sees account, device, room, timing, and traffic metadata.
- No gateway/MCP bot is present. A future bot would have to join explicitly as
  an E2EE participant and receive a separate privacy review.

Deployable configuration and operator commands live in
[`deploy/matrix-stage/README.md`](../../deploy/matrix-stage/README.md).

## Observed checks, 2026-10-06

- SSH host key at the new IP `54.201.59.39` matched the previously approved
  Ed25519 fingerprint for this VPS.
- Both DNS A records resolved to that IP. Caddy obtained trusted certificates
  for the Matrix and Element hostnames over 443.
- All three containers reported healthy. Public HTTPS returned 200 for Matrix
  client versions, password-login discovery, Matrix client well-known, Element
  root, and Element config. The Element UI rendered a username/password sign-in
  page for `matrix-stage.gtkrab.net`, without a signup link.
- Public federation and Synapse admin URLs returned 404. The active Synapse
  config reported PostgreSQL, public signup disabled, and `all` for the local
  room encryption default.
- No pilot user accounts, conversations, or media delivery were tested yet.

The user subsequently reported successful two-account chatting in Element;
E2EE verification, recovery, media, and offline catch-up have not been
independently verified. FluffyChat deployment and its browser checks are
tracked separately in this pilot rather than treated as acceptance of those
remaining criteria.

## Parallel FluffyChat Web rollout, 2026-10-06

- The user added `fluffy-stage.gtkrab.net` DNS. The VPS resolver returned the
  stage IP. The official FluffyChat v2.10.0 image was pulled by digest and
  started on loopback port 8081; existing services were not recreated.
- The upstream image's default Nginx config lacks a fallback for direct SPA
  routes, which would return 404, so a small local Nginx config adds an
  `index.html` fallback. Local `/` and `/login` both returned 200;
  `/config.json` returned the stage homeserver.
- Caddy validation passed and HTTPS served the FluffyChat root and `/login`
  with a trusted certificate and 200 responses. The public config returned
  `matrix-stage.gtkrab.net`; the Matrix API accepted a CORS preflight from the
  FluffyChat origin. Element and Matrix endpoints continued returning 200.
- The local macOS resolver initially held an NXDOMAIN result, so the first
  public HTTPS checks used the known VPS IP with normal hostname/SNI and
  certificate verification. On retry after DNS refreshed, ordinary DNS and
  HTTPS worked. The in-app browser rendered the FluffyChat landing page,
  preselected `matrix-stage.gtkrab.net`, and reached its Matrix ID/password
  form; no browser console errors were reported. The agent did not enter
  credentials.
- The user subsequently reported signing in to FluffyChat with an existing
  pilot account and chatting with another user. This validates basic account
  reuse and message exchange by user report, but not media, offline catch-up,
  responsive layout across devices, E2EE device verification, or cross-client
  encrypted-history recovery.

## Acceptance before treating this as a messaging alternative

1. Create two administrator-approved pilot accounts, with passwords supplied
   interactively rather than in chat or shell history.
2. In separate fresh browsers, log in, create a DM and invite-only group, and
   verify each room has `m.room.encryption` before any message is sent.
3. Exchange text, image, and a non-sensitive file; verify both delivery and
   offline catch-up. Inspect server-side events to confirm message bodies are
   ciphertext, not plaintext.
4. Verify a second device and restore encrypted history with a recovery key
   in a fresh browser. Test the expected loss of history when both devices and
   the recovery key are unavailable.
5. Review public-room/federation bypasses, browser-origin security, account
   abuse controls, backup/restore, update procedure, AGPL obligations, and
   actual VPS cost before any production decision. The 4 GiB VPS and absence
   of offsite backups are pilot limitations, not production sign-off.

Do not migrate WeChat users or message history into this pilot. Do not reuse
the Chat Gateway D1/R2 plaintext paths as Matrix storage.
