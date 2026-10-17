# T15.15 — seven-day rolling OAuth refresh review

Status: dependency patch applied with the user's explicit authorization;
implementation self-review, local verification, and the authorized staging
deployment are complete. No independent review agent was used for this change.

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
- The live staging transition probe below verifies refresh compatibility with
  a grant established before this deployment. No real user's OAuth credential
  was rotated, and no production token was read or modified.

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

## Staging release — 2026-10-17

The user authorized pushing `main` and deploying to staging. Source revision
`48778ea` includes implementation commit `5fcb1df`. Pushed `main` to origin.
Only the API Worker needed a manual Cloudflare deployment: MCP and UI source
did not change, and the Matrix/FluffyChat deployment files target the separate
VPS. No production Worker was deployed.

- Previous staging API version: `216d6047-9676-4d18-baae-fc84edd04f04`.
- New staging API version: `bf8d9b86-0b2c-4269-8bcb-09bf3fdac208`.
- No pending staging D1 migrations.
- Pre-release plan/spec check matched the seven-day initial and idle TTLs,
  the pinned patch/lock hash, preserved one-hour access lifetime, and preserved
  90-day DCR lifetime. No code/spec reconciliation remained.

An isolated OAuth probe used a unique synthetic user ID with no gateway
account or client permissions. Its provider-generated encrypted grant had a
30-day deadline and the staging MCP resource audience. The probe client and
grant were seeded with a 15-minute initial KV expiration, and no real account
or conversation was changed.

- At `2026-10-17T11:47:53Z`, refreshing through the old staging Worker returned
  HTTP 200, rotated the credential, retained the original fixed expiry
  (2,591,985 seconds remaining), and preserved resource and scope.
- At `2026-10-17T11:48:40Z`, refreshing the same probe through the new Worker
  returned HTTP 200, rotated the credential, retained its MCP resource and
  `clients:read` scope, and moved expiry to seven days after server processing.
  The measured remaining lifetime was 604,802 seconds from request start,
  consistent with a two-second request/processing delay. The grant's KV
  expiration matched its renewed `expiresAt`. The new access token retained
  its 3,600-second lifetime.
- Deleted the four temporary client/grant/access-token records and verified
  no probe client, grant, or token remained. Deleted the local temporary
  credential files. No WeChat messages were sent.

Post-release HTTP checks returned 200 for API authorization metadata, MCP
protected-resource metadata, and the UI login page, and 401 for an API request
without credentials. Both persisted staging WeChat clients remained
`connected` with zero consecutive failures and no last error; this snapshot
alone is not proof of a new post-deployment poll because health writes are
throttled.

Pushing `main` also triggers the existing CI/dev workflow. That workflow is
separate from the manually verified staging release described here.
