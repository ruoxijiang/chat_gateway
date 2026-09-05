# T15.6 MCP inbound-attachment download — release review

Date: 2026-09-05

## Scope

`download_attachment` retrieves a received attachment by its gateway
`attachment_id`. The API is a new OAuth-protected
`GET /v1/attachments/{id}` route under `messages:read`; it resolves the
attachment's owning client, applies the existing explicit-grant check, writes
the content-access audit record before returning bytes, and streams a private,
no-store, nosniff, forced-download response. The MCP Worker remains a thin
transport proxy: only a successful byte stream becomes base64 plus its actual
MIME type and byte count. Neither response contains an R2 key, signed URL, or
platform media reference.

## Validation evidence

- API handler tests cover authorized byte fidelity and headers, foreign-owner
  `404`, omitted-grant `403`, and missing `messages:read` rejection.
- The real opaque-token OAuth test proves the attachment read creates one
  `messages:read.download_attachment` audit row before bytes return.
- API-to-MCP parity proves the staged tool projection carries exactly the REST
  bytes as base64. Contract tool, route-table, audit-map, generated-types,
  OpenAPI lint, workspace typecheck, MCP tests, contract drift, documentation
  check, and `git diff --check` pass.
- Staging MCP discovery was called with no valid user token and advertised the
  seventh `download_attachment` tool with its required `messages:read` scope,
  UUID attachment input, MIME type, byte count, and base64 output schema.

## Independent review and reconciliation

Round 1 found two blockers: the source-level CI map that guards audited
content handlers omitted `downloadAttachment`, and OpenAPI described every
successful download as `application/octet-stream` despite the API returning
the stored MIME type. The reconciliation commit adds the handler to that CI
map and represents the binary response as `*/*`, including the private cache
header. A fresh review of both commits found no remaining actionable findings.

## Staging deployment

The reviewed API and MCP changes were deployed to staging on 2026-09-05.

- API: `https://chat-gateway-api-staging.gtkrab.workers.dev`
  - Version `70bf1d1b-9020-4a08-82d0-cd676f827893`
- MCP: `https://chat-gateway-mcp-staging.gtkrab.workers.dev`
  - Version `4f4ef835-f418-454c-b628-f0a866f1dc8a`

Remaining live evidence: use the existing authorized staging MCP client to
call `list_messages`, select a received image's `attachment_id`, and call
`download_attachment`. Confirm the returned `content_type`, `size_bytes`, and
base64 decode reproduce that image. Existing grants that already include
`messages:read` need only refresh their tool list; a grant without that scope
must re-authorize and select it.
