import { describe, expect, it } from "vitest";
import type { QrcodeStatus } from "@chat-gateway/contracts/adapter-wechat-transport";
import { PAIRING_TTL_MS, pairingReducer, type PairingReducerState } from "./pairing-reducer.js";

const NOW = 1_700_000_000_000;
const QR = { qrcode: "q".repeat(32), qrcodeUrl: "https://liteapp.weixin.qq.com/q/one" };

function start(): PairingReducerState {
  return pairingReducer(undefined, { type: "start", now: NOW }).state;
}
function issued(state = start()): PairingReducerState {
  return pairingReducer(state, { type: "qrcode_issued", now: NOW, ...QR }).state;
}
function status(state: PairingReducerState, name: QrcodeStatus) {
  return pairingReducer(state, { type: "qrcode_status", now: NOW + 1, response: { ret: 0, status: name } });
}

describe("pairingReducer", () => {
  it("issues a QR then maps observed wait and scan transitions to C1.5b events", () => {
    const issue = pairingReducer(start(), { type: "qrcode_issued", now: NOW, ...QR });
    expect(issue.sseEvent).toEqual({ type: "qr_issued", qrcodeUrl: QR.qrcodeUrl, expiresAt: NOW + PAIRING_TTL_MS });
    expect(issue.effects).toEqual([{ type: "poll_qrcode", qrcode: QR.qrcode }]);
    const waiting = status(issue.state, "wait");
    expect(waiting.sseEvent).toEqual({ type: "waiting" });
    expect(status(waiting.state, "scaned").sseEvent).toEqual({ type: "scanned" });
  });

  it("blocks for an @unvalidated verify code and only resumes polling after submission", () => {
    const required = status(issued(), "need_verifycode");
    expect(required.sseEvent).toEqual({ type: "verify_code_required", attempt: 1 });
    expect(required.effects).toContainEqual({ type: "unvalidated_protocol_state_observed", state: "need_verifycode" });
    expect(pairingReducer(required.state, { type: "verify_code_submitted", now: NOW + 2, code: "123456" }).effects).toEqual([
      { type: "poll_qrcode", qrcode: QR.qrcode, verifyCode: "123456" },
    ]);
    expect(status(required.state, "verify_code_blocked").sseEvent).toEqual({ type: "failed", reason: "verify_code_blocked" });
  });

  it("marks an @unvalidated redirect but continues polling the same QR", () => {
    const result = status(issued(), "scaned_but_redirect");
    expect(result.sseEvent).toEqual({ type: "redirecting" });
    expect(result.effects).toContainEqual({ type: "unvalidated_protocol_state_observed", state: "scaned_but_redirect" });
    expect(result.effects).toContainEqual({ type: "poll_qrcode", qrcode: QR.qrcode });
  });

  it("refreshes three times then terminates on the fourth consecutive expiry", () => {
    let state = issued();
    for (const attempt of [1, 2, 3] as const) {
      const expired = status(state, "expired");
      expect(expired.effects).toEqual([{ type: "issue_qrcode" }]);
      const refreshed = pairingReducer(expired.state, { type: "qrcode_issued", now: NOW + attempt, qrcode: `q${attempt}`, qrcodeUrl: `https://q/${attempt}` });
      expect(refreshed.sseEvent).toEqual({ type: "qr_refreshing", attempt, newQrcodeUrl: `https://q/${attempt}` });
      state = refreshed.state;
    }
    expect(status(state, "expired").sseEvent).toEqual({ type: "failed", reason: "expired_max_retries" });
  });

  it("never overwrites credentials for already-bound and persists a confirmed owner/token only", () => {
    expect(status(issued(), "binded_redirect").effects).toEqual([]);
    expect(status(issued(), "binded_redirect").sseEvent).toEqual({ type: "failed", reason: "already_bound" });
    const confirmed = pairingReducer(issued(), { type: "qrcode_status", now: NOW, response: { ret: 0, status: "confirmed", bot_token: "secret", ilink_bot_id: "bot", ilink_user_id: "owner" } });
    expect(confirmed.sseEvent).toBeUndefined();
    expect(confirmed.state.phase).toBe("persisting_confirmation");
    expect(confirmed.effects).toEqual([{ type: "persist_confirmed", botToken: "secret", ilinkBotId: "bot", ilinkUserId: "owner" }]);
    expect(pairingReducer(confirmed.state, { type: "confirmed_persisted", now: NOW + 1 }).sseEvent).toEqual({ type: "confirmed" });
  });

  it("ends independently at the five-minute TTL", () => {
    expect(pairingReducer(issued(), { type: "ttl_expired", now: NOW + PAIRING_TTL_MS }).sseEvent).toEqual({ type: "failed", reason: "timeout" });
  });

  it("fails instead of treating a non-zero protocol response as a healthy wait", () => {
    expect(pairingReducer(issued(), { type: "qrcode_status", now: NOW + 1, response: { ret: -1, status: "wait" } }).sseEvent)
      .toEqual({ type: "failed", reason: "network_error" });
  });
});
