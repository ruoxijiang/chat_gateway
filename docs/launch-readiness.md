# Chat Gateway launch readiness

This is a launch decision record, not a claim that launch is approved. Read it
with the current T12.4 evidence and the written threat-model review.

## Intended operating boundary

- This deployment is for personal/small-scale use, not public commercial or
  multi-tenant operation.
- Planned normal-user administration and connected-MCP-app controls improve
  account management but do not change that operating boundary or the OQ5
  risk acceptance below.
- WeChat support uses the generic `iLink-App-Id: "bot"`. There is no Tencent
  confirmation that this is permitted for a broader third-party service.
  `docs/decisions/0001-ilink-viability.md` records the product-owner's
  risk-acceptance ruling; it is not a platform authorization.
- Re-open OQ5 before expanding beyond personal use. If it resolves negatively,
  stop WeChat onboarding and move the service-continuity plan to a supported
  phase-2 adapter rather than attempting to bypass a platform restriction.

## WeChat account-risk incident response

QR pairing links the bot to a real personal WeChat account. Automated-looking
activity, rate limits, or a platform ban can affect that account directly.

1. Stop using the affected client immediately; do not retry sends or scan a
   replacement QR code until the cause is understood.
2. In the authenticated UI, remove the client. This calls `disconnect()`,
   destroys the credential blob, and stops its alarm loop. If the account
   itself may be compromised, disable its gateway user session through the
   documented D1 operations path as well.
3. Preserve non-secret logs, client health, error codes, and alert evidence;
   never copy QR data, iLink credentials, cursors, or message contents into an
   incident report.
4. Record the observed platform response and escalate through the account
   owner's normal WeChat support path. Do not represent the gateway as an
   official Tencent integration.
5. Resume only after the owner explicitly accepts the residual account risk
   and performs a fresh pairing. Re-pairing does not erase persisted message
   history.

## Data retention posture

- Messages, conversations, audit records, and attachment metadata are
  retained in the gateway data stores. Removing a client destroys credentials
  but deliberately does **not** delete persisted message history.
- There is no archival or retention-deletion job in phase 1. WeChat history is
  treated as unbounded and irreplaceable; capacity and retention policy must
  be designed before the recorded D1 threshold is approached.
- Access is restricted by the API/OAuth scope model and audited for content
  reads. The T12.2 review records the associated automated coverage.

## Required evidence before a launch decision

- The staging alert monitor is configured with the verified
  `watchdog@worker.gtkrab.com` sender and a recipient whose inbox has been
  checked during a release exercise.
- The current master-key rotation runbook and T12.2 threat-model review remain
  clean.
- A cost report includes a full observation window and a billed-duration
  cross-check; completed-alarm telemetry alone is only a lower bound.
- The original 25-client T12.4 exercise is a production-expansion gate. The
  current one-client soak is sufficient only for the present personal/
  small-scale boundary; complete the 25-client exercise before expanding it.
  Live D1 health-write and R2 inbound-media write recovery drills completed
  on 2026-08-23. The constrained 24-hour one-client observation completed on
  2026-08-24 and does not replace the 25-client expansion gate.
- The WeChat chat-header presence indicator is empirically known to decay
  independently of inbound polling. The staging implementation refreshes it
  every two minutes between idle polls; complete the live smoke check before
  treating the UI indicator as evidence. Persisted poll health remains the
  operational authority.

## Current status — 2026-08-24

Engineering, live recovery drills, and the constrained 24-hour one-client
staging observation are complete. Full launch approval is **withheld** pending
the separate 25-client capacity/failure-injection validation and cost
measurement.
