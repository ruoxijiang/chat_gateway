# T15.1 responsive SPA release review

## Scope

T15.1 refreshes the private static UI into a responsive, Material-pattern,
client-routed application shell. It does not alter API authorization, CSRF,
OAuth consent, pairing protocol, or message delivery.

## Automated evidence

- `pnpm --dir apps/ui test` — 76 tests passed.
- `pnpm --dir apps/ui typecheck`, workspace `pnpm typecheck`, `pnpm lint`, and
  `pnpm contract-drift` — passed.
- `pnpm exec vitest run test/ui-responsive-shell.test.ts` — 3 tests passed.
- `pnpm exec wrangler deploy --dry-run --env staging` — build accepted 17 UI
  assets with the staging KV, D1, and API bindings.

## Independent review

The first independent review identified four blockers: an Inbox choice that
still reloaded the document, an incorrect History API handoff after login, a
stale asynchronous Dashboard render after Back/Forward, and missing staging
viewport evidence. The first three are fixed in `fdd5649`; a fresh re-review
is required before staging promotion. The fourth is covered by
`docs/runbooks/t15-1-staging-responsive-spa-smoke.md` and remains pending an
authenticated staging browser check after deployment.

## Staging viewport evidence

- **Deployment:** staging UI version `6598e6dd-3689-4f8a-8e23-f4d301fcfda4`
  deployed at 2026-09-05T01:28:36Z. Wrangler uploaded six modified static
  assets and retained the existing staging KV, D1, and API bindings.
- **Admin empty-state follow-up:** staging UI version
  `87b16f2d-6f5f-4708-b777-f931ec476d2e` deployed at 2026-09-05T01:35:26Z.
  It adds an explicit no-connected-client outcome, loading/retry feedback, and
  Show/Hide details to the Admin cross-user metadata lookup; the same staging
  bindings were retained.
- **Authenticated viewport smoke:** pending manual execution of the T15.1
  staging responsive SPA smoke runbook. This record must be completed with
  observed facts only; it must not claim the desktop/mobile viewport checks
  have passed before they have been performed.
