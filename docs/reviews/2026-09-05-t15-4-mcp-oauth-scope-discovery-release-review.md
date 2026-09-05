# T15.4 MCP OAuth scope discovery — release review

Date: 2026-09-05

## Scope

The MCP protected resource now advertises exactly the OAuth scopes required by
its six exposed tools: `clients:read`, `messages:read`, `messages:send`, and
`media:write`. Protected-resource metadata and the initial bearer challenge
carry the same ordered set. Connection management and administrator scopes are
not advertised and are never implicitly granted.

## Validation evidence

- MCP Worker suite: 12 tests passed.
- Shared MCP-tool contract suite: 39 tests passed. It independently proves the
  discoverable scope list equals the unique tool scopes and excludes
  `clients:manage`, `admin:metadata`, and `admin:content`.
- API/MCP parity plus responsive-shell regression tests: 10 tests passed.
- Workspace typecheck, lint, contract-drift, documentation check, and
  `git diff --check` passed.

## Independent review and reconciliation

The initial review found one blocking stale API/MCP parity expectation for the
changed bearer challenge. Commit `cf5a7e1` corrected it to derive the expected
scope list from the shared tool contract. The follow-up review found no blocking
findings. MCP smoke and contract tests still independently pin the exact,
non-admin scope list, preventing an accidental privilege expansion from being
hidden by that parity derivation.

## Staging deployment

The reviewed MCP Worker change was deployed to staging on 2026-09-05.

- URL: `https://chat-gateway-mcp-staging.gtkrab.workers.dev`
- Worker version: `2dd4b629-3842-4ca4-b85f-8ad0b9e4553c`
- Live verification: protected-resource metadata returned the four expected
  `scopes_supported`; an anonymous MCP `tools/list` request returned `401` with
  the same four scopes in its `WWW-Authenticate` challenge.

For a fresh Claude authorization attempt, clear its saved authentication for
this MCP server (or remove and re-add the server), then authenticate again.
The consent page should show these four permissions. Existing zero-scope grants
remain zero-scope grants and should be revoked/re-authorized rather than widened
server-side.
