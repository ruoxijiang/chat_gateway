# T12.3 — Third-party dependency review

**Reviewed:** 2026-08-23  
**Scope:** runtime dependency manifests and `pnpm-lock.yaml` at this commit.

The production Workers have two direct external runtime dependencies. Their
exact versions are pinned (not ranged) in the consuming manifests and their
lockfile resolution entries carry SHA-512 integrity hashes.

| Consumer | Dependency | Locked version | Why it is present | Review result |
| --- | --- | --- | --- | --- |
| `apps/api` | `@cloudflare/workers-oauth-provider` | `0.10.3` | OAuth authorization-server protocol handling; the S0.5 fit spike and `docs/decisions/0003-oauth-library-fit.md` established that it preserves the gateway's enumerated client IDs. | Retain |
| `apps/mcp` | `@modelcontextprotocol/server` | `2.0.0` | Provides the MCP protocol server surface. The project owns its API proxy and authorization boundary; this package is not given D1, R2, Queue, Durable Object, or core-domain imports. | Retain |

Workspace packages are source-controlled local packages, not third-party
downloads. Development tooling is locked in the same `pnpm-lock.yaml` and
installed with `pnpm install --frozen-lockfile` in CI.

## Supply-chain guard

`test/dependency-lock.test.ts` proves the two direct runtime packages remain
exactly pinned with lockfile integrity entries and proves
`openclaw-weixin` is absent from every workspace manifest and the lockfile.
The Tencent project remains a pinned reference source only; it is not an
installed runtime dependency.

## Future dependency changes

Follow `CLAUDE.md` §7: download to a scratch directory, hash it, diff it
against the previously reviewed copy (or review the full first install), have
a human review the diff, then let the user install it. A new dependency is not
approved merely because its README recommends it.

