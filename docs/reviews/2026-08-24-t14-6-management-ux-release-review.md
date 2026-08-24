# T14.6 — Management UX security and release review

Status: **complete**

This review covers Phase 14 only. It does not change the established personal,
small-scale WeChat operating boundary and does **not** satisfy the separate
25-client capacity or cost-analysis gates.

## Private-route and data-access review

- Management operations remain UI Worker → API Worker service-binding routes;
  no user lifecycle, grant, inbox-media, or viewer route was added to public
  `/v1` or the MCP surface.
- Every private mutation has an API-side double-submit CSRF check. The UI proxy
  forwards only `cg_session`, `cg_csrf`, and the matching header; API-side
  authorization remains authoritative even if a caller reaches the binding
  directly.
- `/me` returns only email and server-derived administrator role. The browser
  uses it only to render navigation; all backend routes independently derive
  session, ownership, and administrator authority.
- Deactivation denies sessions and grants in D1 before cleanup, clears durable
  credentials, fences DO credential/connected-state writes on `users.disabled`,
  and rejects reconnect/pairing while disabled. Reactivation alone cannot reuse
  a stored pairing credential.
- Inbox captions use an explicit owner-only projection. It never returns an R2
  key or encrypted platform reference. Attachment rendering decisions come from
  the one shared stored-MIME allowlist used by both the projection and media
  stream; non-allowlisted media is a download.
- Connected MCP apps are active grants, not global registrations. Their owner
  connection summaries preserve meaningful labels; revocation immediately
  denies the D1 mirror and retains repair work for provider cleanup.

## Plan-sync / drift result

At the required end-of-phase checkpoint, the implementations for T14.1–T14.5
were compared against design-spec §§7, 10, 11, and 12 and this plan's Phase 14
tasks. Matches include lifecycle retention, role/CSRF/ownership enforcement,
named WeChat creation, navigation, freshness, deliberate caption projection,
safe media disposition, MCP grant management, and the separated admin
metadata/content flow.

One discrepancy was found and resolved during this check: Inbox showed only an
exact local timestamp despite §11 specifying exact plus relative age. Commit
`1087376` adds the fixed-clock, floored relative-age display and regression
coverage. No unresolved Phase 14 doc/code drift remains.

## Automated evidence

On 2026-08-24:

- full repository tests: **907 passed / 85 files**;
- repository typecheck: passed;
- architecture checks: **7 passed**;
- schema/public-contract drift suite: **51 passed / 4 files**;
- generated public documentation check: passed;
- focused UI/API management, CSRF, MIME-disposition, and lifecycle tests: passed.

## Staging smoke record

On 2026-08-24, the reviewed Workers were deployed to staging only:

- API version `7de7c4c6-b0eb-47b3-8586-47aba88f7142`;
- UI version `dc864544-ced8-437c-bc14-1015219a08d0`;
- `0010_management_user_lifecycle.sql` applied successfully to
  `chat-gateway-staging`; a subsequent remote migration check reported no
  pending migrations;
- the staging UI root returned HTTP 200, its served bundle contains the Phase
  14 navigation/media code, and unauthenticated `GET /api/me` correctly
  returned the standard HTTP 401 envelope.

The authenticated browser portion was completed by the staging administrator
on 2026-08-24, who confirmed that the management smoke behavior was as
expected: lifecycle actions, role-derived navigation, dashboard freshness,
Inbox media presentation, and the available Connected MCP apps behavior. No
unexpected error was reported. This is staging functional evidence only; it
must not be used as evidence for the separate 25-client or cost gates.
The exact staging-only procedure and expected outcomes are in
`docs/runbooks/t14-6-staging-management-smoke.md`.
