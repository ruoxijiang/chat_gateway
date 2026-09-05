# T15.2 MCP consent clarity and owner display names review

## Scope

T15.2 makes consent's requested permissions legible without inferring any
permission the MCP client did not request. It adds a private, optional display
name for an MCP/OAuth client, keyed by the gateway user and OAuth-client ID.
It does not change public `/v1` APIs, provider client metadata, OAuth scope
enforcement, or grant ownership.

## Automated evidence

- API suite: 354 tests passed.
- UI suite: 83 tests passed.
- Contracts suite: 96 tests passed.
- Workspace typecheck, lint, schema migration test, and contract/documentation
  drift checks passed.
- Independent review round one found missing private-route contract and
  preference foreign-key cases. `28e4b5b` added both; round two reported no
  blocking findings.

## Staging deployment

At 2026-09-05T13:49:42Z, migration
`0012_oauth_client_user_preferences.sql` applied successfully to staging D1.
The staging API was deployed as version
`20967761-6153-4692-b365-3ab28bc63279`; the staging UI was deployed as version
`3667c948-6949-40af-9455-67fd4ce52caf`.

## Focused manual staging check

Pending observed browser/MCP-client evidence:

1. Reauthorize an MCP client that requests gateway scopes. Consent should show
   readable permission rows and permit a narrowed selection.
2. If a client requests no supported gateway scopes, consent must explain why
   approval is unavailable; configure the client to request its required
   scopes, then restart authorization.
3. In **Connected MCP apps**, set, replace, and clear **Your name for this MCP
   app**. Confirm **Reported by MCP client** remains unchanged after every
   operation.
