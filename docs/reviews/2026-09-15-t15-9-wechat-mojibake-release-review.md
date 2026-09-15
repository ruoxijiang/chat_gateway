# T15.9 WeChat inbound mojibake recovery — release review

Date: 2026-09-15

## Incident and scope

The staging client labelled `Wife` received one inbound Chinese WeChat message
whose persisted body was a Latin-1 byte-string representation of UTF-8. The
same connection's outbound Chinese messages were intact, and the MCP layer is a
transparent REST proxy, so this was an inbound gateway normalization defect,
not an MCP presentation defect.

The adapter now repairs only a byte-valued, non-ASCII iLink text value that
strictly decodes as UTF-8 to Han-script text. It leaves ordinary Latin,
Latin-Extended, non-byte Unicode, malformed UTF-8, and non-Han recoveries
unchanged. A literal Latin-1 lookalike such as `ä¸­` is indistinguishable from
the broken representation; the documented decision is to prefer the recovered
Han value for the WeChat text field.

## Validation evidence

- The adapter parser suite passed: 14 files, 103 tests.
- The API/MCP parity suite passed: 33 files, 371 tests. Its regression drives
  iLink polling and parsing through the inbound queue, D1, REST, and MCP, and
  verifies the recovered Han text at each public read boundary.
- Adapter and API type checks, workspace contract drift, documentation check,
  and staging dry-run passed.

## Independent review and reconciliation

Three sequential independent reviews identified and resolved the following
issues:

1. The first non-Latin check included Latin Extended text. Recovery is now
   limited to Han-script output, with a Latin Extended regression.
2. A C1-control-byte gate missed valid three-byte Chinese text such as `中`.
   The guard now accepts any non-ASCII byte string that strictly recovers to
   Han text; the poll/parser-to-MCP regression exercises that exact case.
3. The original acceptance text claimed ambiguous Latin-1 values were never
   rewritten, contradicting the documented `ä¸­`/`中` ambiguity. The plan now
   states and tests the deliberate Han-precedence ruling.

The third review also required the staging deployment and historic repair
recorded below. Its findings were accepted and resolved; no finding remains
contested.

## Staging deployment and historic repair

- API: `https://chat-gateway-api-staging.gtkrab.workers.dev`
- Version: `54de20c2-fcb0-48fc-829e-ac8cf2b80d94`
- Confirmed record: message `244dfbe1-002c-4e7c-b7de-c9bba4099805` on client
  `f72466ad-4f67-48cc-8430-40a180fc5cc7`.

Immediately before repair, a read-only query confirmed the message ID, client,
conversation, `inbound` direction, `text` type, timestamp, `delivered` status,
platform external ID, and its complete corrupted-byte fingerprint. The staging
update matched all of those predicates plus that fingerprint and changed only
`body`; `changes()` returned **1**. A post-update query confirmed readable
Chinese text and every identity, ordering, and delivery field unchanged.

No production data or unrelated staging row was modified. A future user-sent
Chinese WeChat message will provide the next live platform observation; the
new automated poll-to-MCP regression already covers the full gateway path.
