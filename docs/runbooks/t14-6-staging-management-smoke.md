# T14.6 staging management smoke

Use only the staging UI: `https://chat-gateway-ui-staging.gtkrab.workers.dev`.
Do not use this runbook as production, capacity, or cost evidence.

## Preconditions

- Sign in as the existing staging administrator.
- Use a disposable normal-user email and a unique test password. Do not reset
  or deactivate the administrator account.
- If a Connected MCP app grant already exists, use that one for the revoke
  check. Do not create a broad or real-user grant merely to exercise this UI.

## Checks

1. **Navigation and freshness**
   - Dashboard, Inbox, Connected MCP apps, Account, and Sign out are visible.
   - Admin is visible to the administrator.
   - Each connection shows distinct `Last successful poll` and `Health
     updated` facts with exact local time plus relative age (or a clear
     `never` / `unknown` state).

2. **Named connection and Inbox**
   - Dashboard's WeChat flow accepts an optional connection name before the
     risk acknowledgement. Do not start another pairing if the sole test
     account is already paired.
   - Open Inbox for the existing test connection. A text message displays
     direction, delivery status, and exact/relative timestamp.
   - For media, an allowlisted stored MIME displays inline; a generic or
     non-allowlisted file displays a **Download attachment** affordance. An
     attachment caption appears only when supplied by the message record.

3. **Normal-user lifecycle**
   - In Admin → User management, create the disposable normal user.
   - Reset that user’s password once; the UI reports success and never returns
     the password.
   - Deactivate the user, confirm it becomes `Deactivated`, then reactivate it
     and confirm it becomes `Active`.
   - The user’s retained data is not deleted; reactivation does not claim to
     restore platform pairing.

4. **MCP grants**
   - Connected MCP apps lists only active grants, application name, scopes,
     and human-readable connection names.
   - If a disposable/test grant is available, revoke it. It disappears after
     refresh and the OAuth application registration is not deleted.

5. **Role-derived shell**
   - Sign in as the disposable normal user. It has no Admin navigation entry;
     visiting `/?page=admin` must not grant administrator access.
   - Sign out and return to the administrator account.

## Record

Add the date/time, browser result for each numbered check, test-user cleanup
decision, and any unexpected request/error code to
`docs/reviews/2026-08-24-t14-6-management-ux-release-review.md`.
