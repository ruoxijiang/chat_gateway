# T15.15 — seven-day rolling OAuth refresh review

Status: dependency patch applied with the user's explicit authorization;
implementation self-review and local verification complete. No independent
review agent was used for this change.

## Why a pinned-package patch

`@cloudflare/workers-oauth-provider@0.10.3` stores one absolute `expiresAt`
on the grant at code exchange, and its refresh path rotates the credential
without moving that deadline. Cloudflare added the supported
`refreshTokenIdleTTL` option in 1.0.0, but the combined provider in 1.x also
requires a canonical protected resource and compares the stored audience against it.
The current gateway accepts both direct REST and MCP resource origins, so a
major upgrade is a separate migration with live-grant compatibility risk.

Sources:

- Upstream 1.x changelog: <https://github.com/cloudflare/workers-oauth-provider/blob/main/CHANGELOG.md>
- Upstream 1.x migration guide: <https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/migration-1.x.md>

The reviewed local 0.10.3 files before applying the patch have SHA-256 hashes:

- `dist/oauth-provider.js`: `ec5e19e794e665f9c8c5234554f8d46db6d269424e78f44ace9f6f48fbe96fca`
- `dist/oauth-provider.d.ts`: `d9bd3be953a6a23441d7d61a88e249cf248609c95a56e640467f944f63c846c7`

The patch adds only a validated idle-TTL option and, after an existing valid
refresh has passed expiry checks, moves the grant deadline before persisting
the rotated token. It does not change PKCE, scope, resource matching, grant
encryption, or revocation. The gateway config sets both new-grant TTL and
refresh idle TTL to seven days. Dynamic OAuth client registrations retain
their independent 90-day lifetime; renewing those records is outside this
refresh-token change and may still require re-registration/authorization.

## Verification record

- `git apply --check` against the locked 0.10.3 package: passed.
- Real Worker OAuth test before patch installation: the new seven-day
  assertion failed against the old 30-day value, as intended. A second
  pre-existing test used a global token-count assumption; it was tightened
  to count only its own grant.
- OAuth Worker tests: 15/15 passed. They verify seven-day initial grant
  expiry, two consecutive refreshes restoring seven days, one-hour access
  tokens even when the old grant has only five minutes left, grant and KV
  expiration updates, invalid/expired rejection, and revocation. A legacy
  30-day grant fixture adopts seven days while retaining its resource,
  scopes, and encrypted application grant properties. An invalid resource
  request leaves the old deadline unchanged. DCR retains its 90-day TTL.
- Full suite: 973/973 tests in 89 files passed, including architecture and
  lint guards. Workspace type checks and generated public-API documentation
  checks passed.
- Staging API deployment dry run passed. Inspection of the resulting bundle
  confirmed both the configured seven-day values and the provider's patched
  expiry update are present.
- Before production: stage an OAuth refresh using a client authorized before
  the change, confirming that its resource audience is unchanged.

No Worker deployment or production-token mutation is part of this record.

## Findings and reconciliation

- Fixed a syntax error in the prepared configuration comments before the
  OAuth tests ran.
- Removed the draft's unrelated change to disable DCR expiry. The seven-day
  refresh policy preserves the separate registration retention policy.
- The full suite found that the dependency-lock guard matched the new
  `patchedDependencies` entry before the registry package entry. Scoped that
  lookup to the lockfile's `packages` section, preserving its original
  integrity assertion; the full suite then passed.
- Reviewed expiry checks, callback ordering, token rotation, KV expiration,
  scope/resource preservation, and revocation against the patch and tests.
  No further blocking implementation findings remain from self-review.
- Scoped Git's space-before-tab whitespace exception to patch files, whose
  unified-diff context prefix necessarily precedes the upstream tabs.
