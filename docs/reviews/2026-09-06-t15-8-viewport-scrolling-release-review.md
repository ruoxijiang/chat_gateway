# T15.8 viewport-bounded application scrolling — release review

Date: 2026-09-06

## Scope

The signed-in SPA holds the document viewport fixed. Dashboard connections,
Inbox content (including the connection picker), and Connected MCP apps each
scroll inside a named, keyboard-focusable region while their navigation and
page heading remain visible. Empty states and asynchronous error feedback use
the same region so short mobile or landscape viewports do not clip them.

This changes presentation only. It does not change API routes, authorization,
pagination, message order, or media handling.

## Validation evidence

- The viewport/list static UI suite passed: 89 files and 954 tests.
- `pnpm --dir apps/ui typecheck`, `pnpm contract-drift`, and `git diff --check`
  passed.
- Staging dry-run accepted the existing staging KV, D1, and API service
  bindings.

## Independent review and reconciliation

The first independent review found two blockers and one accessibility concern:

1. Empty or short viewport states could be clipped by the initially fixed
   page shell. Dashboard, Inbox, and MCP content now always use their own
   scrollable region.
2. Incremental-list errors could have been appended beside the panel by the
   new flex shell. They now remain with the affected region.
3. Named scrollable `div` elements did not expose their label reliably to
   assistive technology. Each is now a labelled `region`.

A fresh second independent review found no blockers.

## Staging deployment and smoke boundary

- UI: `https://chat-gateway-ui-staging.gtkrab.workers.dev`
- Version: `b8ed2a95-e112-40e8-856a-ee51ec36f830`
- The deployed stylesheet was fetched from staging and contains the dynamic
  viewport shell plus the Inbox, Dashboard, and MCP bounded-scroll rules.

An authenticated desktop/mobile viewport exercise remains pending because no
signed-in browser session was available during this release. Use the updated
`docs/runbooks/t15-1-staging-responsive-spa-smoke.md` and record only observed
results; this record does not claim that manual check has passed.
