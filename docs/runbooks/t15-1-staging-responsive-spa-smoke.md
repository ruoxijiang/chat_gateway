# T15.1 staging responsive SPA smoke

Use only the staging UI: `https://chat-gateway-ui-staging.gtkrab.workers.dev`.
This runbook is presentation evidence only. It does not approve production,
capacity, cost, pairing, or message-delivery behavior.

## Preconditions

- Sign in with an existing staging account; do not create, re-pair, remove, or
  change any connection solely for this check.
- Use a current desktop browser and a narrow mobile viewport (or equivalent
  device emulation). Preserve normal browser zoom.

## Checks

1. On desktop, use Dashboard, Inbox, Connected MCP apps, Account, and, for an
   administrator, Admin. The selected navigation item changes without a
   document reload.
2. Use browser Back and Forward through at least Dashboard → Inbox → Account.
   The visible section follows the URL and does not revert after loading.
3. From Inbox without an initial connection selection, choose the existing
   connection. It opens in the single-page shell. Confirm message timestamps,
   status, and any stored image remain legible and bounded.
4. Repeat the shell navigation and Inbox check in the narrow viewport. The app
   bar remains reachable, controls can be tapped without horizontal page
   overflow, cards/actions reflow, and media stays within the reading column.
5. With a deliberately long Inbox, Dashboard connection list, or Connected
   MCP-app list, scroll the list. The app bar and page heading remain in
   place; the browser document does not acquire a second vertical scrollbar.
   Repeat with an empty Inbox or connection list in a short/narrow viewport to
   confirm its message and controls remain reachable.
6. Keyboard-check one desktop page: focus is visibly identifiable for a nav
   item, form field, button, and the named list region.

## Record

Record the deployment version, UTC timestamp, browser/device viewport, outcome
for each numbered check, and unexpected request/error codes in the T15.1
release-review record before considering this task complete.
