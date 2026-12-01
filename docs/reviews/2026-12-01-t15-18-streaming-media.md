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

The final pre-review suite passed 1,165 tests / 112 files. Updated review,
final checks, staging migration/lifecycle/deploy, and live staging evidence
are pending at this implementation checkpoint.
No actual 50 MiB WeChat delivery or production peak-memory measurement has
been performed. Local tests prove bounded application buffers and exercised
streaming behavior; they do not measure production isolate peak memory.
