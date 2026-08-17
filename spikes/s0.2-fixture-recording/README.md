# S0.2 — iLink protocol conformance + fixture recording

Status: **done**. Run live against the real iLink service
(`https://ilinkai.weixin.qq.com`) with a real WeChat account, 2026-08-17.
Gate G1 was open (product-owner risk-acceptance ruling,
`docs/decisions/0001-ilink-viability.md`) before this ran.

## What this validated

- Real QR pairing → `confirmed`, yielding `bot_token`/`ilink_bot_id`/
  `ilink_user_id`/`baseurl`.
- Real inbound message observed via `getUpdates` long-poll (twice).
- Real text reply delivered and visible in WeChat (`sendmessage`, TEXT item).
- Real media round trip: `getuploadurl` → CDN upload → outbound FILE item
  → **confirmed visible in WeChat by the human operator**, after several
  corrections (below).
- Real `expired` status observed on a deliberately-unscanned QR code.
- Real `notifystart` call, and its effect on the WeChat client's bot
  "connected" subtitle, observed directly.

**Not reproduced** (not attempted — normal pairing never triggered them):
`need_verifycode`, `scaned_but_redirect`. Any adapter code path for these
states should be marked `@unvalidated` per plan §3.3, exactly as the plan
anticipated for states S0.2 couldn't reach.

## Corrections found — none of this was visible from the reference source alone

