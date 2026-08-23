# T12.2 — Threat-model review

**Reviewed:** 2026-08-23  
**Scope:** `docs/design-spec.md` §12, against the current committed workspace.

This is the written T12.2 review. It maps each §12 security claim to a
specific, currently passing automated check. It does not claim that an
unreviewed production deployment has occurred. T12.1's staging drill completed
on 2026-08-23; T12.4 remains pending.

| §12 claim | Evidence | Result |
| --- | --- | --- |
| General API code cannot unwrap a client credential | `test/architecture.test.ts` runs the dependency-cruiser `no-api-decrypt-path` rule against the whole workspace and a deliberately violating API fixture. `packages/core/src/index.ts` intentionally does not export `crypto/decrypt.ts`; only `ClientSessionDO` imports it internally. | Pass |
| Versioned envelope keys can rotate without schema change | `packages/core/src/crypto/envelope.test.ts` exercises two key generations and re-wraps blobs. The persisted `clients.key_id` / encrypted blob fields are the sole rotation storage shape. | Pass |
| API responses do not expose credentials or platform cryptographic material | `apps/api/test/handlers/clients.test.ts` enumerates prohibited fields across client endpoints; `apps/api/test/ui-session-clients.test.ts` verifies the session projection excludes credential material. | Pass |
| Logs redact by value as well as field name, including URLs and opaque cursors | `packages/core/src/redact/redact.test.ts` covers nested values, error causes, URL query strings, base64-shaped material, and production-shaped structured output. `test/no-bare-console.test.ts` prevents direct adapter/DO logging outside `SafeLogger`. | Pass |
| Content reads are audited for OAuth clients and administrators | `apps/api/test/content-audit.test.ts` mechanically iterates `CONTENT_ROUTES_REQUIRING_AUDIT`; `apps/api/test/oauth-provider.test.ts` and `apps/api/test/handlers/admin-content.test.ts` exercise the runtime paths. | Pass |
| OAuth grants are concrete, scoped, and client-enumerated | `apps/api/test/oauth-provider.test.ts` covers authorize/token/refresh/revoke and per-client grant selection; `apps/api/test/handlers/grant-matrix.test.ts` checks route scope enforcement. | Pass |
| Sends are atomically limited per owning client | `apps/api/test/client-session-do.test.ts` covers the DO rate limiter and queued retry behavior; the rate limiter is part of `ClientSessionDO`, not an approximate edge binding. | Pass |
| User is informed of WeChat-account ban exposure before pairing | `apps/api/test/ui-client-management.test.ts` and `apps/api/test/ui-session-clients.test.ts` cover acknowledgement persistence and pairing UI/API gating. | Pass |

## Residual risks and launch conditions

- The WeChat ToS/app-ID viability ruling and the real-account ban risk remain
  operational, not test-solvable. Follow `docs/decisions/0001-ilink-viability.md`
  and the pairing disclosure process before onboarding users.
- T12.1's actual staging key-rotation drill completed with one `v2` client,
  clean encryption parity, and a post-rotation inbound-poll smoke check; see
  `docs/runbooks/key-rotation.md`. T12.4 is now explicitly constrained to a
  one-client scaled soak because only one staging account is available; it
  cannot establish the original 25-client capacity target.
- The least-privilege `ALERT_METRICS_API_TOKEN` is installed in staging. The
  2026-08-23 12:55 UTC scheduled run successfully queried Queue and Analytics
  Engine metrics and Cloudflare accepted the `dlq_depth` email; see
  `docs/runbooks/alerts.md`. Recipients must still verify inbox delivery for a
  release.
