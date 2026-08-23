import { SELF, env } from "cloudflare:test";
import { insertUser, upsertUserDisclosureAck } from "@chat-gateway/core";
import { describe, expect, it } from "vitest";
import { testOAuthHeaders } from "./helpers/test-oauth-headers.js";
import { WECHAT_PAIRING_DISCLOSURE_KEY, WECHAT_PAIRING_DISCLOSURE_VERSION } from "../src/pairing-disclosure.js";

async function readUntilDone(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let result = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return result;
    result += decoder.decode(value, { stream: true });
  }
}

describe("T10.2 GET /v1/clients/{id}/pairing/events", () => {
  it("reframes the live DO stream as C1.5b SSE, sends a snapshot first, and closes on confirmation", async () => {
    const userId = crypto.randomUUID();
    const now = Date.now();
    await insertUser(env.DB, { id: userId, email: `${userId}@example.test`, is_admin: 0, created_at: now, updated_at: now });
    await upsertUserDisclosureAck(env.DB, { user_id: userId, disclosure_key: WECHAT_PAIRING_DISCLOSURE_KEY, text_version: WECHAT_PAIRING_DISCLOSURE_VERSION, acked_at: now });
    const headers = testOAuthHeaders(userId, []);
    const created = await SELF.fetch("https://example.com/v1/clients", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ platform: "wechat", label: "SSE fixture" }),
    });
    expect(created.status).toBe(201);
    const client = await created.json() as { id: string; pairing_session_id: string };
    const stream = await SELF.fetch(`https://example.com/v1/clients/${client.id}/pairing/events`, {
      headers: testOAuthHeaders(userId, [client.id], ["clients:read"]),
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    expect(stream.headers.get("cache-control")).toBe("no-store");
    const reader = stream.body!.getReader();
    const first = await reader.read();
    const snapshot = new TextDecoder().decode(first.value);
    expect(snapshot).toMatch(/^event: (qr_issued|waiting|scanned|verify_code_required)\ndata: /);

    const accepted = await SELF.fetch(`https://example.com/v1/clients/${client.id}/verify-code`, {
      method: "POST",
      headers: { ...testOAuthHeaders(userId, [client.id], ["clients:manage"]), "content-type": "application/json" },
      body: JSON.stringify({ pairing_session_id: client.pairing_session_id, code: "000000" }),
    });
    expect(accepted.status).toBe(202);
    const rest = await readUntilDone(reader);
    expect(rest).toContain("event: confirmed\ndata: {\"type\":\"confirmed\"}");
  });
});
