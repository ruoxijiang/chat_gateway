# Chat Gateway — Design Spec (Draft v0.2)

Status: **draft, for review**. Written before any code exists. Revised
after an independent architecture review (2026-08-16) surfaced two
blocking issues in the original runtime design (§4.1, §4.2) plus several
gaps in the adapter interface, auth model, and WeChat integration detail
— all incorporated below. Several decisions remain open and are marked
as such in §15 — validate before building.

## 1. Goal

A multi-tenant gateway, hosted on Cloudflare Workers (UI included, as
Workers static assets — see §4's correction), that lets
external OAuth clients (via REST or MCP) send and receive chat messages
(text, files, images) through end users' existing chat accounts on
third-party platforms (WeChat first, then WhatsApp, Telegram, ...).

Each end user connects one or more platform accounts ("**clients**") to
the gateway. Third-party apps authenticate as OAuth clients scoped to an
explicit, enumerated set of one user's clients (see §7 for the full
scope model), or — for the admin only — across users.

## 2. Non-goals (explicit exclusions)

The gateway intentionally does **not** support:

- Creating or deleting chats/groups
- Deleting messages
- Adding, editing, or deleting contacts

It is a messaging conduit over *existing* conversations and contacts, not
a chat-management tool. Every adapter and API surface below is designed
to make these operations structurally absent, not just unexposed in the
UI — the underlying adapter interface has no method for them.

**Forced consequence for WeChat (see §3, §14):** the iLink protocol has
no roster endpoint and no way to originate contact with someone who
hasn't messaged the bot first. Combined with the non-goals above, this
means the WeChat adapter can only ever reply within conversations that
were *inbound-initiated* — the gateway cannot cold-start a conversation
with anyone, on any platform where that's the discovery model. This is
a product constraint, not just an implementation detail, and API
consumers need to see it stated plainly (§8), not discover it as an
opaque 4xx.

## 3. WeChat integration: the iLink protocol (verified)

**Correction from an earlier draft of this spec:** an initial pass found
the "iLink protocol" only through third-party search results and flagged
it as likely misinformation. That was too hasty. It has since been
verified directly against GitHub's API (not just rendered HTML, which
can be spoofed) and against the actual source of the reference client:

- `github.com/Tencent/openclaw-weixin` — repo `owner.id` matches the
  `Tencent` org's `id` (`18461506`), and the org is domain-verified
  (`is_verified: true`, controls `opensource.tencent.com`). MIT
  licensed. Not a fork, not archived. Pinned at commit `cef0bfc3`
  (2026-06-25) for everything cited below.
- It is a channel plugin for **OpenClaw**, Tencent's agent-gateway CLI
  (`docs.openclaw.ai`), which is itself real, not fabricated.
- The plugin's own source (`src/api/api.ts`, `src/auth/login-qr.ts`)
  shows the entire protocol — QR login included — is plain HTTP/JSON
  against `https://ilinkai.weixin.qq.com`, callable directly with
  `fetch()`. There is no proprietary native handshake to reimplement,
  and **no dependency on running the OpenClaw Node CLI at runtime** — it
  can be reimplemented directly as a Workers/Durable Object HTTP client,
  using this repo as a reference rather than as an installed dependency.
  See §14 for the verified endpoint/flow reference.

The earlier caution about *not* trusting the cluster of third-party
"iLink SDK" repos (`the-yex/wechat-ilink-sdk`, `openilink-hub`,
`corespeed-io/wechatbot`, etc.) still stands — those are unrelated,
unvetted third parties. None of them are needed: build the adapter
directly against Tencent's own documented protocol (§14).

### Important scope correction: this is a bot identity, not account puppeteering

The protocol is **not** "log in as your personal WeChat account and
message any of your existing contacts as yourself." It's a bot-identity
model:

- Pairing (`get_bot_qrcode` → user scans with their personal WeChat →
  `confirmed`) binds *one WeChat user* as the controlling owner of *one
  bot instance* and returns a `bot_token` for that bot.
- The bot has its own conversations — with the owner, and with anyone
  else who has messaged it. `allowFrom` (`src/auth/pairing.ts`) is a
  **local inbound filter only** — it tells the adapter which
  `from_user_id`s to process, it is not an upstream roster and does not
  grant the bot any ability to *reach* someone who hasn't messaged it
  first. (An earlier draft of this section described it as something
  users get "added" to for outbound reach — that overstated what it
  does; corrected here.)
- `WeixinMessage.group_id` confirms group-chat support, but the bot has
  to be a participant (e.g. added to the group), not silently relaying
  a user's existing group memberships.
- There is no "list all my conversations/contacts" endpoint. Discovery
  is reactive: you learn about a conversation when a message arrives
  via `getUpdates`.

This maps cleanly onto the gateway's `Client` = "one bot instance,
owned/paired by one gateway user," and `Conversation`/`Contact` are
whoever the bot has exchanged messages with or allow-listed — closer to
"each user runs a WeChat bot the gateway operates on their behalf" than
to "relay my existing WeChat DMs through an API."

**Decision: adopted.** The bot-instance model is the accepted design for
the phase-1 WeChat adapter — build directly against §14.

The architecture below is written so this decision is isolated to one
adapter module and does not block building everything else.

## 4. High-level architecture

```
                         ┌─────────────────────────┐
                         │   Admin / User Web UI    │
                         │ (chat-gateway-ui Worker,  │
                         │  static assets + SSE)    │
                         └────────────┬─────────────┘
                                      │ REST (same API as OAuth clients)
                                      ▼
┌───────────────┐   OAuth 2.1 +   ┌─────────────────────────┐
│  3rd-party App│───PKCE tokens──▶│      API Worker          │
│ (REST client) │                 │  (all business logic)    │
└───────────────┘                 │                          │
┌───────────────┐   MCP/HTTP +    │  - authn/authz            │
│  MCP Client    │───same tokens──▶  - conversations/messages │
│ (agent, IDE…) │                 │  - adapter orchestration  │
└───────────────┘                 └────────┬─────────┬───────┘
                         ┌─────────────────┐│         │
                         │   MCP Worker     ││         │
                         │ (thin proxy only,││         │
                         │  no business     ││         │
                         │  logic)          │◀         │
                         └─────────────────┘           │
                                                         ▼
                                          ┌───────────────────────────┐
                                          │ Client Session DOs         │
                                          │ (one Durable Object per    │
                                          │  connected platform client)│
                                          │  - holds live connection   │
                                          │  - platform adapter logic  │
                                          └──────────┬──────────────────┘
                                                      │
                                    ┌─────────────────┼──────────────────┐
                                    ▼                 ▼                  ▼
                             WeChat adapter    WhatsApp adapter   Telegram adapter
                             (phase 1,         (phase 2)          (phase 2)
                              alarm-driven
                              poll loop —
                              see §4.1)

Storage: D1 (relational: users, clients, conversations, messages
         metadata, oauth clients/grants), R2 (media blobs), KV (session/
         token cache, rate-limit counters), Queues (inbound event fan-
         out, outbound send retries).
```

**DEVIATION, adopted (S0.6, 2026-08-17):** the UI is a Worker
(`chat-gateway-ui`) with static assets, not a Cloudflare Pages project —
this spec originally said "Pages" throughout §4/§11. Reasoning: Cloudflare's
current guidance treats Workers static assets as the forward path (Pages
Functions has a narrower feature matrix, notably around Durable Objects and
observability — confirmed against current Cloudflare docs during S0.6, not
assumed), and §11's pairing flow needs a live SSE endpoint (§11's pairing
state machine), which is a natural `fetch` handler on the same Worker that
serves the built SPA (`assets.directory` in `wrangler.jsonc`,
`not_found_handling: "single-page-application"` for client-side routing,
`run_worker_first` scoped only to the small set of UI dynamic endpoints
(session routes, pairing events, and the session-owned client-list bridge),
so everything else still serves as a plain cached static asset). Practical effect: one
more Worker alongside `chat-gateway-api` and `chat-gateway-mcp`, deployed
the same way, not a separately-shaped product. Traded away: Pages' git-
triggered CI/CD with automatic per-branch preview URLs (Workers has an
opt-in equivalent, not automatic) and its automatic SPA/404
auto-detection (explicit config here instead). Full reasoning in
`docs/decisions/0002-platform-choices.md`.

Key structural decision: **the MCP Worker contains no business logic.**
Every MCP tool call is a direct, typed translation to an API Worker REST
call using the caller's own OAuth token. This keeps exactly one
implementation of every rule (permissions, non-goals, validation) and
avoids the two surfaces drifting apart. The MCP Worker uses the official
SDK-v2 `createMcpHandler` and `McpServer` factory directly as a stateless
HTTP handler. This retains the protocol implementation upstream without
adding Cloudflare's broad `agents` package merely for its thin Worker wrapper.
It does not use the older stateful `McpAgent` class, which is feature-frozen;
the stateless model fits a proxy-only MCP layer well.

**Why Durable Objects for client sessions:** each connected platform
client (a logged-in WeChat/WhatsApp/Telegram session) is exactly the
"single-writer stateful coordination point" Durable Objects are for —
one object per client owns the live connection (WebSocket/long-poll/
whatever the platform requires), serializes sends so message order is
preserved, and persists reconnect/session tokens in its own storage. The
API Worker never talks to a platform directly; it always routes through
the owning client's DO by ID.

### 4.1 Runtime loop: alarm-driven, not a persistent `fetch()` loop

**Correction from an earlier draft:** "holds the live connection" was
under-specified to the point of being wrong for a long-poll adapter like
WeChat's. A naive `while (true) { await getUpdates() }` inside a DO does
not stay alive: a pending `fetch()` blocks hibernation but does **not**
count as activity that resets the eviction clock, and a DO with no
incoming request/event for 70–140s is evicted regardless of an
in-flight subrequest. That loop would be silently killed roughly every
other 35s poll cycle, with no error surfaced anywhere.

