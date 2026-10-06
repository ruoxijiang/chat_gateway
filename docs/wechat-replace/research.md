# WR0 — self-hosted E2EE messenger research

Date: 2026-10-06. Status: research recommendation selected for a **disposable
pilot**, not a production adoption decision. See [WR1 pilot plan](pilot-plan.md)
for the user's subsequently authorized VPS deployment and its unverified E2EE
acceptance criteria. This is a separate product track on branch
`WeChat-replace`; the existing Chat Gateway design spec and plan still govern
the gateway.

## Product brief and boundary

The proposed product is a browser-first, self-hostable messenger with
username/password login, direct and group conversations, text, images, files,
history, offline delivery, and end-to-end encryption (E2EE). Voice and video
calls are not required. Mobile-native clients, federation, public signup,
contact discovery, and an AI/MCP integration policy remain decisions rather
than assumed first-release features.

This is **not** simply another gateway adapter. The current gateway's §2
non-goals structurally exclude creating conversations or managing contacts,
and its D1/R2/MCP/admin-content paths can hold and disclose message plaintext.
A new messenger must support conversation creation while keeping ordinary
human-to-human plaintext off its server. Reusing the existing gateway message
store as the primary messenger backend would contradict E2EE. If an AI/MCP
agent is later invited into a room, it must be an explicit cryptographic
participant; it can then read that room's plaintext and needs separate user
notice, consent, retention, and access rules. It cannot silently read E2EE
rooms from the server.

## Candidate comparison

| Stack | Fit for browser-first E2EE messaging | Main tradeoff |
| --- | --- | --- |
| **Matrix + Synapse + Element Web** | Strongest fit: self-hosted homeserver and static web client; password accounts; direct/group chat, files, multi-device E2EE and recovery. | Synapse needs a persistent service and PostgreSQL for production, separate from this Workers-only gateway. E2EE is normally a client default, not automatically a strict all-room product policy; key recovery adds a second user secret. Synapse and Element Web are AGPL/commercial dual-licensed. |
| **XMPP + Prosody + Converse** | Viable lighter stack: Prosody has hashed-password auth and WebSocket; Converse is a browser client with direct/group chat, OMEMO and encrypted files. | More assembly and compatibility testing across XMPP extensions and clients. Converse warns that decrypted OMEMO history may be lost when local storage is pruned; browser-delivered code remains a trust boundary. |
| **Rocket.Chat self-managed** | Full web messenger with optional E2EE for DMs and private rooms, including files. | Encryption must be enabled/configured and is unavailable for public channels; users save and enter a separate E2EE password. Bots may not read encrypted messages without E2EE support. Its source tree has mixed community/enterprise licensing, requiring review before forking. |
| **SimpleX Chat + self-hosted SMP relay** | Strong privacy design and self-hostable relays. | Current first-party clients are mobile, desktop, and terminal, not a ready browser chat UI; its account/identity model is not ordinary username/password. It would leave the largest requested feature to build ourselves. |

Evidence: [Element features](https://element.io/user-guide), [Element Web
installation](https://github.com/element-hq/element-web/blob/develop/docs/install.md),
[Element password onboarding and secure backup](https://docs.element.io/latest/element-support/quick-start-guide/onboarding/),
[Element encryption defaults](https://github.com/element-hq/element-web/blob/develop/docs/e2ee.md),
[Synapse installation and PostgreSQL advice](https://element-hq.github.io/synapse/latest/setup/installation.html),
[Synapse room-encryption configuration](https://element-hq.github.io/synapse/latest/usage/configuration/config_documentation.html#encryption_enabled_by_default_for_room_type),
[Synapse license](https://github.com/element-hq/synapse),
[Converse features and web threat model](https://conversejs.org/docs/features/),
[Converse history behavior](https://conversejs.org/docs/configuration/),
[Prosody authentication](https://prosody.im/doc/authentication),
[Prosody HTTP/WebSocket](https://prosody.im/doc/http),
[Rocket.Chat E2EE behavior](https://docs.rocket.chat/docs/end-to-end-encryption-user-guide),
[Rocket.Chat licensing](https://github.com/RocketChat/Rocket.Chat/blob/develop/LICENSE),
[SimpleX clients](https://github.com/simplex-chat/simplex-chat), and
[SimpleX server model](https://simplex.chat/docs/server.html).

## Recommendation to test, not yet adopt

Run a **disposable proof of concept with unmodified Synapse + Element Web**
before writing a new messaging backend or crypto protocol. This should be a
separate deployment: Element Web can be hosted as static web assets, while
Synapse runs on a persistent container/VM with PostgreSQL and HTTPS. The
production Matrix `server_name` is effectively permanent, so pick only a
throwaway name for the proof of concept. Keep calls and federation out of the
initial test unless later required; neither is needed to test local messaging.
Use administrator-provisioned password accounts first, without adding another
OAuth/login layer. Do not clone, install, or deploy third-party code until a
version, license, hosting budget, and rollout scope are approved.

The proof of concept should verify, with two real users and multiple browser
sessions: password login; encrypted DMs and invite-only groups; text, image,
and file delivery; offline catch-up; device verification; backup/recovery on a
fresh browser; and failure behavior after losing all devices and the recovery
key. Configure Synapse's `encryption_enabled_by_default_for_room_type` for
the intended locally created rooms, but test that every supported creation
path really results in encrypted rooms. Element currently lets users opt out
when creating private rooms unless server policy overrides it. Do not claim
"E2EE mandatory" merely because a UI defaults to it. Test non-Element and
future federation paths separately if they become product requirements.

Security/operations review for the proof of concept: isolate the Element
origin from the homeserver origin; serve the browser app over HTTPS with a
strict CSP and safe cache headers; inspect encrypted media handling; test
backup/restore and upgrades; establish account-abuse controls; and review
AGPL obligations before modifying or shipping either component. A browser
app's E2EE protects against a server that stores/relays ciphertext, **not**
against a compromised origin serving malicious JavaScript. Password login
authenticates the account, while a separate recovery key protects encrypted
history; password reset alone is not key recovery.

Sources: [Element Web security notes](https://github.com/element-hq/element-web/blob/develop/apps/web/README.md),
[Element recovery key](https://element.io/en/help),
[Synapse security guidance](https://element-hq.github.io/synapse/latest/setup/security.html),
[Matrix client SDKs for a future explicit bot](https://matrix.org/ecosystem/sdks/),
and [Matrix E2EE client model](https://matrix.org/docs/matrix-concepts/end-to-end-encryption/).

## Decisions required before a build plan

1. Is this an independent human messenger, or must Chat Gateway/MCP agents
   participate from day one? If agents are needed, which rooms explicitly
   include them and may expose plaintext to gateway retention/admin paths?
2. Is "E2EE required" limited to private DMs/groups on our server, or must it
   prohibit plaintext in **every** room and across federated/third-party
   clients? The latter needs a stricter policy and adversarial testing.
3. Is a separate persistent Synapse/PostgreSQL deployment acceptable, or is
   Cloudflare Workers-only hosting a hard requirement?
4. Should accounts be admin-created only, or can users sign themselves up?
   Decide email recovery, anti-abuse, and account deletion separately from
   the initial username/password login.
5. Is federation with other Matrix servers needed? This affects identity,
   moderation, metadata exposure, and operations. It is not required for a
   single-server first release.

Until those decisions and the proof of concept are complete, do not add new
gateway contracts, reuse plaintext message storage, or implement custom E2EE.
