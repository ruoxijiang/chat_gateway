/**
 * T5.2's pure WeChat pairing reducer. It intentionally has no fetch, clock,
 * DO-storage, crypto, or logger dependency: its effects are executed by the
 * thin driver, which is where credentials stay inside the owning client DO.
 */
import type { GetQrcodeStatusResponse } from "@chat-gateway/contracts/adapter-wechat-transport";
import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";

export const PAIRING_TTL_MS = 5 * 60_000;
// The first expiry has already consumed one QR. T5.2 caps the attempt at
// three consecutive expiries, so only the first two can issue a replacement.
const MAX_QR_REFRESHES = 2;

export type PairingReducerState =
  | { phase: "issuing"; startedAt: number; expiresAt: number; refreshes: number }
  | {
      phase: "polling";
      startedAt: number;
      expiresAt: number;
      refreshes: number;
      qrcode: string;
      qrcodeUrl: string;
      verifyAttempt: number;
    }
  | {
      phase: "awaiting_verify_code";
      startedAt: number;
      expiresAt: number;
      refreshes: number;
      qrcode: string;
      qrcodeUrl: string;
      verifyAttempt: number;
    }
  | { phase: "persisting_confirmation"; startedAt: number; expiresAt: number }
  | { phase: "terminal"; startedAt: number; expiresAt: number };

export type PairingReducerEvent =
  | { type: "start"; now: number }
  | { type: "qrcode_issued"; now: number; qrcode: string; qrcodeUrl: string }
  | { type: "qrcode_status"; now: number; response: GetQrcodeStatusResponse }
  | { type: "verify_code_submitted"; now: number; code: string }
  | { type: "confirmed_persisted"; now: number }
  | { type: "ttl_expired"; now: number }
  | { type: "transport_failed"; now: number };

export type PairingEffect =
  | { type: "issue_qrcode" }
  | { type: "poll_qrcode"; qrcode: string; verifyCode?: string }
  | { type: "persist_confirmed"; botToken: string; ilinkBotId: string; ilinkUserId: string }
  | { type: "unvalidated_protocol_state_observed"; state: "need_verifycode" | "scaned_but_redirect" };

export interface PairingReducerResult {
  state: PairingReducerState;
  effects: PairingEffect[];
  sseEvent?: PairingEvent;
}

export function pairingReducer(state: PairingReducerState | undefined, event: PairingReducerEvent): PairingReducerResult {
  if (event.type === "start") {
    const expiresAt = event.now + PAIRING_TTL_MS;
    return { state: { phase: "issuing", startedAt: event.now, expiresAt, refreshes: 0 }, effects: [{ type: "issue_qrcode" }] };
  }
  if (!state) throw new Error("pairingReducer requires start as its first event");
  if (state.phase === "terminal") {
    if (event.type === "verify_code_submitted") {
      throw new Error("verify code submitted after pairing has already terminated");
    }
    return { state, effects: [] };
  }
  if (event.type === "ttl_expired" || event.now >= state.expiresAt) {
    return terminal(state, { type: "failed", reason: "timeout" });
  }
  if (event.type === "transport_failed") return terminal(state, { type: "failed", reason: "network_error" });

  if (event.type === "confirmed_persisted") {
    if (state.phase !== "persisting_confirmation") return { state, effects: [] };
    return {
      state: { phase: "terminal", startedAt: state.startedAt, expiresAt: state.expiresAt },
      effects: [],
      sseEvent: { type: "confirmed" },
    };
  }

  if (event.type === "qrcode_issued") {
    if (state.phase !== "issuing") return { state, effects: [] };
    const next = { phase: "polling" as const, startedAt: state.startedAt, expiresAt: state.expiresAt, refreshes: state.refreshes, qrcode: event.qrcode, qrcodeUrl: event.qrcodeUrl, verifyAttempt: 0 };
    if (state.refreshes === 0) return { state: next, effects: [{ type: "poll_qrcode", qrcode: event.qrcode }], sseEvent: { type: "qr_issued", qrcodeUrl: event.qrcodeUrl, expiresAt: state.expiresAt } };
    return { state: next, effects: [{ type: "poll_qrcode", qrcode: event.qrcode }], sseEvent: { type: "qr_refreshing", attempt: state.refreshes as 1 | 2 | 3, newQrcodeUrl: event.qrcodeUrl } };
  }

  if (event.type === "verify_code_submitted") {
    if (state.phase !== "awaiting_verify_code") throw new Error("verify code submitted while no verify-code step is pending");
    return { state: { ...state, phase: "polling" }, effects: [{ type: "poll_qrcode", qrcode: state.qrcode, verifyCode: event.code }] };
  }
  if (event.type !== "qrcode_status" || state.phase === "issuing" || state.phase === "persisting_confirmation") {
    return { state, effects: [] };
  }

  const response = event.response;
  switch (response.status) {
    case "wait":
      return { state, effects: [{ type: "poll_qrcode", qrcode: state.qrcode }], sseEvent: { type: "waiting" } };
    case "scaned":
      return { state, effects: [{ type: "poll_qrcode", qrcode: state.qrcode }], sseEvent: { type: "scanned" } };
    case "need_verifycode": {
      // @unvalidated — S0.2 did not trigger this state live.
      const next = { ...state, phase: "awaiting_verify_code" as const, verifyAttempt: state.verifyAttempt + 1 };
      return { state: next, effects: [{ type: "unvalidated_protocol_state_observed", state: "need_verifycode" }], sseEvent: { type: "verify_code_required", attempt: next.verifyAttempt } };
    }
    case "verify_code_blocked":
      // @unvalidated — paired with need_verifycode; unobserved by S0.2.
      return terminal(state, { type: "failed", reason: "verify_code_blocked" });
    case "scaned_but_redirect":
      // @unvalidated — S0.2 did not trigger this state live.
      return { state: { ...state, phase: "polling" }, effects: [{ type: "unvalidated_protocol_state_observed", state: "scaned_but_redirect" }, { type: "poll_qrcode", qrcode: state.qrcode }], sseEvent: { type: "redirecting" } };
    case "expired": {
      const refreshes = state.refreshes + 1;
      if (refreshes > MAX_QR_REFRESHES) return terminal(state, { type: "failed", reason: "expired_max_retries" });
      return { state: { phase: "issuing", startedAt: state.startedAt, expiresAt: state.expiresAt, refreshes }, effects: [{ type: "issue_qrcode" }] };
    }
    case "binded_redirect":
      // @unvalidated — no live fixture; critically, do not persist any token.
      return terminal(state, { type: "failed", reason: "already_bound" });
    case "confirmed":
      if (!response.bot_token || !response.ilink_bot_id || !response.ilink_user_id) {
        return terminal(state, { type: "failed", reason: "network_error" });
      }
      return {
        state: { phase: "persisting_confirmation", startedAt: state.startedAt, expiresAt: state.expiresAt },
        effects: [{ type: "persist_confirmed", botToken: response.bot_token, ilinkBotId: response.ilink_bot_id, ilinkUserId: response.ilink_user_id }],
      };
  }
}

function terminal(state: Exclude<PairingReducerState, { phase: "terminal" }>, sseEvent: Extract<PairingEvent, { type: "failed" }>): PairingReducerResult {
  return { state: { phase: "terminal", startedAt: state.startedAt, expiresAt: state.expiresAt }, effects: [], sseEvent };
}
