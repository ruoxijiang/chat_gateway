# T15.10 WeChat inbound file descriptor normalization — release review

Date: 2026-09-15

## Incident and scope

A staging WeChat connection delivered a text message after a PDF, while no PDF
message or attachment was persisted. The connection was healthy, which isolated
the loss to inbound file parsing rather than polling or MCP listing.

The adapter had applied the strict outbound `CDNMedia` shape to `getUpdates`:
it required `encrypt_type: 1`, even though the verified inbound iLink shape can
omit it. The adapter now models outbound and inbound media separately,
normalizes an accepted inbound descriptor before decryption, and scans the full
protocol item list for supported media. It rejects empty URL/query values and
missing or malformed AES keys before any CDN request, so a malformed item cannot
block cursor advancement.

## Validation evidence

- Adapter parser/poller suite: 14 files, 109 tests passed.
- The real Worker media test passed with a FILE descriptor that omits
  `encrypt_type`; it decrypted and wrote bytes to R2 before queue handoff.
- API/MCP parity suite: 33 files, 371 tests passed.
- Workspace typecheck, contract drift, documentation check, whitespace check,
  and staging deployment dry-run passed.

## Independent review and reconciliation

Three sequential review rounds converged with no remaining blocking findings.

1. The first review found that malformed keys and empty query values could
   progress to a CDN/decryption failure and stall the poll cursor. The parser
   now validates either supported AES-128 key encoding and requires a non-empty
   full URL or encrypted query before accepting media.
2. The same review requested FILE-specific query-only, missing-key, malformed-
   key, and cursor-advancement coverage; these cases are now covered.
3. The final review requested explicit empty-URL plus empty-query coverage.
   The parser and poll tests now prove that case is skipped while a later text
   message and the returned cursor are preserved.

The safe rejection log records only item type and descriptor-presence booleans;
it does not contain a file name, CDN URL, AES key, or message body.

## Staging deployment and live smoke

- API: `https://chat-gateway-api-staging.gtkrab.workers.dev`
- Version: `e8dbb346-4caf-406f-b803-491f877f29cb`
- Live received PDF: message `bb86de70-83cb-426a-81e5-25f492a7b7bf` on staging
  client `6dec0885-4d45-458c-b410-a68f0d244d31`.

After deployment, the same connection received a new PDF. The gateway stored it
as an inbound `file` with attachment
`40c03c5b-2d57-4841-9c37-df8b80abb52a`, a 88,341-byte R2 object, and delivered
status. The existing OAuth-protected REST/MCP attachment path has byte-fidelity
coverage; an authorized staging MCP client can now retrieve this attachment by
its attachment ID with `download_attachment`.

No production resource or data was changed.