Every one of these was found by an API call that returned **HTTP 200 while
silently doing nothing visible on the WeChat client** — the protocol gives
no error signal for any of them. Each was resolved by diffing against
`reference/openclaw-weixin` (a local pinned clone at `cef0bfc3`, gitignored,
set up mid-spike specifically so this kind of lookup didn't require
re-fetching individual files from GitHub's API one at a time — see "Local
reference clone" below), not by guesswork.

1. **`WeixinMessage` requires `from_user_id: ""`, a generated `client_id`,
   `message_type: BOT (2)`, and `message_state: FINISH (2)`.** None of these
   are in `docs/design-spec.md §14`'s message shape description. Omitting
   them: the server still returns `200 {message_id: ...}`, but the message
   never appears in WeChat. This was the actual root cause of the file not
   appearing across the first three attempts, not the media-specific issues
   found before it (which were real bugs too, just not sufficient on their
   own). **`client_id` is the field `docs/implementation-plan.md`'s
   `Message.idempotency_key` should map onto for the WeChat adapter** — it's
   the exact mechanism the reference client uses to make sends replay-safe.
2. **Media upload is `POST`, not `PUT`**, `Content-Type:
   application/octet-stream`, and the result is the **`x-encrypted-param`
   response header**, not a JSON body. A `PUT` to the same URL returns a
   clean JSON `404 {"message":"Not found","code":404}` from
   `novac2c.cdn.weixin.qq.com` — an entirely plausible-looking error that
   gives no hint the method itself is wrong.
3. **`CDNMedia.encrypt_type: 1` is required**, no default, on outbound
   media. Omitted: still `200`, still invisible client-side.
4. **`FileItem.len` is the plaintext size**, not the ciphertext size — easy
   to get backwards since everything else about the upload is
   ciphertext-denominated.
5. **`CDNMedia.aes_key` encoding**: not base64-of-the-raw-16-key-bytes (the
   "obviously correct" reading of the type comment). The reference client
   does `Buffer.from(aeskeyHexString).toString("base64")` — base64 of the
   **UTF-8 bytes of the hex string**, a double-encoding. Matching this
   exactly (not the "correct" raw-bytes version) is what made the file
   render. Whether this is intentional or a long-standing bug the server
   mirrors is unknown and doesn't matter for interop.
6. **`msg/notifystart` is load-bearing, not a lifecycle nicety.** It clears
   the bot's "暂无法连接OpenClaw" ("temporarily unable to connect")
   subtitle in the WeChat client. **This state decays on its own** —
   observed going stale again within a few minutes of the prior
   `notifystart`, confirmed twice. This is a real, currently-unresolved
   design question for §4.1/§4.2's demand-scaled polling cadence, filed as
   `docs/design-spec.md` §15 Q7 / plan §1 OQ7: an idle client polling
   infrequently will visibly show as "disconnected" to the WeChat user
   between cycles unless something keeps `notifystart` warm on its own,
   shorter cadence. **Not precisely measured** — only bounded as "a few
   minutes" from casual observation during debugging, not a controlled
   timing run. T3.3/T5.6 should measure this properly rather than inherit
   this rough number.
7. **A successful `sendmessage` response is just `{message_id: <number>}`**
   — no `ret` field on success.

All of the above are now corrected in `docs/design-spec.md` §14 (see that
section's "Correction from an earlier draft (S0.2, 2026-08-17)" block) and
in `docs/implementation-plan.md` §1 (new OQ7 row).

## Local reference clone

`reference/openclaw-weixin` (repo root, gitignored) is a local clone of
`Tencent/openclaw-weixin`, checked out at the same pinned commit
(`cef0bfc3`) already verified in `docs/design-spec.md` §3. Set up mid-spike
at the user's suggestion, for three reasons that all proved out during this
session: (1) no more one-file-at-a-time GitHub API fetches — every
correction above was found by `grep`-ing this clone directly, much faster
than the verification work earlier in the project; (2) pinned to a known
commit, so a future `git fetch` + `git log cef0bfc3..origin/main` in that
directory shows exactly what upstream changed since our pin, rather than
having to re-verify from scratch; (3) available for direct reading by any
future task or agent that needs to check a protocol detail against the
actual implementation instead of this spec's transcription of it — which,
per every correction above, is not infallible.

**Not committed to this repo** (`reference/` is gitignored) — it's a local
convenience clone, not a vendored dependency of the actual build. No install
step, no build dependency; standing third-party-review process (`CLAUDE.md`
§7) doesn't apply here since nothing from it is executed or installed into
our own code, only read.

## Security note: two credential exposures during this session, both fixed

`bot_token` (once, directly) and `get_updates_buf` (once — turned out to
have the bot token recoverably embedded in its base64 despite being
documented as an "opaque cursor") briefly appeared in this session's
terminal output before the scripts here were corrected to persist secrets
to a local `.session.json` (gitignored, never printed) instead of stdout.
The specific fixture files affected by those two leaks were re-redacted in
place at the time. Nothing in `spikes/s0.2-fixture-recording/` had actually
been committed at any point this happened — an earlier draft of this note
said "committed fixture files were re-redacted," which an independent
audit correctly caught as inaccurate (nothing was committed to correct);
the substance (the leaked values are gone from the files on disk) held
regardless.

**A follow-up independent audit** (same day) found the initial fix was
incomplete: `aeskey` (no underscore — the raw hex AES-128 key sent to
`getuploadurl`, a distinct field from the outbound `aes_key` envelope field)
was never in `REDACT_KEYS`, leaving a real key unredacted in three
`getuploadurl` fixtures; and **`redact()` only ever walked JSON body keys,
never URL strings** — `get_qrcode_status?qrcode=<raw>` requests had the live
qrcode sitting in plaintext in the `request.url` field of two fixtures. Both
classes are now fixed (a `redactUrl()` helper added to `pair.mjs` and
`wait-for-expiry.mjs`; `aeskey` and `qrcode_img_content` — which turned out
to embed the live qrcode as a URL query param too — added to `REDACT_KEYS`
in both scripts) and every affected file was re-redacted and re-verified.
One remaining, deliberate non-fix: inbound `msgs[].client_id` (a
WeChat-generated message-routing ID, not authentication material) is left
unredacted — flagged by the audit for a human call, judged not sensitive
enough to warrant it, unlike the fields above.

Real-world exposure from all of this is bounded: this is a throwaway spike
pairing on the operator's own real WeChat account, not a shared or
production credential. Still, this is exactly the failure mode
`docs/design-spec.md` §12 calls out ("never log" credentials) — treat this
bot pairing as not fully private going forward, and re-pair fresh (don't
reuse this session's `bot_token`) when Phase 5 does real work rather than
spike work. The pattern worth carrying into Phase 5's real redaction module
(§12): a field-name allowlist alone misses values embedded inside other
fields (`get_updates_buf`, `qrcode_img_content`) and values that only ever
appear in URLs, not JSON bodies — both blind spots a real implementation
needs to account for, not just this spike's ad hoc script.

## Fixture corpus

`fixtures/ilink/*.json` — trimmed to one representative example per
state/endpoint (many near-duplicate retries from live debugging were
removed; every state below was independently reproduced at least once
before trimming). All request/response pairs are redacted per the
`REDACT_KEYS` sets in `pair.mjs`/`messaging.mjs`.

| File | State/endpoint |
|---|---|
| `01-get_bot_qrcode.json` | QR issuance |
| `01-get_qrcode_status-1786973539755.json` | `wait` |
| `01-get_qrcode_status-1786973615718.json` | `confirmed` |
| `91-get_qrcode_status-unscanned.json` | `expired` (deliberately unscanned QR) |
| `11-getupdates-1786973765116.json` | `getUpdates` with a message |
| `11-getuploadurl-1786973791952.json`, `...-642405.json` | `getUploadUrl` (first attempt; final corrected attempt) |
| `11-notifystart-1786974641829.json` | `msg/notifystart` |
| `11-sendmessage-text-1786973774811.json` | `sendmessage`, TEXT item |
| `12-cdn-put-upload.json` | **Historical, wrong**: `PUT` to the CDN URL — real `404`, kept as documented evidence for correction #2 above |
| `12-cdn-post-upload.json` | Corrected: `POST` to the CDN URL — real `200` |
| `13-sendmessage-file-1786973972278.json` | **Historical, wrong**: FILE item missing `encrypt_type`/envelope fields — real `200`, never rendered client-side |
| `13-sendmessage-file-1786974643019.json` | Corrected: FILE item with all required fields — real `200`, **confirmed rendered** by the human operator |

## Scripts

- `pair.mjs` — QR issuance and status polling.
- `messaging.mjs` — post-pairing flow: `getupdates`, `sendtext`,
  `uploadmedia` (upload + CDN POST + send as a FILE message),
  `notifystart`/`notifystop`. Credentials and reply-target fields load from
  `.session.json` (gitignored), never from CLI args or stdout.
- `wait-for-expiry.mjs` — one-off script that polled a deliberately-unscanned
  QR until `expired`.

Throwaway per plan §3.4 — not imported by production code (T2.1 enforces
this later).
