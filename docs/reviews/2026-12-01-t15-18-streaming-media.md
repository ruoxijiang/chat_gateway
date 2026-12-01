# T15.18: persistent 50 MiB media

User authorization: incoming and outgoing both rise to 50 MiB, with persistent
storage rather than full-file Worker buffers. Branch: `codex/stream-large-wechat-media`.

## Design and implementation

The doc-first correction (`b4cfb26`) was independently reviewed and reconciled
before implementation. It supersedes the earlier buffered 10 MiB assumption;
50 MiB is gateway policy, not a verified upstream quota.

Payloads stream through bounded chunks and sequential 5 MiB multipart writes
to the existing private R2 bucket. Two buffering transfers run per isolate,
with a bounded admission queue. Inbound AES-ECB padding must finalize before
R2 multipart completion. Multipart intake accepts file-first and metadata-first
field order, stages under `.tmp/media/`, then streams to the canonical key.
Raw one-use upload bodies stream directly to their canonical key. DO upload
RPC carries stored-object metadata, never a 50 MiB payload.

Outbound sends read the persisted object twice: MD5/size, then streaming
encryption with a known padded POST length. The second pass checks size and
digest before its final block. Recipient-bound references and idempotency
remain unchanged. CDN streaming requests have a five-minute deadline.

REST/UI downloads stream R2. MCP requests API-selected delivery: files up to
10 MiB preserve the base64 response; larger files return a five-minute one-use
download capability for a local HTTP client. The API rechecks owner, original
grant, scope, enumerated client, revocation and session version, atomically
claims the capability, and audits before disclosure. Credentials never go in
URLs. Migration 0017 is additive; both API and MCP need the matching release.

## Verification before review

- Full regression run: 1,160 tests / 111 files passed with bounded parallelism.
- Latest upload/edge/CDN/MCP focused run: 32 tests / 4 files passed.
- Core coverage 99.64%, mock adapter 100%; thresholds unchanged.
- OpenAPI lint and generated public documentation checks passed.
- Real local workerd + R2 round trip generated 50 MiB in chunks, decrypted it
  into R2, then read/encrypted/streamed it through FixedLengthStream to a
  simulated CDN sink. It checked exact sizes, MD5, and bounded read chunks.
- Exact 50 MiB raw intake, oversize multipart rejection, chunk splits,
  field order, temporary cleanup, failed finalization/storage aborts,
  cancellation, bounded admission, download replay/expiry/revocation/audit
  failures, and large-download streaming have automated coverage.

## Independent review

Round 1 independently reviewed `main..b0918d4`. Two blocking findings were
accepted and addressed: recheck cancellation after the awaited final part and
before multipart completion; delete canonical bytes after a thrown validation
RPC or an attachment INSERT whose noncommit is confirmed by a subsequent read.
Tests cover both interleavings and ambiguous INSERT outcomes. If both the
INSERT response and its reconciliation read fail, retain the private object
and emit a safe reconciliation event; deleting it could destroy a committed
attachment. This residual orphan possibility requires operator reconciliation
and is deliberately distinct from routine temporary-prefix expiration.

Round 2 reviewed `main..18e3e97`: no blocking or non-blocking findings remained.
The reviewer independently reran the R2 writer's 11 tests successfully. Its
API test run was blocked by local listener permissions; the main agent ran
those four reconciliation scenarios successfully in the Worker runtime.

## Final checks and staging

- Final suite: **1,170 tests / 113 files passed** after both review fixes.
- Workspace type checks, static checks (87 tests), contract drift (53 tests),
  OpenAPI lint, generated docs checks, and both deployment bundles passed.
- Core coverage **99.64%**, mock adapter **100%**; thresholds unchanged.
- Plan/spec check before staging: streamed ingress, stored-media RPC, two-pass
  outbound preparation, inline/capability delivery, revocation/audit checks,
  and preserved cursor/rejection behavior match §10/T15.18. No known drift.
- Applied additive migration **0017_media_download_sessions.sql** in staging.
- Deployed MCP first, then API (matching public contract):
  - MCP: `a520be47-e22b-408c-9520-0288d1956892`.
  - API: `3ae52217-993a-4809-bb01-e4032ab8210c`.
- Verified staging R2 lifecycle rules: `.tmp/media/` expires complete objects
  and aborts incomplete uploads after one day; a separate all-prefix rule
  aborts incomplete uploads after one day, with **no complete-object expiry**.
  The pre-existing seven-day abort rule remains untouched.
- Live MCP metadata advertises seven tools, `begin_media_upload` maximum
  52,428,800 bytes, and both download output forms. This metadata check used
  no user token or content access and is not an authenticated messaging E2E.
- The deployed capability endpoint returns **404 with no OAuth challenge**
  for an invalid capability, exercising its separate route and new D1 table.

## Live Cloudflare storage/crypto smoke

The remote preview tool initially failed in its Miniflare proxy with a
Response status-range error. It was not counted as a successful media test.
An ephemeral, bearer-protected staging smoke Worker then imported the actual
streaming/crypto modules and used only the staging R2 bucket, with the same
5,000 ms CPU setting. A generated all-zero 50 MiB request passed through
streamed encryption/decryption into multipart R2; two subsequent R2 reads
performed hashing and streamed outbound encryption. It returned **HTTP 200**:

- Plaintext written and R2 object size: **52,428,800 bytes**.
- Plaintext MD5: `25e317773f308e446cc84c503a6d1f85`.
- Outbound ciphertext size: **52,428,816 bytes**.
- Maximum crypto chunk observed: **65,536 bytes**.
- Ciphertext SHA-256:
  `5e37256cc32315c482008b41df856ac6db12e77a3946a1f9b98bc9d7d764d5a0`.

The smoke handler awaited deletion of its unique temporary object in finally
before returning. The temporary Worker was subsequently deleted; its local
bearer material and generated payload were removed. No user records were
created, no WeChat message was sent, and production was not changed.

Both existing staging clients remained connected with zero consecutive
failures and null errors after deployment; recent successful poll timestamps
advanced without pairing or cursor edits. At the final 08:57 UTC checkpoint,
their last successful polls were 08:55:35.289 and 08:57:25.066 UTC respectively.
A bounded 50-second redacted tail
sample observed one invocation and zero exceptions; that is a small sample,
not a guarantee about all invocations.

No actual 50 MiB WeChat delivery, authenticated live MCP content transfer,
or production peak-memory measurement has been performed. The cloud smoke
demonstrates the bounded application path on Cloudflare and real persistent
R2; it does not measure isolate peak memory or establish an upstream quota.