The normative pattern for any long-poll-based adapter (WeChat today):

1. An **alarm handler**, not a background loop, drives polling. Each
   alarm firing is itself an event, which resets the eviction clock.
2. Inside one alarm firing, run a bounded number of `getUpdates` cycles
   (e.g. up to the ~15-minute practical ceiling for keeping a DO warm
   via repeated events), then re-arm the alarm before returning.
3. Persist the opaque `get_updates_buf` cursor to the DO's own storage
   after **every** cycle, not just on clean shutdown — an eviction
   mid-loop must not lose the cursor and cause replayed or dropped
   messages.
4. WebSocket-based adapters (a future platform) are the one case that
   genuinely benefits from hibernation (`ctx.acceptWebSocket`) — this
   alarm pattern is specifically for long-poll platforms.

This governs every long-poll adapter, so it belongs here in the shared
architecture, not restated per adapter.

**Correction (T3.3, 2026-08-19):** `contracts/adapter.ts`'s `PlatformAdapter`
had no method the alarm loop above could actually call. `onInboundMessage`
is push-shaped — it fires whenever the adapter's own internal machinery
decides to — but nothing external existed to make that machinery decide
anything on a schedule, and rule 1 above forbids the adapter running its own
background loop to drive itself (that would just relocate the forbidden
`while (true)` one level down, inside the adapter instead of the DO). The
missing piece is a pull: `pollOnce(cursor)`, added to `PlatformAdapter`,
runs exactly one `getUpdates` round-trip and resolves with the next cursor
and how many messages it delivered (via the existing `onInboundMessage`
handlers, unchanged — `pollOnce`'s caller never sees message bodies
directly). The alarm handler calls this once per cycle, up to the bounded
count rule 2 already specifies. Evidence: found while implementing T3.3 —
the alarm driver had nothing to call.

### 4.2 Cost model

A DO that never satisfies hibernation preconditions (an outstanding
`fetch()` or a running alarm handler both disqualify it) bills for
wall-clock duration the whole time it's active. Rough numbers for a
*continuously* polling client: ~2.6M seconds/month × 128MB ≈ 332,000
GB-s — close to the entire monthly included allowance (400,000 GB-s)
for **one** client, then roughly $4/client/month above that. Fifty
active clients is on the order of $200/month in DO duration alone,
before request charges, R2, D1, or Queues.

This is high enough to shape the design, not just a footnote:

- Poll continuously only for clients with something actually listening
  (an attached webhook subscriber, an open MCP/REST session recently
  active). Idle clients use a longer alarm interval and accept the latency
  tradeoff; T15.13 shortens that interval to one minute, subject to staging
  cost measurement before production promotion.
- Revisit "one DO per client, always-on" as the default before phase-1
  ships wide — it may need to be "one DO per client, alarm cadence
  scaled to demand" from day one rather than as a later optimization.

**Addition (T3.3, 2026-08-19) — the concrete demand-scaled ladder.** S0.3
measured this pattern for real (`spikes/s0.3-do-eviction/README.md`):
continuous ~35s-cadence polling landed within 1.02x–1.05x of this section's
332,000 GB-s/month estimate, confirming the "within ~2x → demand-scaled
cadence is mandatory" branch. This section previously said only "e.g. every
few minutes" for idle cadence; T3.3 needs actual numbers to implement
against, so this fills them in as a concrete ladder rather than an
illustrative range. The current two tiers are keyed off an **interest** registration (a
TTL in DO storage, refreshed by whatever external signal is listening — an
attached webhook subscriber or an open MCP/REST session, T6.2's job to wire;
T3.3 only builds the storage/decision mechanism, deliberately unwired to any
real signal source until T6.2 exists):

| Tier | When | Cadence | Cycles per alarm firing |
|---|---|---|---|
| **hot** | interest TTL not yet expired | 35,000ms (matches WeChat's own long-poll timeout, S0.3 — polling faster than the platform's own blocking call is impossible; slower defeats "hot") | bounded, up to a 240,000ms (4 min) ceiling per firing — `floor(240000 / cadenceMs)` — the one ceiling value S0.3 actually measured cost and eviction behavior against, not the plan's untested "~15 minutes" illustrative figure |
| **idle** | no live interest lease | 60,000ms (1 min), single cycle per firing | 1 |

**Correction (T15.13, 2026-10-06) — two-tier polling.** T3.3 originally used a
two-minute warm grace at 60s between 35s hot and 5-minute idle polling. Its
purpose was to avoid a large latency cliff when a short-lived interest lease
ended. With the user-requested one-minute idle cadence, warm and idle would
poll at the same frequency, so the grace tier adds state without changing
behavior. An expired lease now moves directly to idle. This increases quiet
client poll frequency by up to roughly fivefold; verify actual latency and
duration cost in staging before production promotion. The historical S0.3 and
T3.3 measurements remain measurements of the earlier ladder, not evidence
that the revised idle cost has been measured.

**Backoff.** `consecutiveFailures > 0` multiplies the tier's cadence by
`2^min(consecutiveFailures, 5)`, capped separately at 300,000ms, and
forces single-cycle-per-firing regardless of tier — a failing platform gets
progressively less-frequent single pokes, never a tight bounded loop hammering
it repeatedly within one firing. The old 5-minute idle value remains the
failure-backoff ceiling even though healthy idle polling is now 1 minute.

