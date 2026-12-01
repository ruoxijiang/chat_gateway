import { env } from "cloudflare:workers";
import { SELF } from "cloudflare:test";
import { insertAttachment, insertClient, insertOAuthClient, insertOAuthGrant, insertUser } from "@chat-gateway/core";
import { beforeEach, describe, expect, it } from "vitest";
import { setRequestGrant } from "../src/request-auth.js";
import { handleAuthorizedRequest } from "../src/router.js";
import "../src/handlers/attachments.js";
import { mediaChunks, writeR2Media } from "@chat-gateway/core/media";

let userId: string, clientId: string, grantId: string, oauthClientId: string, attachmentId: string;
beforeEach(async () => {
  [userId, clientId, grantId, oauthClientId, attachmentId] = Array.from({ length: 5 }, () => crypto.randomUUID()) as [string, string, string, string, string];
  const now = Date.now();
  await insertUser(env.DB, { id: userId, email: `${userId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
  await insertClient(env.DB, { id: clientId, user_id: userId, platform: "wechat", status: "connected", label: null, credential_blob: null, key_id: null, ilink_bot_id: null, ilink_user_id: null, base_url: null, get_updates_buf: null, allow_from: "[]", last_successful_poll_at: null, consecutive_failures: 0, last_error_code: null, health_updated_at: null, created_at: now, updated_at: now });
  await insertOAuthClient(env.DB, { id: oauthClientId, name: "Download test", redirect_uris: "[]", created_at: now });
  await insertOAuthGrant(env.DB, { id: grantId, oauth_client_id: oauthClientId, user_id: userId, session_version: 1, scopes: '["messages:read"]', created_at: now, revoked_at: null });
  await env.DB.prepare("INSERT INTO oauth_grant_clients VALUES (?, ?)").bind(grantId, clientId).run();
  const r2Key = `${clientId}/${attachmentId}`;
  await env.MEDIA.put(r2Key, "private file", { httpMetadata: { contentType: "application/pdf" } });
  await insertAttachment(env.DB, { id: attachmentId, client_id: clientId, r2_key: r2Key, content_type: "application/pdf", size_bytes: 12, platform_ref_blob: null, key_id: null, created_at: now });
});
type Capability = { id: string; size_bytes: number; download_url: string; download_capability: string; expires_at: number };
async function mint(delivery = "link") {
  const request = new Request(`https://api.example.test/v1/attachments/${attachmentId}?delivery=${delivery}`);
  setRequestGrant(request, { userId, clientIds: [clientId], scopes: ["messages:read"], auditIdentity: { oauthClientId, grantId, tokenId: "verified-provider-token" } });
  return handleAuthorizedRequest(request, env);
}
function consume(cap: Capability) { return SELF.fetch(cap.download_url, { headers: { authorization: cap.download_capability } }); }

describe("one-use attachment downloads", () => {
  it("issues a private capability, streams via the public non-OAuth route, audits, and rejects replay", async () => {
    const issued = await mint(); expect(issued.headers.get("x-attachment-delivery")).toBe("capability");
    const cap = await issued.json() as Capability;
    expect(cap.download_url).toContain(`/attachments/${attachmentId}/downloads/`);
    expect(cap.expires_at - Date.now()).toBeLessThanOrEqual(300000);
    expect(JSON.stringify(cap)).not.toContain(`${clientId}/`);
    expect((await SELF.fetch(cap.download_url)).status).toBe(404);
    const wrong = await consume({ ...cap, download_capability: `Bearer ${"0".repeat(64)}` }); expect(wrong.status).toBe(404);
    const result = await consume(cap); expect(result.status).toBe(200); expect(await result.text()).toBe("private file");
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect((await consume(cap)).status).toBe(404);
    const audits = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE grant_id = ? AND action = 'messages:read.download_attachment'").bind(grantId).first<{ n: number }>();
    expect(audits?.n).toBe(2); // issuance plus actual consumption
  });
  it("chooses small inline bytes versus large capability metadata in auto mode", async () => {
    const small = await mint("auto"); expect(small.headers.get("x-attachment-delivery")).toBeNull(); expect(await small.text()).toBe("private file");
    async function* generated() { for (let i = 0; i < 800; i++) yield new Uint8Array(65536); }
    await writeR2Media(env.MEDIA, `${clientId}/${attachmentId}`, generated(), { maximumBytes: 50 * 1024 * 1024, contentType: "application/pdf" });
    await env.DB.prepare("UPDATE attachments SET size_bytes = ? WHERE id = ?").bind(50 * 1024 * 1024, attachmentId).run();
    const large = await mint("auto"); expect(large.headers.get("x-attachment-delivery")).toBe("capability");
    expect((await large.json() as Capability).size_bytes).toBe(50 * 1024 * 1024);
    const streamed = await mint(); const cap = await streamed.json() as Capability;
    const download = await consume(cap); expect(download.status).toBe(200);
    let count = 0; for await (const chunk of mediaChunks(download.body!)) count += chunk.length;
    expect(count).toBe(50 * 1024 * 1024);
  });
  it.each(["expired", "revoked", "disabled", "password", "scope", "client", "ownership"])("rechecks %s state after issuance", async mode => {
    const cap = await (await mint()).json() as Capability;
    if (mode === "expired") await env.DB.prepare("UPDATE media_download_sessions SET expires_at = 0").run();
    if (mode === "revoked") await env.DB.prepare("UPDATE oauth_grants SET revoked_at = 1 WHERE id = ?").bind(grantId).run();
    if (mode === "disabled") await env.DB.prepare("UPDATE users SET disabled = 1 WHERE id = ?").bind(userId).run();
    if (mode === "password") await env.DB.prepare("UPDATE users SET session_version = 2 WHERE id = ?").bind(userId).run();
    if (mode === "scope") await env.DB.prepare("UPDATE oauth_grants SET scopes = '[]' WHERE id = ?").bind(grantId).run();
    if (mode === "client") await env.DB.prepare("DELETE FROM oauth_grant_clients WHERE grant_id = ?").bind(grantId).run();
    if (mode === "ownership") {
      const other = crypto.randomUUID(); await insertUser(env.DB, { id: other, email: `${other}@example.test`, is_admin: 0, created_at: 1, updated_at: 1 });
      await env.DB.prepare("UPDATE oauth_grants SET user_id = ? WHERE id = ?").bind(other, grantId).run();
    }
    expect((await consume(cap)).status).toBe(404);
  });
  it("has one atomic winner under concurrent consumption", async () => {
    const cap = await (await mint()).json() as Capability;
    const responses = await Promise.all([consume(cap), consume(cap)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 404]);
    for (const response of responses) await response.body?.cancel();
  });
  it("fails closed if the consumption audit cannot persist", async () => {
    const cap = await (await mint()).json() as Capability;
    await env.DB.exec("CREATE TRIGGER fail_download_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'test audit unavailable'); END;");
    try { expect((await consume(cap)).status).toBe(500); }
    finally { await env.DB.exec("DROP TRIGGER fail_download_audit;"); }
    expect((await consume(cap)).status).toBe(404);
  });
});
