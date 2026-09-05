# T15.3 Consent recovery navigation — release review

Date: 2026-09-05

## Scope

Signed-in users retain the standard application navigation on every consent-screen
outcome: a valid consent request, a missing request identifier, an expired or
unavailable request, and other consent-fetch failures. Leaving the consent screen
through that navigation deliberately abandons the screen; it does not approve,
deny, resume, or otherwise alter the pending authorization request.

## Validation evidence

- `pnpm --dir apps/ui test` — 83 tests passed.
- `pnpm --dir apps/ui typecheck` — passed.
- Consent-focused UI tests — 9 tests passed, including four behavioral tests that
  execute the real UI module for successful, missing, unavailable, unauthenticated,
  and delayed-response navigation cases.
- Workspace `pnpm typecheck`, `pnpm lint`, `pnpm contract-drift`, and
  `git diff --check` — passed.

## Independent review and reconciliation

The first review found that the original source-level assertions did not establish
runtime consent-shell behavior. Commit `5362d68` added behavioral coverage using
the real UI module. The follow-up independent review found no blocking issues:
the navigation is session-derived, consent results are guarded against stale
renders, and authorization decisions remain unchanged.

## Staging deployment

The UI-only change was deployed to staging at `2026-09-05T14:01:00Z`.

- URL: `https://chat-gateway-ui-staging.gtkrab.workers.dev`
- Worker version: `7b41799a-420c-4f93-8805-ac0a5577693a`

Optional manual smoke: while signed in, open a valid or stale consent URL and
use Dashboard, Inbox, Connected MCP apps, or Account. The destination should
render normally, with no approval or denial performed and no re-pairing required.