**Eviction-recovery gap, budgeted not assumed free.** S0.3 measured 55–80s of
extra latency (6 samples, 3 independent real eviction events) every time a
polling DO is evicted and reconstructed — roughly one missed cycle's worth.
This ladder's cadences are not adjusted to compensate (recovery is inherently
bursty, not a steady-state cost worth building into every cadence number), but
any cadence SLA quoted to a caller (§13's `nextPollAt`) must be read as
"assuming no eviction since the last poll," not a hard guarantee — an
operator-facing consequence of §4.1's rule 3 keeping data safe across an
eviction, not of eviction being free.

**Correction (T15.7, 2026-09-06) — active-conversation reply-window
interest.** The original T3.3 wording correctly left every transient REST/MCP
interest source unwired, which made a normally interactive WeChat reply wait
for the then-idle five-minute poll even immediately after the gateway had sent a
message. A successful `POST /v1/conversations/{id}/messages` now registers an
interest lease on that conversation's owning client. A successfully
accepted inbound platform message renews that same lease after it is safely
handed to the inbound queue. Each renewal wakes an idle client immediately and
makes it hot; either side sending another accepted message overwrites the
expiry with the configured activity window from that event. Thus an active user↔gateway/MCP
back-and-forth remains at the ~35-second WeChat long-poll cadence without
turning every connected client into an always-on poller. A replayed idempotency
key, a rejected/failed outbound send, and an inbound message that cannot be
accepted by the queue do not renew the lease. After the last
accepted interaction, the client returns to the idle cadence (historically
through a two-minute warm grace). This is an optimization only: an
interest-registration failure must not retract an already accepted outbound or
inbound message, or weaken its idempotency/result contract. T15.13 makes this
cooldown directly enter 1-minute idle polling.

**Correction (T15.14, 2026-10-06) — longer activity window.** The T15.7 lease
was originally five minutes. The user requested ten minutes so ordinary gaps
in an active WeChat/MCP exchange do not cool the client so quickly. A fresh
accepted inbound or successfully delivered outbound message now keeps the
client hot for ten minutes from that event, then it moves directly to the
one-minute idle tier. This is gateway polling policy only: it does not extend
WeChat's iLink reply-context validity or outbound-send allowance. The longer
hot residence increases polling/DO-duration cost after each interaction;
measure that alongside T15.13's faster idle cadence in staging. A hot alarm
firing rechecks the lease between its bounded long-poll cycles: a cycle already
in flight may cross expiry, but the firing must not start another hot cycle
after the lease has expired. It then rearms at the idle cadence.

## 5. Core domain model (platform-agnostic)

| Entity | Notes |
|---|---|
| `User` | A gateway account. Owns zero or more `Client`s. |
| `Client` | One connected platform account (e.g. "Alice's WeChat"). Belongs to exactly one `User`. Has `platform`, `status` (`pairing` / `connected` / `disconnected` / `needs_reauth`), an optional user-supplied `label` (nullable; the display name a user assigns a client in the UI list — §11 — distinct from any platform-side name), platform-specific credential blob (encrypted), and platform-specific session state — for WeChat: `ilink_bot_id`, `ilink_user_id` (the owner), `base_url` (the `confirmed`/redirect base URL to use going forward, §14), and `get_updates_buf` (the long-poll cursor, persisted after every poll cycle per §4.1). **Correction (Phase 4 drift check, 2026-08-19):** `label` was added to `contracts/schema.sql`/`openapi.yaml`/`wire.ts` during T4.2 implementation (a real C1.1/C1.2/C1.5 gap — nothing in the createClient flow had anywhere to store a caller-supplied display name) but this row was never updated to mention it, leaving §5 silently incomplete against the FINAL schema. No behavior changed; this is a documentation-only correction. |
| `Conversation` | A 1-1 or group thread, scoped to a `Client`. Read/discovered from the platform, never created by the gateway — for WeChat, first observed via an inbound message, not queried. Has `type` (direct/group), `external_id` (WeChat: inbound `from_user_id` for a direct thread, `group_id` for a group), and WeChat's persisted `reply_to_user_id` (the direct sender for a direct reply; the observed `to_user_id`, distinct from `group_id`, for a group reply), plus a current `context_token` where the platform requires one for replies. The reply target and token are advanced together only from the newest inbound message in the thread; cached `display_name`/`participants`. |
| `Contact` | Read-only cache of a platform contact/participant, scoped to a `Client`. No create/edit/delete. |
| `Message` | Belongs to a `Conversation`. `direction` (inbound/outbound), `content_type` (text/image/file/...), `body` or `attachment_id`, `external_id`, `idempotency_key` (caller- or adapter-supplied; required so outbound-queue retries (§10) don't duplicate a send — WeChat has a matching `client_id` field on the wire for this), `sent_at`, `status` (queued/sent/delivered/failed), and nullable `failure_code`/redacted `failure_detail` on terminal outbound failure. No delete. |
| `Attachment` | Metadata pointing at an R2 object (media blob) plus platform CDN reference if applicable. |
| `OAuthClient` / `Grant` / `Token` | Standard OAuth 2.1 authorization-server entities. `Grant` is scoped to an explicit set of `Client` IDs (not blanket "all of this user's clients," including ones added later — see §7) plus a scope string (`clients:read`, `clients:manage`, `messages:read`, `messages:send`, `media:write`, `admin:metadata`, or `admin:content`). |

**Correction (T5.3/T5.4, 2026-09-05):** this table previously described a
direct WeChat conversation as `to_user_id`. Recorded iLink traffic establishes
that direct inbound `to_user_id` is the paired bot identity, while
`from_user_id` is the person a reply must target. The direct identity and reply
target are now both that observed sender; the existing group rule remains
unchanged. Migration `0011_wechat_direct_reply_identity.sql` repairs only
unambiguous one-participant legacy rows and fails closed for the rest rather
than guessing a recipient.

## 6. Adapter interface (the WeChat/WhatsApp/Telegram boundary)

Every platform integration implements the same interface, run inside
that client's Durable Object.

**Correction from an earlier draft (C1.3, 2026-08-17):** the sketch this
section used to inline here is superseded by `contracts/adapter.ts`,
which is now authoritative for this interface. What the old sketch said:
`connect(credentials): Promise<ClientStatus>` was the pairing entry
point, and there was no `setTyping` despite `capabilities.typing` being
declared. What's actually true: `connect()` cannot express §11's
interactive pairing — a blocking user-entered verify code, a mid-flight
host redirect, and a bounded QR-refresh ladder are all real (confirmed
live by S0.2), and no return value of `connect()` can represent "waiting
on user input right now." `contracts/adapter.ts` instead adds
`beginPairing(opts?): Promise<PairingSession>` as the pairing entry
point — `PairingSession` exposes `events` (typed `AsyncIterable<unknown>`
at the interface level, deliberately, so C1.3 stays buildable independent
of any one platform's concrete union — but assignable to, and in
practice always, an `AsyncIterable` over `contracts/pairing-events.ts`'s
`PairingEvent` union, C1.5b), `submitVerifyCode(code)`, and `abort()` —
and demotes `connect()` to
restoring an already-paired client from stored credentials after a DO
eviction (plan §4.1), not the pairing flow itself. It also adds
`setTyping(replyTarget, on): Promise<void>`, satisfying the
capability flag that previously had no matching method. Evidence: the
v0.1 spec review and the v2→v2.1 plan revision both independently flagged
`connect()`'s original signature as unimplementable for the same reason
`sendMessage`'s once was; `contracts/adapter.ts`'s file header records
both.

The non-goals in §2 are still enforced by this interface's shape, not by
application-layer checks that could be bypassed or forgotten in a new
adapter: no method exists for creating/deleting a conversation, deleting
a message, or mutating a contact, and
`contracts/adapter.conformance.test.ts` asserts that adding one fails
compilation for any conforming implementation.

**WeChat's `capabilities`:** `{ roster: false, history: false, typing:
true }`.

- `roster: false` — no roster/list endpoint exists. `listConversations()`
  /`listContacts()` are backed entirely by the gateway's own cache,
  populated as messages arrive via `getUpdates` (§4.1) — never a live
  upstream query.
- `history: false`, **not just cache-backed but structurally absent**:
  `getUpdates` is a forward-only cursor with no "fetch messages before
  X" endpoint at all. `fetchHistory()` for WeChat can only return what
  the gateway itself has already persisted since a conversation was
  first observed — there is no way to backfill anything from before
  that point. This closes §15's old "is persistence required" question:
  for WeChat, if the gateway doesn't persist, history does not exist,
  full stop.
- `sendMessage`'s `conversationId → {to_user_id, group_id?}` mapping
  additionally needs the conversation's current `context_token` (§5),
  which must be threaded from the triggering inbound message — the
  reference client logs a warning on every send made without one. For a group,
  `group_id` is the conversation ID while `to_user_id` is its separately
  persisted observed reply target; neither is supplied by the API caller.
  Outbound media is **one `MessageItem` per request**; a caption goes as
  a separate text message, not attached to the media item. The primary media
  request uses the gateway `idempotency_key` as `client_id`; its companion
  caption request uses the deterministic wire key `${idempotency_key}:caption`,
  so a queue retry cannot duplicate one half of the compound send.
- `beginPairing()` (not `connect()`, see the correction above) is the QR
  pairing flow (§11, §14); its `PairingSession.events` need the `pairing`
  progress states (QR issued, awaiting scan/verify-code, redirecting,
  confirmed/failed) generalized into the shared `PairingEvent` union
  (C1.5b), not a WeChat-only special case.

WhatsApp (Cloud API) and Telegram (Bot API) both have stable, documented,
official APIs with real roster and history endpoints (`{ roster: true,
history: true, typing: true }`) and should be materially lower-risk/more
capable to implement against this same interface in phase 2.

## 7. Auth model

Two distinct auth layers — do not conflate them:

1. **Gateway login (humans, via the UI).** Users and the admin log in to
   the `chat-gateway-ui` Worker to manage their own clients. Standard session auth
   (e.g. email/password or an upstream IdP — TBD, not blocking for this
   spec).

   **Correction (T10.1, 2026-08-23):** the earlier wording established that
   humans manage their own clients through the UI, but did not define how a
   host-only UI session reaches the API Worker to obtain the initial client
   list and health status. Public `/v1/clients` deliberately remains OAuth
   grant-only: applying a browser cookie there would erase the distinction
   between a user's complete ownership set and a third-party grant's explicit
   client enumeration. The UI therefore exposes a same-origin read-only
   `/api/clients` bridge. It forwards only `cg_session` over its API service
   binding to the API Worker's private `/_internal/ui/clients` endpoint; the
   API validates the session and returns only rows owned by that session's
   user, using the same C1.2 `ClientPage`/`Client` representation as the
   public list route. This is not a new public API surface and is never
   bearer-authenticated. The same rule applies to the browser's private
   pairing-code bridge (`POST /api/clients/{id}/verify-code` to
   `/_internal/ui/clients/{id}/verify-code`): it forwards the session and
   double-submit CSRF proof, and the API validates both ownership and the
   live pairing handle before it reaches the DO. Pairing SSE keeps its
   separately documented `oauth2-or-session` exception because `EventSource`
   cannot send a bearer header. Future UI mutations follow the same
   private-bridge model and still require the existing CSRF protection.

   **Correction from an earlier draft (T7.1, 2026-08-20):** this section had
   nothing to say about CSRF once a session cookie exists, and the gap
   surfaced only in `contracts/openapi.yaml`'s file header (flagged by
   round-3 review as a `CLAUDE.md` §4 process gap — a security decision
   about the auth model belongs here, not only in the API contract).
   `/login` sets two cookies: `cg_session` (`HttpOnly`, the actual session
   identifier) and `cg_csrf` (readable by JS, **not** `HttpOnly`, a
   double-submit CSRF token). Every mutating `sessionCookie`-authenticated
   route requires an `X-CSRF-Token` header equal to the `cg_csrf` cookie
   value **whenever a session cookie is present**; missing or mismatched
   while a session exists is `400 invalid_request`, checked before any
   session-store mutation. A request with no session cookie at all (e.g.
   logging out an already-ended session) is not a CSRF check — it stays a
   plain idempotent success. `SameSite=Lax` (already set on `cg_session`)
   already blocks a naive cross-site form POST in modern browsers; the
   double-submit token is defense in depth for older/misconfigured clients
   and is the standard pattern for a cookie that must also work with
   `EventSource`, which cannot set custom request headers (so
   `streamPairingEvents`, a GET, is correctly exempt). Shipped for
   `/logout` (the one mutating session-cookie route that exists today);
   `decideConsent` (T7.5, not yet built) will need the same treatment when
   it lands.
2. **OAuth clients (REST/MCP callers).** The gateway *is* an OAuth 2.1
   authorization server (`workers-oauth-provider` on the API Worker).
   Third-party apps register as OAuth clients, run an authorization-
   code + PKCE flow, and receive tokens carrying:
   - a scope string, one or more of: `clients:read` (list/status/contacts
     only, no message content), `clients:manage` (pair, disconnect, and
     submit a pairing verify-code — mutating client-lifecycle actions,
     kept separate from `clients:read` so a token that can merely list a
     user's clients can't also disconnect one or complete a pairing),
     `messages:read` (message history and the bytes of inbound message
     attachments), `messages:send`, `media:write`, or the admin-only
     `admin:metadata` / `admin:content` (see below) — deliberately no
     single scope that bundles read + send, so a token that can read
     history can't necessarily also send as that user;

     The consent screen shows only this exact requested subset. It never
     guesses, adds, or silently defaults permissions on an MCP client's
     behalf. An authorization request with no supported gateway scopes is
     shown as a clear non-approvable error: it could otherwise create a token
     that cannot access any gateway capability. The MCP client must request
     the needed documented scopes and restart authorization.

     **Correction from an earlier draft (C1.2, 2026-08-17):** `clients:manage`
     is new. C1.2's route registry needed to gate `POST /v1/clients`
     (register/pair), `DELETE /v1/clients/{id}` (disconnect), and
     `POST /v1/clients/{id}/verify-code` (submit a pairing code), and this
     section's original six-scope list had nothing for them — `clients:read`
     is explicitly read-only ("list/status only"), so gating mutations
     behind it would have been a silent scope-widening bug. This adds the
     seventh scope rather than repurpose an existing one.
   - an explicit, enumerated set of `Client` IDs the grant covers. A
     grant does **not** implicitly extend to clients the user adds
     later — re-consent is required, surfaced in the UI's consent
     screen at that granularity (not "access this account").

   The MCP Worker accepts the same tokens and forwards them unchanged
   as bearer auth to the API Worker — it never mints or inspects
   permissions itself.

   **OAuth credential lifetime (correction, 2026-10-17):** The pinned
   provider's original defaults gave refresh grants a fixed 30-day lifetime
   and dynamically registered clients a separate 90-day lifetime. That fixed
   deadline forced active MCP clients to reauthorize. New grants instead get
   a seven-day idle window: each successful refresh rotates the refresh token
   and moves the grant/KV expiration to seven days after that refresh. An
   expired or invalid refresh never revives a grant; access tokens still last
   one hour, and explicit revocation remains effective. Dynamic client
   registrations retain their separate 90-day lifetime; a client whose
   registration expires must register and authorize again even if it has
   kept refreshing its grant. Existing grants adopt the seven-day window on
   their first successful refresh. This uses a narrow patch to the pinned
   0.10.3 provider because its native rolling option arrived with 1.x, whose
   combined provider requires a canonical resource and would require a
   separate REST/MCP audience migration.

**Admin scope is split in two**, because they carry very different
risk: `admin:metadata` (list users, client status/counts — the actual
need behind §11's admin UI) is separate from `admin:content` (read
another user's actual message bodies), so a routine admin session never
holds standing access to everyone's private messages by default.

**Admin credential:** read from a Wrangler secret / env var at runtime,
but used **only as a one-time bootstrap** — on first run it creates the
admin account and is not treated as a live, ongoing credential after
that. All subsequent admin authentication goes through the same
session/OAuth path as any other user, against the account the bootstrap
created (which can then have normal credential rotation, and can be
disabled if compromised). A static, un-rotatable env var should not be
the standing key to every user's data indefinitely.

**Correction from an earlier draft (T7.2, 2026-08-20):** this paragraph
named three capabilities — bootstrap, credential rotation, disabling — with
no mechanism for any of them. `POST /admin/bootstrap` (UI Worker, unauthenticated,
`servers:` override like `/login`) takes `{ secret, email, password }`;
`secret` is compared (SHA-256-then-`timingSafeEqual`, so unequal-length
inputs don't leak via early return) against the `ADMIN_BOOTSTRAP_SECRET`
Wrangler secret. "One-time" is enforced by checking whether any
`users.is_admin = 1` row already exists, not by a consumed-flag on the
secret itself (simpler, and the secret staying constant is fine precisely
*because* it stops being checked against anything reachable once an admin
exists). A wrong secret and "an admin already exists" are **uniformly
rejected** (`401 unauthenticated`, `contracts/auth.ts`'s established
"never distinguish why" convention, `contracts/session-provider-stub.ts`'s
pattern) — otherwise the endpoint would let anyone probe whether bootstrap
had already happened. On success, mints a session exactly like `/login`
(same two cookies).

Credential rotation ships as `POST /account/password` (`{ oldPassword,
newPassword }`, session cookie + `X-CSRF-Token` required — the same
double-submit pattern `/logout` uses, since this mutates state) —
`oldPassword` must verify against the live hash before it's replaced, even
though the caller already holds a valid session, so a hijacked *session
cookie* alone (e.g. via XSS) cannot silently lock the real owner out.
Every session carries a non-secret `session_version`; a password change
increments the persisted value, so the next validation rejects every older
KV session without needing to enumerate or purge keys by user.

Disabling ships as a `users.disabled` column (`contracts/schema.sql`),
checked in `SessionProvider.authenticate()` (blocks new logins) **and**
`validate()` (kills already-live sessions immediately — the entire point
of "disabled if compromised" is incident response, not just closing the
door after the fact once the current session has already expired on its
own). Deliberately **no self-service HTTP route** flips this in T7.2:
"none of it requiring a redeploy" only requires that toggling the column
be a live D1 write (an ops/support action), not a code deploy — it does
not require a UI button, and a real multi-admin management surface (who
may disable whom) is a genuinely separate design question not scoped by
this task or named anywhere else in the plan yet.

**User lifecycle and connected applications (planned post-launch management
slice).** There is no public sign-up route. The one bootstrap administrator may
create ordinary email/password users through an authenticated, private UI/API
service-binding flow; the existing single-admin database invariant remains in
force, so this flow cannot create, promote, demote, or remove administrators.
The requested "delete user" operation is a truthful **deactivate** operation:
it keeps the unique email, durable messages, conversations, attachments, and
audit history, immediately denies new and existing browser sessions and OAuth
bearer access, revokes the user's provider grants, and disconnects the user's
platform clients. Reactivation restores the account but requires fresh platform
pairing. An admin supplies an initial or reset password out of band; passwords
are never returned, stored in an event record, or displayed after submission.

Administrative security actions require an append-only administrative-event
record distinct from `audit_log`, whose required client target makes it a bad
fit for user lifecycle events. Provider-token revocation and D1 cannot be one
transaction: D1 must deny access first, record the provider-revocation work,
and retry/reconcile a provider failure without re-enabling access. The same
session-version mechanism invalidates all existing browser sessions after an
admin reset, self-service password change, or deactivation.

"Connected MCP apps" means a user's active OAuth grants joined to their
registered OAuth-client metadata, not global OAuth-client registrations. A user
may inspect the client name, scopes, and enumerated gateway clients for each
active grant and revoke that grant. Revocation denies the D1 mirror immediately
and queues/retries provider revocation; it never deletes a registration that
another user could also authorize.

## 8. REST API surface (representative, not exhaustive)

```
GET    /v1/clients                        list caller's clients
POST   /v1/clients                        register a new client (start pairing)
GET    /v1/clients/{id}                   status, platform, connection state
DELETE /v1/clients/{id}                   disconnect/remove a client
POST   /v1/clients/{id}/verify-code       submit a pairing verify-code (WeChat need_verifycode step, §11/§14)
GET    /v1/clients/{id}/conversations     list conversations (read-through cache; see note below)
GET    /v1/conversations/{id}/messages    paginated history (bounded by adapter capabilities, §6)
POST   /v1/conversations/{id}/messages    send a message (text or attachment ref); requires
                                           an Idempotency-Key header, passed through to the
                                           adapter's sendMessage (§6)
POST   /v1/conversations/{id}/typing      set the typing indicator on/off; maps to the adapter's
                                           setTyping, gated by capabilities.typing (§6) — 501 when false
POST   /v1/media                          upload media, returns attachment ref + R2 key
GET    /v1/attachments/{id}                download an authorized stored message attachment
GET    /v1/conversations/{id}/contacts    read-only participant list
GET    /v1/clients/{id}/pairing/events    SSE stream of pairing progress for the §11 state machine

# Admin only
GET    /v1/admin/users                                       requires admin:metadata
GET    /v1/admin/users/{id}/clients                           requires admin:metadata
GET    /v1/admin/users/{id}/clients/{cid}/conversations       requires admin:content
GET    /v1/admin/users/{id}/clients/{cid}/conversations/{cvid}/messages   requires admin:content
```

No `POST /conversations` (create chat/group), no `DELETE /messages/{id}`,
no `/contacts` write verbs — matching §2/§6.

**DEVIATION, adopted (C1.2, 2026-08-17):** the two routes marked above —
`POST /v1/conversations/{id}/typing` and
`GET /v1/clients/{id}/pairing/events` — are new in this amendment. The
earlier text of this section listed neither, while §6 declared
`capabilities.typing: true` for WeChat and §11 required pairing progress
over SSE, so the surface this section claimed to be "representative" of had
no way to reach either. What changed: C1.3 resolved the typing asymmetry by
adding `setTyping(replyTarget, on)` to the adapter interface rather than
deleting the capability (the contract review's explicit choice between the
two, recorded there), which leaves this endpoint as the only way to reach
that method from outside the client DO; and §11's pairing state machine —
a blocking user-entered verify code, up to 3 QR refreshes, a mid-flight
host redirect, all under a 5-minute TTL — is not representable by polling
`GET /v1/clients/{id}`, which is why §11 already settled on SSE. Both
routes land in `contracts/openapi.yaml` (C1.2) in the same change as this
amendment, per `CLAUDE.md` §4; the SSE payloads are the `PairingEvent`
union in `contracts/pairing-events.ts` (C1.5b). Neither route weakens §2:
typing creates no `messages` row and mutates nothing, the SSE stream is
read-only, and the non-goal check above still holds over the full registry
(verified mechanically against the OpenAPI document, not by eye).

The route registry itself — request/response bodies, headers, pagination
cursors, per-route error sets, and JSON Schema for every §5 entity — is
`contracts/openapi.yaml`, which is authoritative over this section's
sketch for anything finer-grained than "which routes exist". That file
carries three explicitly separated registries (public API, auth surfaces,
streaming surfaces); this section covers the first, §7 the second, §11 the
third.

**There is no endpoint to originate a conversation** (no "message this
new external ID"), by design, not omission: per §2, on platforms whose
adapter has no roster (WeChat today), the gateway has no way to reach
anyone who hasn't messaged in first. `POST /v1/conversations/{id}/messages`
only ever replies within a `{id}` the gateway has already observed.

## 9. MCP surface

Thin tool wrappers, 1:1 with the REST endpoints above minus the
admin/management ones that don't make sense as agent tools initially:
`list_clients`, `list_conversations`, `list_messages`, `download_attachment`,
`send_message`, `begin_media_upload`, `list_contacts`. Each tool call carries the caller's
OAuth token through to the API Worker; the MCP layer does not decide
what’s allowed.

`download_attachment` wraps `GET /v1/attachments/{id}` and requires the
same `messages:read` scope as message history. It returns the stored bytes as
base64 together with their MIME type and byte count: MCP calls are JSON-based,
while the REST route deliberately streams bytes. The API resolves the
attachment's owning client before checking the caller's explicit grant; an
unknown or other-owner attachment is `404`, and an owned attachment outside a
grant is the ordinary `403 client_not_in_grant`. Neither surface exposes an
R2 key or platform-private media reference. The API response is `private,
no-store`, `nosniff`, and forced to download rather than be rendered in an
MCP client's browser context. Like `list_messages`, every real OAuth read is
audited before bytes leave the Worker.

**MCP media intake correction (T15.11, 2026-09-15).** `upload_media`'s JSON
base64 input is unsuitable for a local AI client: it inflates a 10 MiB file and
places its bytes in the tool transcript even when the agent only needs to send
it. The gateway therefore provides a two-step raw-upload flow. An authorized
`begin_media_upload` MCP call takes a selected client, safe display filename,
declared MIME type, and byte count, then returns an opaque attachment ID plus a
short-lived, single-use upload URL and `upload_capability`. A local client
uploads the raw bytes with HTTP PUT using that value verbatim as
`Authorization: <upload_capability>` (for example, curl's `--data-binary
@file`) directly to that URL; the file never becomes an MCP tool argument or
result. The raw PUT route bypasses the OAuth provider despite this bearer-format
header: it validates only the capability digest for that exact attachment,
client, MIME type, size, expiry, and one-use claim. It does not accept an OAuth
access token. The upload capability cannot read, list, send, or name any other
resource. The existing `send_message` then uses the preallocated attachment ID
normally.

This is deliberately a gateway upload URL, not an MCP `local_path` field:
the MCP Worker cannot read a caller host's filesystem. It also does not accept
a source URL, which would introduce SSRF, redirect, credential-leakage, and
time-of-check/time-of-use risks. Direct R2 presigned PUTs are deferred: they
would require separate S3 API credentials and a finalize protocol, while the
short-lived gateway capability solves the transcript/privacy problem without
adding those deployment secrets. The gateway continues to buffer up to 10 MiB
when WeChat needs plaintext size, MD5, and AES-ECB work at recipient-bound send
time (§10/§14).

**MCP OAuth scope discovery:** the MCP Worker is the protected resource and
advertises the exact non-admin scopes needed by its seven tools:
`clients:read`, `messages:read`, `messages:send`, and `media:write`. It
includes that same set in protected-resource metadata and the initial bearer
challenge, so a general-purpose MCP client can request visible permissions
without domain-specific configuration. `clients:manage`, `admin:metadata`,
and `admin:content` are deliberately absent: none maps to an MCP tool and
they must never be requested merely by connecting an MCP client. This is
resource discovery, not a server-side default or elevation—the OAuth client
still explicitly requests the advertised scopes and the user sees and approves
them on consent.

## 10. Storage

**Correction (T15.18, 2026-12-01) — bounded-memory 50 MiB media.** The earlier
10 MiB cap protected a fully buffered pipeline, not an iLink-imposed limit.
Both inbound attachments and outbound uploads now target 50 MiB
(52,428,800 plaintext bytes). Do not raise the cap until the full-size paths
are streamed: persistent payloads belong in the existing private R2 bucket,
not ArrayBuffers in RPC, DO storage, or MCP JSON.

- A shared bounded R2 writer uses sequential 5 MiB multipart parts, aborts
  incomplete uploads on error, and completes only after byte counts and
  transformation finalization succeed. Small objects may use a single bounded
  put. Limit concurrent buffering per isolate and apply stream backpressure;
  never tee a large body or collect all chunks. Temporary uploads use a
  dedicated `.tmp/media/` prefix, cleanup on completion/failure, and an R2
  one-day expiration/abort lifecycle rule as a crash safety net.
- Inbound CDN response bodies are byte-limited streams. AES-ECB decryption
  runs incrementally and only validated plaintext is committed in R2. Invalid
  padding, transfer/storage errors and queue failures retain retry semantics;
  the T15.16 permanent oversize placeholder path remains for files over 50 MiB.
- Outbound REST multipart and one-use raw PUT intake stream to R2. The owning
  DO validates a stored attachment via an internal metadata-only RPC variant;
  no full file crosses RPC. Multipart parsing has bounded headers/fields and
  does not require file and client fields in a particular order.
- Outbound WeChat preparation reads R2 incrementally to compute plaintext
  size/MD5, then reads again to stream AES-ECB encryption to the CDN with the
  known padded length. Verify second-pass size/digest before the final block.
  There is no full encrypted-file buffer or extra persistent ciphertext copy.
  Recipient binding, encrypted CDN reference caching and send idempotency stay.
- REST/UI attachment responses continue streaming R2. MCP preserves inline
  downloads up to 10 MiB; larger attachments return a short-lived single-use
  download capability instead of a 50 MiB base64 JSON response. The API owns
  authorization, audit, capability issue/claim, revocation/disabled-owner
  checks, and streaming; MCP remains a thin transport. Public schema and MCP
  output updates must deploy together. Capability credentials never go in URLs.

Small chunks necessarily traverse Worker memory; the requirement is bounded
working memory independent of file size, not zero memory or a higher Worker
memory allocation. Preserve current platform credentials/keys/pairings, alerts,
and cursor ordering. R2/streaming and crypto behavior must be exercised inside
workerd; local tests alone are not production peak-memory measurements.

This correction explicitly supersedes the older §10/§14 claims that uploads
must be fully buffered and that ciphertext MD5 is a pre-sign input, and the
T15.11 note that uploads remain buffered at 10 MiB. The actual iLink request
needs plaintext MD5 and both sizes, not ciphertext MD5. The pre-router
`edge-protection.ts` body collector must also become lazy/byte-limited for
media routes; bypassing or raising its old buffered limit is not sufficient.

- **D1**: `users`, `clients` (credential blob encrypted with a
  per-client key, `key_id` column for rotation — see §12; includes the
  WeChat-specific fields from §5), `conversations` (includes
  `context_token` where the platform needs one), `messages` (metadata
  only, `idempotency_key` column, unique-constrained per client), `contacts_cache`,
  `oauth_clients`, `oauth_grants` (enumerated client-ID scope, §7), and
  `oauth_client_user_preferences` (an optional owner-controlled display name
  keyed by user + OAuth-client ID, intentionally separate from provider-
  reported OAuth-client metadata),
  `audit_log` (append-only; logs every admin `admin:content` access
  **and** every third-party-client read of message content — not just
  admin activity, since a compromised OAuth client exfiltrating one
  user's history is the more likely incident, §12).
- **R2**: message attachments, keyed by `{clientId}/{attachmentId}`.
  Presigned direct-to-R2 uploads work for platforms that accept a bare
  file. **They don't for WeChat**: `getUploadUrl` requires plaintext
  *and* AES-128-ECB-ciphertext size+MD5 computed before the request,
  so outbound WeChat media must be buffered and encrypted in the
  Worker/DO regardless — no streaming, and a documented max attachment
  size well under DO memory limits is required (§14). An attachment also has an
  optional immutable display filename. It is normalized and validated as
  metadata only (no path separators or controls; never an R2 key, platform
  reference, or authorization input). WeChat FILE sends use it as
  `file_item.file_name`.

  **Correction (T15.11, 2026-09-16):** the original text said the dashed UUID
  attachment ID itself was the WeChat CDN `filekey`. The vendored
  `openclaw-weixin` client instead uses a 16-byte random value rendered as 32
  lowercase hexadecimal characters, and supports both forms of the iLink
  pre-sign response: direct `upload_full_url` or `upload_param` used to build
  `{ILINK_CDN_BASE_URL}/upload?encrypted_query_param=...&filekey=...`.
  Gateway WeChat sends therefore derive a deterministic 32-hex CDN file key by
  removing dashes from the UUID attachment ID. The attachment ID remains the
  durable gateway/R2 identity and retry key; the derived CDN key is a
  provider-only reference. The configured CDN base is non-secret and
  per-environment; `upload_full_url`, when supplied, remains preferred.
- **DO storage** (not KV): pairing-flow state (QR code, poll cursor,
  verify-code prompts, per §4.1/§11) and per-client rate-limit counters.
  KV's eventual consistency and non-atomic increments make it a poor
  fit for a flow that has to track exact state through host redirects
  and can't afford a lost QR handle; a Durable Object (or the Rate
  Limiting binding, for counters) gives read-your-writes and atomicity.
- **KV**: OAuth token/session cache only.
- **Administrative events/revocation work:** D1 also holds an append-only,
  non-content `admin_events` record and durable OAuth-revocation work created
  by user-security actions. Neither stores passwords, session IDs, platform
  credentials, or message bodies. The work record exists because the provider
  KV and D1 cannot commit grant revocation atomically.
- **Queues**: inbound-message fan-out (adapter DO → queue → persisted +
  optionally webhook'd to subscribers) and outbound-send retry/backoff,
  decoupling "API accepted the send" from "platform actually delivered
  it." Retries must reuse the message's `idempotency_key` (§5/§6) —
  without it, a retried send duplicates the message on the platform.
  A `queued` receipt means the inline send failed and retry is pending; it is
  neither delivery confirmation nor a guarantee of failure. The outbound DLQ
  retains the redacted operator diagnostic, and the failed message retains a
  safe provider-code/category summary visible to its owner through REST/MCP
  history. WeChat's
  `ret=-2` has no proven fixed per-inbound message cap in this design: a
  provider quota/context policy must not be hard-coded from a small sample.

## 11. UI

- **User UI**: a shared application shell provides Dashboard, Inbox,
  Connected MCP apps, Account, and Sign out navigation; the Admin entry is
  rendered only from server-derived viewer role data, while every private API
  route independently enforces session, ownership, and CSRF rules. Browser
  navigation never grants a capability by itself. Dashboard clients show both
  exact local date/time and relative age for `last_successful_poll_at` and
  `health_updated_at`, with distinct never/unknown states; a health update is
  never presented as a successful poll. No message composer is required in v1
  — sending remains an API/MCP capability.
- **Connected MCP apps:** each active grant shows the MCP client's reported
  OAuth name and can optionally have an owner-controlled display name. The
  display name is private to that gateway user, survives re-consent for the
  same OAuth-client ID, and does not modify provider registration metadata or
  affect authorization. The consent form also offers this optional personal
  name, prefilled from any existing value; it is persisted only with a
  successful approval, never on denial, expiry, or a failed request. Leaving
  it blank means no name update—clearing a saved name remains an explicit
  Connected MCP apps action. A consent screen lists only the scopes requested in that authorization request; a
  missing supported scope set is explained and cannot be approved rather than
  becoming a zero-capability grant.
- **Application shell and responsiveness:** the static UI is a true
  client-routed SPA after the initial asset load: Dashboard, Inbox, Connected
  MCP apps, Account, and permitted Admin navigation update browser history and
  re-render without a document navigation, while login, logout, consent, and
  external OAuth redirects retain their normal full-navigation semantics. Its
  framework-free component system follows Material Design patterns (app bar,
  navigation items, elevated surfaces, labelled fields, clear primary and
  destructive actions, status chips, and visible keyboard focus) without
  introducing a second UI runtime. Layouts are responsive from narrow mobile
  screens through desktop: navigation remains reachable, forms and actions
  reflow, cards become a grid only when space permits, and inbox media never
  overflows its reading column. This is presentation only; client-side route
  state never grants authority and all private API checks remain unchanged.
- **Consent recovery shell:** after session validation, every consent-screen
  state—including missing, expired, denied, or unavailable consent—retains the
  standard signed-in application navigation. Navigation leaves the OAuth
  consent route deliberately; it does not approve, resume, or alter a pending
  authorization request. This prevents a stale consent link from trapping a
  user away from Dashboard, Inbox, Connected MCP apps, or Account.
- **Named connections and pairing:** the add-connection flow collects an
  optional display label before creating a currently supported WeChat client.
  Every creation surface applies the same canonical rule: trim, Unicode-NFC
  normalize, then store `null` for blank or accept only 1–128 Unicode scalar
  values (malformed UTF-16 and longer labels are rejected). It keeps the
  current risk disclosure and server-side acknowledgement as an immediate
  prerequisite; absent labels use the platform default, and the UI does not
  imply that Telegram or WhatsApp is available before their adapters ship.
- **Inbox:** show message direction, status, and exact local timestamp. A
  private, ownership-checked media route may stream stored R2 media without
  exposing an R2 key or platform reference: only a fixed image/audio/video
  MIME allowlist renders inline; every other type downloads as an attachment.
  It always emits `Cache-Control: private, no-store` and
  `X-Content-Type-Options: nosniff`; cross-owner/missing IDs are the same
  not-found response. Timestamps are epoch milliseconds, rendered as exact
  viewer-local time plus a floored relative age (seconds → minutes at 60,
  minutes → hours at 60, hours → days at 24); `never` and `unknown` are
  distinct states.
  Attachment captions require a deliberate private projection rather than raw
  database rows; the UI must not invent a caption or expose encrypted platform
  metadata.
- **Admin UI**: everything in the user UI, plus a cross-user client
  browser (uses the admin-scoped API, not a separate backend; splits
  `admin:metadata` views from the separate `admin:content` action per
  §7). A metadata lookup with no connected client records displays an explicit
  empty state rather than a blank result. The browser reaches those same API-Worker operations through narrow,
  session-authenticated private bridges because its host-only UI session is
  not an OAuth bearer token. The bridge verifies `users.is_admin` on every
  request, exposes metadata and content on distinct routes, and creates no
  standing content capability: viewing conversations or message bodies is a
  deliberate action that takes the `admin:content` path and writes the normal
  append-only audit row. Public `/v1/admin/*` remains OAuth-scoped for
  programmatic callers; the bridge is not a second admin backend.
- **Admin user management:** the same Admin area lists ordinary users and
  supports create, password reset, deactivate, and reactivate. It deliberately
  uses **Deactivate**, not Delete: retained data and the single administrator
  are not silently destroyed. Security changes are server-authorized and
  append-only-audited; the normal metadata/content split remains intact, so
  opening user management cannot automatically load another user's content.

**WeChat pairing state machine.** "Re-pair" above is not a single call —
it's a multi-step, interactive flow the client DO has to drive (§14):
QR issued → `wait` (browser needs to keep watching) → `scaned` →
possibly `need_verifycode` (block on a **user-entered code shown in
their WeChat app**, submitted via `POST /v1/clients/{id}/verify-code`)
→ possibly `scaned_but_redirect` (silent host switch, no UI change
needed) → `expired` (auto-retry up to 3x, surfaced as "refreshing QR")
→ `confirmed`, or `binded_redirect` (already paired — surfaced to the
client DO's caller as a `PairingEventFailed{reason: "already_bound"}`
event, not `confirmed`; **correction from an earlier draft (Phase 1
drift check, 2026-08-18)**: this section previously said "treat as
success," but C1.5b's actual event union
(`contracts/pairing-events.ts`) folds it into the *failure* union so the
UI has exactly one failure branch to special-case, not two success
paths — the underlying WeChat-side outcome is benign (the reference
client keeps existing credentials, the DO's underlying client is fine),
but the *event shape* for this specific pairing attempt is `failed`, and
the UI must render it distinctly from a real failure per
`pairing-events.ts`'s own documentation of this event). A 5-minute
overall TTL applies. Plain `GET /v1/clients/{id}` polling from the
browser can't represent this well — the client DO should expose pairing
progress over **SSE** (settled choice, not "or a WebSocket" — see §4's
DEVIATION: a `run_worker_first`-scoped route on the `chat-gateway-ui`
Worker is a natural fit for SSE, no separate WebSocket upgrade needed) the
UI subscribes to for the duration of a pairing attempt.

**Pairing disclosure and sender policy.** Before the gateway creates or
restarts a WeChat pairing attempt, the owner must be shown and explicitly
acknowledge §12 risk 2: pairing binds the bot to that owner's real personal
WeChat identity, and automated-looking activity can trigger action against
that account. The acknowledgement is persisted in
`user_disclosure_acks` with the displayed text version; it is a server-side
precondition for starting pairing, not a browser-only checkbox. **OQ6 remains
deferred under its recorded owner-only assumption:** phase 1 exposes no
`allowFrom` editor and the UI says that only the paired owner may send inbound
messages. This does not create contacts or change the N-capable stored
allow-list; a future OQ6 ruling can add a management surface without changing
the pairing safety gate.

**Reauth / session-expiry notification.** When a WeChat client hits
`errcode -14` (§14), the adapter goes to `needs_reauth` and, per the
reference implementation's own policy, pauses all API calls for that
client for an hour. The gateway needs an explicit way to tell the
*owning user*, not just flip a status flag they might not see: a
webhook event (`client.needs_reauth`) to any subscriber, and/or an
email notification (the gateway should decide whether it owns sending
that or defers it to the subscribing OAuth client). Queued outbound
sends during `needs_reauth` should fail fast with a clear error rather
than silently holding for the cooldown period.

## 12. Security notes

- Client credentials (platform session tokens/cookies, including the
  WeChat `bot_token` and per-media AES-128 keys) are the most sensitive
  data in the system. Threat model this explicitly rather than treating
  "encrypted with a key wrapped by a Worker secret" as sufficient on its
  own: if the API Worker can unwrap any client's blob on demand, that
  design defends against a raw D1 dump and not much else — a compromised
  API Worker still gets everything. Prefer scoping decrypt capability to
  the owning client's DO rather than the general API Worker, add a
  `key_id` column (§10) so keys can be rotated without a data migration,
  and never return credentials through the API in any form (status/
  metadata only).
- Redaction (tokens, bot IDs, AES keys) in logs is a required, tested
  module, not a guideline — get it wrong once in a debug log statement
  and it's already leaked. The reference client ships exactly this
  (`src/util/redact.ts`); budget for an equivalent. **A field-name
  allowlist alone is not sufficient** — S0.2 (2026-08-17) found live
  secrets escaping a field-name-based redactor twice: a value embedded
  inside another field that looked innocuous (`get_updates_buf`,
  documented as an "opaque cursor," had the bot token recoverably
  embedded in its base64) and values that only ever appear in a URL
  query string, never a JSON body key, which a redactor that only walks
  object keys never sees at all. The real redaction module needs both a
  values-based check (not purely field-name-based) and explicit URL
  handling, not just an object-key allowlist.
- `audit_log` (§10) is append-only and covers both admin `admin:content`
  access and third-party OAuth clients reading message content — not
  admin activity alone. A compromised third-party client silently
  reading one user's full history is the more probable real incident.
- Administrative account and grant-revocation actions need their own
  append-only, non-content audit record. Disabling or resetting a user must
  fail closed for both session-cookie and OAuth-bearer paths before any
  best-effort provider cleanup; preserving a message archive is not a reason
  to preserve a former user's access.
- Define OAuth scopes and per-client grant enumeration concretely (§7)
  — a scope model that only distinguishes "this user's clients" vs.
  "all clients" leaves every third-party integration over-privileged
  by default.
- Rate-limit `sendMessage` per client in the owning DO (§10) to stay under
  platform-imposed thresholds and reduce ban risk — currently a conservative
  fixed 20 attempts/minute, including queued retry attempts. An operator may
  lower or raise an individual client's nullable `send_rate_limit_per_minute`
  D1 override; a rejected REST send is 429 with `Retry-After`, while a queued
  retry remains queued rather than being silently dropped. The Workers Rate
  Limiting binding is deliberately not used: it is approximate across
  locations, whereas this counter must be atomic per client.
- Any third-party SDK pulled in for a platform adapter goes through
  the standing review process: download to a scratch dir, hash it,
  diff against nothing (first install) or the previously-locked copy
  (upgrades), human review of the diff, then install — never install
  because a README says to.

### WeChat-specific risk: this needs its own assessment, not a clause

Two separate open risks, both currently under-weighted as a single
bullet:

1. **App-ID / ToS viability.** The reference client's own
   `iLink-App-Id` is the generic, hardcoded `"bot"` (§14, §15 Q5).
   Whether a commercial, multi-tenant third-party service is permitted
   to operate at scale under that generic ID — or under Tencent's
   iLink terms at all — is a launch-blocking question, not a config
   detail: an ID getting blocked, or the whole use case being outside
   permitted terms, ends the WeChat adapter outright. Resolve before
   committing engineering time, not after.
2. **End-user ban exposure.** Even within sanctioned use, aggressive
   send rates or automated-looking behavior risk WeChat action against
   the *owning user's personal account* — the bot is tied to their real
   identity via the QR pairing (§3). The failure mode here lands on a
   real person's WeChat account, not just on the gateway. This deserves
   explicit disclosure to users during pairing (not just an internal
   rate limit) and a documented incident process for when it happens.

## 13. Observability

**Correction (T15.16/T15.17, 2026-12-01):** an oversized inbound attachment
was treated as a retryable whole-poll failure, pinning the cursor and blocking
later text. Reject only that attachment: bounded CDN reads raise a typed
permanent size error; the adapter emits a fixed text placeholder with the
original message identity/context and a typed rejection marker. Before queue
handoff, the owning DO durably records bounded, non-secret rejection metadata
in `inbound_media_rejections`, idempotent by client/platform message ID. Only
after the placeholder and later messages are accepted by the normal inbound
queue may the cursor advance. D1/R2/queue/network failures still retry; never
catch arbitrary exceptions and silently skip input. No REST/MCP schema change.

Cloudflare's existing five-minute scheduled monitor must distinguish repeated
poll failures, a connected active user's client with no successful poll for
15 minutes (including never-successful clients after a connection grace), and
oversized-media incidents. It must use persisted D1 evidence, not desktop
monitoring or inbound-message inactivity. Emails contain safe reason codes,
counts and timestamps, not content/CDN URLs/keys/cursors; preserve delivery
deduplication and recovery/re-alert semantics. Terminally disconnected clients
and disabled owners are not stale-poll incidents. Rejected-media alerts are
deduplicated for their 24-hour observation window. Workers Logs retain safe
poll/rejection events; temporary metrics outages must not suppress D1 alerts.

`clients.polling_started_at` is a separate connection-transition timestamp:
`updated_at` and `health_updated_at` change during failed polls and cannot
serve as the never-successful/reconnect grace anchor. Existing connected
clients backfill from their last success or creation time. Repeated connected
state writes preserve the anchor; leaving connected clears it. A new connected
transition resets it. The alert compares the later of this anchor and last
success; thresholds are deployment config (default 15 minutes).

Missing from earlier drafts entirely, and genuinely needed given §4's
architecture: with N per-client Durable Objects each running their own
alarm-driven poll loop (§4.1), there is no way to answer "which clients
are stuck, and since when?" without instrumenting for it up front.

- **Per-client health**, tracked in the client DO and surfaced through
  `GET /v1/clients/{id}`: last successful poll timestamp, consecutive
  failure count, current `status` (§5).
- **Structured logging** from every adapter, routed through the
  redaction module (§12) before it leaves the Worker/DO.
- **Alerting** on a consecutive-failure threshold per client and on
  DO duration/cost trending toward the budget implied by §4.2, not
  just on hard errors.

## 14. Appendix: WeChat iLink protocol reference (verified)

Source: `github.com/Tencent/openclaw-weixin` @ `cef0bfc3` (2026-06-25),
MIT licensed. Base URL: `https://ilinkai.weixin.qq.com` (a `confirmed`
pairing response may redirect subsequent calls to a per-account
`baseurl`; an in-flight QR poll may also receive a `scaned_but_redirect`
status with a new `redirect_host` — the client must follow it).

**Common headers** on every JSON `POST` request (including the QR-issuance
call, except that it has no `Authorization` before pairing):

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `AuthorizationType` | `ilink_bot_token` |
| `Authorization` | `Bearer <bot_token>` (omitted for the QR-issuance call, which precedes having a token) |
| `iLink-App-Id` | app identifier (the reference client hardcodes `"bot"` — see §12 risk note) |
| `iLink-App-ClientVersion` | uint32-encoded semver of the calling client |
| `X-WECHAT-UIN` | base64 of a random uint32, regenerated per request |
| `SKRouteTag` | optional; set when a routing tag is known (e.g. after an IDC redirect) |

`get_qrcode_status` is a header-minimal `GET`: S0.2 recorded only
`iLink-App-Id` and `iLink-App-ClientVersion`, with no request body. Every
JSON `POST` body **except `get_bot_qrcode`** additionally carries a
`base_info` object (`{channel_version, bot_agent}`) — `bot_agent` is a
self-declared, UA-style identifier for observability/log-attribution only,
not used for auth or routing. **Correction from an earlier draft (T5.1,
2026-08-20):** this previously called the headers common to *every* request
and said every JSON body carried `base_info`. S0.2's live
`get_qrcode_status` fixture contains only the two iLink headers, while its
`get_bot_qrcode` fixture and recording script both omit `base_info`; the
service accepted both shapes, which are therefore the verified exceptions.

**Pairing flow** (binds one WeChat user, via personal QR scan, as owner
of one bot instance):

1. `POST ilink/bot/get_bot_qrcode?bot_type=3` `{local_token_list: []}`
   → `{qrcode, qrcode_img_content}`. Show `qrcode_img_content` (a URL)
   as a QR code in the gateway's UI.
2. Long-poll `GET ilink/bot/get_qrcode_status?qrcode=...` (repeat on
   client-side timeout; ~35s server-side hold). Status values: `wait`,
   `scaned`, `need_verifycode` (prompt the user for a code shown in
   their WeChat app, resubmit as `&verify_code=`), `verify_code_blocked`,
   `scaned_but_redirect` (switch subsequent polls to `redirect_host`),
   `expired` (re-issue a QR, the reference client caps this at 3
   refreshes), `binded_redirect` (already paired — benign at the wire
   protocol level, no new token needed, the existing credentials are
   fine), `confirmed`. **Note (Phase 1 drift check, 2026-08-18):** this
   wire-level benignity does not mean C1.5b's `PairingEvent` union
   surfaces `binded_redirect` as `confirmed` — see §11's correction
   above, it is a `failed{reason: "already_bound"}` event instead, so the
   UI has one failure branch to special-case rather than a second success
   path.
3. On `confirmed`: response has `bot_token`, `ilink_bot_id` (this
   client's stable account id), `baseurl` (use for subsequent calls if
   present), `ilink_user_id` (the WeChat user who scanned — the bot
   owner; register in `allowFrom`).

**Messaging** (all `POST`, JSON body, all under `ilink/bot/...`):

| Endpoint | Purpose |
|---|---|
| `getupdates` | Long-poll inbound messages. Body: `{get_updates_buf}` (opaque cursor, `""` on first call). Response: `{ret?, msgs: WeixinMessage[], get_updates_buf, longpolling_timeout_ms}`. A non-zero `ret`/`errcode` (e.g. `-14` = session timeout) signals reauth is needed. **Correction (T5.3, 2026-08-21):** the original table marked `ret` required, but S0.2's successful live fixture omits it entirely; absence is therefore treated as success, while a non-zero value remains an error. |
| `sendmessage` | Send. Body: `{msg: WeixinMessage}` — see the required-fields correction below; a naive minimal body (`to_user_id`/`context_token`/`item_list` only) is accepted with HTTP 200 but **silently never delivered to the client**. |
| `getuploadurl` | Pre-signed CDN params for media, keyed by plaintext/ciphertext size+MD5 (see upload flow below). |
| `getconfig` | Fetch `typing_ticket` for a user. |
| `sendtyping` | Typing indicator on/off, needs the `typing_ticket` from `getconfig`. |
| `msg/notifystart` / `msg/notifystop` | **Not just lifecycle pings — load-bearing.** `notifystart` is what clears the WeChat client's "暂无法连接OpenClaw" ("temporarily unable to connect") subtitle on the bot's chat header; the "connected" state **decays over real wall-clock time** (observed: gone within low-single-digit minutes of the last `notifystart`) and needs to be refreshed, not just sent once at channel boot. Directly relevant to §4.1/§4.2's demand-scaled polling cadence: an idle client polling infrequently will show as disconnected to the end user between cycles unless `notifystart` (or some other keepalive) is sent on its own, shorter cadence. |

**Message shape:** `WeixinMessage` has `from_user_id`/`to_user_id`,
optional `group_id` (group chat), `message_type` (`USER`/`BOT` — who
authored it in the conversation), `message_state` (`NEW`/`GENERATING`/
`FINISH` — the protocol supports streaming bot replies), `context_token`,
and `item_list: MessageItem[]` where each item is `TEXT`/`IMAGE`/
`VOICE`/`FILE`/`VIDEO` (plus `TOOL_CALL_START`/`TOOL_CALL_RESULT` types,
reflecting the protocol's AI-agent-bot origin — not relevant to a plain
messaging gateway).

**Correction (T15.9, 2026-09-15):** The prior text implicitly treated every
`text_item.text` value returned by the iLink JSON decoder as already-normalized
Unicode. A live staging inbound Chinese message was instead represented as a
Latin-1 byte string (`ç»…`-style mojibake) while outbound Unicode on the same
connection remained correct. The WeChat inbound parser therefore performs one
strict UTF-8 recovery before persistence: only a string made solely of
byte-valued code units that includes a non-ASCII byte is eligible; decoding
must be valid UTF-8 and must yield Han-script text. This representation cannot
be distinguished from an intentionally typed Latin-1 lookalike such as
`ä¸­`; for the WeChat text field, the observed platform failure and a recovered
Han script value make recovery the safer interpretation. Ordinary Latin text,
non-byte Unicode, malformed UTF-8, and non-Han recoveries are retained
verbatim. This is an ingress normalization, not
an MCP/UI transformation, so REST and MCP read the same corrected stored body.

**Media upload:** compute plaintext size+MD5 and AES-128-ECB ciphertext
size for the file (and its thumbnail, if image/video) → `getuploadurl`
→ use its direct `upload_full_url`, or construct the configured CDN fallback
from its opaque `upload_param` and the derived 32-hex file key → encrypt with
AES-128-ECB → **`POST`** (not `PUT` — corrected below) to that URL → build a `CDNMedia` reference
(`encrypt_query_param` + `aes_key` + `encrypt_type`) and attach it to
the outbound `MessageItem`. Inbound media arrives the same way in
reverse (`CDNMedia.full_url` + `aes_key` to decrypt on download).

**Correction (T15.10, 2026-09-15) — inbound media descriptor shape.** The
previous sentence was too easy to read as meaning that inbound media repeats the
complete outbound envelope. A live staging PDF was skipped while a later text
message on the same healthy cursor was persisted. The verified Tencent reference
types and downloader instead treat inbound `encrypt_query_param`, `full_url`, and
`encrypt_type` as optional fields: a file is downloadable when it has an AES key
and either a full CDN URL or an encrypted query from which the URL can be formed.
`encrypt_type: 1` remains required when **sending** media, but is not an inbound
acceptance requirement. The adapter normalizes every accepted inbound media item
to its internal complete descriptor before decryption; it still rejects an empty
URL/query, a missing AES key, or a key outside the two verified AES-128
encodings before it reaches the CDN. It must examine the complete `item_list` rather than
assuming the first protocol item is the user-facing content, because iLink can
place control or metadata items ahead of a file.

**Runtime implications, not just protocol description:**

- Size+MD5 must be known *before* the upload request, so the file must
  be fully buffered (no streaming) — this, plus §10's note that
  presigned direct-to-R2 upload doesn't apply here, means outbound
  WeChat media always passes through the Worker/DO. Set and document a
  max attachment size well under the DO memory ceiling. **Recommended:
  10MB hard max attachment size, `limits.cpu_ms: 5000`** — see S0.4
  below for the measurements this is based on.
- Web standard `SubtleCrypto` provides neither AES-**ECB** mode nor MD5.
  This adapter needs `nodejs_compat` (`node:crypto`, matching what the
  reference client uses) — **confirmed working in `workerd` by S0.4**,
  with one call-site divergence from the reference client (below).
- Inbound `VOICE` items are SILK-encoded. The reference client
  transcodes via `silk-wasm`; bundling that WASM has to clear the 10MB
  Worker size limit. Decide up front whether phase 1 transcodes voice
  or passes raw SILK bytes through as an opaque attachment — both are
  reasonable, but the spec should say which.

**Correction from an earlier draft (S0.4, 2026-08-17):** the line above
originally read *"...budget CPU time above the 30s default for
encrypt+upload of larger files."* That turned out to be pointing at the
wrong resource. `spikes/s0.4-crypto-feasibility/` measured
`createHash('md5')` and `createCipheriv('aes-128-ecb', ...)` running
**inside real `workerd`** (via `@cloudflare/vitest-pool-workers` and,
independently, `wrangler dev --local`) at ~5ms/MB — a 25MB file encrypts
and double-hashes in ~120–150ms, and even a 100MB exploratory payload
stayed under 500ms. Neither half of "encrypt+upload" pressures the CPU
budget: the encrypt step is trivially fast at any size worth allowing,
and the CDN `PUT` is network I/O, which Cloudflare's own limits docs
state explicitly does not count toward CPU time at all. The real
constraint is **memory** — the 128MB-per-isolate ceiling — which
`workerd` gives no in-script way to measure (`process.memoryUsage()`
under `nodejs_compat` is a stub that always returns zeros; the 128MB
limit itself is documented as enforced only on deployment, not in local
dev, so it can't be observed locally either). S0.4's max-attachment-size
and `cpu_ms` recommendations above are the corrected numbers, derived
from an analytical memory estimate (~2.5–3x plaintext size as peak
working set for encrypt+double-MD5) rather than the CPU concern
originally written here. Full reasoning, golden vectors, and the
`workerd`-vs-real-Node.js call-site divergence (`workerd`'s
`createCipheriv` rejects `iv: null` for ECB, where real Node.js accepts
it — pass `Buffer.alloc(0)` instead) are in
`spikes/s0.4-crypto-feasibility/README.md`.

**Correction from an earlier draft (S0.2, 2026-08-17) — send/media details
were wrong or missing, found only by testing against the real service
with a real WeChat account.** None of this was discoverable from the
reference source alone; each was found by an API call that returned
HTTP 200 while silently failing to do anything visible on the WeChat
client, then diffing against `reference/openclaw-weixin` (a local pinned
clone, `git checkout cef0bfc3`, gitignored — kept for exactly this kind
of investigation, not just the one-off GitHub API reads the earlier
verification used):

- **`WeixinMessage` requires four fields this spec never mentioned**, all
  silently accepted-but-ignored by the server when absent (HTTP 200,
  message never appears client-side): `from_user_id: ""` (empty string,
  not omitted), `client_id` (caller-generated, format
  `openclaw-weixin:<ms-timestamp>-<8 hex chars>` in the reference —
  **this is the field §5/§6's `idempotency_key` should map onto for
  WeChat sends**, not a new concept), `message_type: BOT` (`2`), and
  `message_state: FINISH` (`2`).
- **Media upload is `POST`, not `PUT`**, with header
  `Content-Type: application/octet-stream`; the CDN's response carries
  the download reference in an **`x-encrypted-param` response header**,
  not a JSON body. Confirmed live: `PUT` returns a clean JSON `404` from
  the CDN edge (`novac2c.cdn.weixin.qq.com/c2c/upload`) — not a network
  error, not a hint anything was wrong at the HTTP level.
- **`CDNMedia.encrypt_type: 1` is required** on outbound media items —
  no default; omitted it and the item silently fails to render
  client-side (still HTTP 200 on the send). §14's `CDNMedia` field table
  above lists `encrypt_type` but this spec previously never said a
  concrete value was mandatory.
- **`FileItem.len` is the *plaintext* size, not the ciphertext size** —
  the opposite of what "encrypted media, encrypted-side accounting"
  would suggest, and easy to get backwards (this draft did, once).
- **`CDNMedia.aes_key`'s encoding is not "base64 of the raw 16 key
  bytes"** — the reference client encodes it as
  `Buffer.from(aeskeyAsHexString).toString("base64")`, i.e. base64 of
  the **UTF-8 bytes of the hex-string representation** of the key, not
  the key bytes themselves. Sending the "obviously correct" raw-bytes
  base64 produced a send that returned 200 and never rendered; matching
  the reference's exact double-encoding is what worked. Whether this is
  an intentional protocol convention or a long-standing bug the server
  happens to mirror is unknown — it doesn't matter for interop, only
  that an implementation must match it exactly.
- **`msg/notifystart` is not optional bookkeeping** — see the endpoint
  table correction above. This is a genuine open design question for
  §4.1's alarm-driven cadence, not just a protocol footnote: a
  demand-scaled idle client will visibly show as "disconnected" to the
  WeChat user between poll/keepalive cycles unless `notifystart` runs on
  its own cadence independent of `getUpdates` polling. Flagged, not yet
  resolved — worth a line in §15.
- **A successful `sendmessage` response body is just `{message_id:
  <number>}`** — no `ret` field on success (only present, `!=0`, on
  error). Documented here since the endpoint table's phrasing didn't
  make this explicit.

Verified fixture corpus (redacted request/response pairs, including the
corrected POST-based media flow and a real `notifystart` call) is in
`spikes/s0.2-fixture-recording/fixtures/ilink/`; full narrative in that
spike's `README.md`.

## 15. Open questions

1. ~~Scope confirmation (§3)~~ — **resolved**: bot-instance-per-user
   model adopted for the WeChat adapter.
2. Human login method for the UI (password vs. upstream IdP)?
3. ~~Is message history persistence required?~~ — **resolved for
   WeChat** (§6): the protocol has no history endpoint, so gateway-side
   persistence isn't optional, it's the only source of history that
   will ever exist. Still open for phase-2 platforms that do have a
   history API, where "relay with a short buffer" is a real option.
4. Per-client rate limits / quotas — platform-imposed or gateway-
   imposed ceiling, or both?
5. ~~Launch-blocking iLink-App-Id/ToS viability~~ — **resolved
   2026-08-17 by product-owner risk acceptance, not by a Tencent/OpenClaw
   confirmation** (none was obtainable — see §12's risk assessment and
   `docs/decisions/0001-ilink-viability.md`). Proceed under the generic
   `"bot"` app-id; re-open if usage grows past personal/small-scale.
6. Is exposing `allowFrom` management to end users (who besides the
   pairing owner can message their bot) in scope for phase 1, or is
   "owner only" sufficient to start? Note it sits close to the
   "adding contacts" non-goal (§2) and needs an explicit ruling either
   way, not silence.
7. **New (S0.2, 2026-08-17):** the WeChat client's bot "connected"
   indicator decays independently of message polling — does the gateway
   send `notifystart` on its own keepalive cadence regardless of
   `getUpdates` activity, or accept that idle/demand-scaled clients will
   show as "disconnected" between cycles? Affects §4.1/§4.2's cadence
   design directly. Deferrable to Phase 5 (T3.3/T5.x); default
   assumption until then: send `notifystart` at a fixed short interval
   (needs S0.2-grade measurement of the actual decay window to size it —
   not yet measured precisely, only observed as "a few minutes").
