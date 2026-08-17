// Throwaway spike test for chat_gateway S0.5 (docs/decisions/0003-oauth-library-fit.md).
// Proves an arbitrary, enumerated Client-ID array attached as `props` at
// completeAuthorization() time survives: authorization code -> token exchange
// -> API-side resource-server validation (ctx.props) -> refresh_token exchange.
//
// NOT runnable standalone in this repo -- workers-oauth-provider is not (and
// per CLAUDE.md S7 should not be, without user approval) installed as a
// project dependency yet. This file is exactly what was dropped into
// <cloudflare/workers-oauth-provider checkout>/conformance/ and run with
// `npx vitest run conformance/s05-clientids.test.ts` (Node 24; the library's
// own package.json/devDeps pull in `wrangler`'s createTestHarness, which
// spins up the conformance/worker/index.ts fixture under Miniflare and
// exercises it over real HTTP). Result: 8/8 passed (2 assertions x 4 MCP
// auth spec revisions in conformance/spec-versions.ts).
//
// To reproduce: clone cloudflare/workers-oauth-provider, `npm install`, add
// `clientIds: ['client-abc','client-def','client-xyz']` next to the existing
// `subject: 'conformance-user'` in the `props` (and `metadata`) passed to
// `completeAuthorization()` in conformance/worker/index.ts's /authorize
// handler, then drop this file in as conformance/s05-clientids.test.ts and
// run it. The worker's apiHandler under /mcp echoes `ctx.props` verbatim as
// JSON, which is what lets us assert on it here.

import { describe, expect, it } from 'vitest';
import { MCP_AUTH_REVISIONS } from './spec-versions';
import { createMcpOAuthClient, READ_SCOPE, readJson } from './support/oauth-client';

const EXPECTED_CLIENT_IDS = ['client-abc', 'client-def', 'client-xyz'];

describe.each(MCP_AUTH_REVISIONS)('S0.5 enumerated client-id props (%s)', (revision) => {
  it('round-trips an arbitrary clientIds array through authorize -> token -> API introspection', async () => {
    const oauth = await createMcpOAuthClient(revision);
    const client = await oauth.createClient('none');

    const { tokens } = await oauth.completeAuthorizationCodeFlow(client, { scope: READ_SCOPE });
    expect(tokens.access_token).toBeTruthy();

    // API-side call: the library must have decrypted grant.encryptedProps and
    // set ctx.props before the apiHandler ran.
    const apiResponse = await oauth.request('/mcp', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    expect(apiResponse.status).toBe(200);
    const body = await readJson<{ authenticated: boolean; props: { subject: string; clientIds: string[] } }>(
      apiResponse
    );
    expect(body.authenticated).toBe(true);
    expect(body.props.subject).toBe('conformance-user');
    expect(body.props.clientIds).toEqual(EXPECTED_CLIENT_IDS);
  });

  it('preserves the clientIds array across a refresh_token exchange', async () => {
    const oauth = await createMcpOAuthClient(revision);
    const client = await oauth.createClient('none');

    const { tokens } = await oauth.completeAuthorizationCodeFlow(client, { scope: READ_SCOPE });
    expect(tokens.refresh_token).toBeTruthy();

    const refreshed = await oauth.refresh(client, tokens.refresh_token!, { scope: READ_SCOPE });
    expect(refreshed.response.status).toBe(200);
    expect(refreshed.tokens?.access_token).toBeTruthy();

    const apiResponse = await oauth.request('/mcp', {
      headers: { Authorization: `Bearer ${refreshed.tokens!.access_token}` },
    });
    expect(apiResponse.status).toBe(200);
    const body = await readJson<{ props: { clientIds: string[] } }>(apiResponse);
    expect(body.props.clientIds).toEqual(EXPECTED_CLIENT_IDS);
  });
});
