/**
 * Chat Gateway — Pairing SSE event union (C1.5b)
 * Status: DRAFT, pending FINAL review per plan §4 / docs/contracts/README.md.
 * Implements: design-spec.md §11, §14.
 *
 * PROVISIONAL note (plan §4): this contract was designed to stay PROVISIONAL
 * until gate G1 opened and S0.2 confirmed the observed states — both
 * conditions are now met (G1 open 2026-08-17 by product-owner risk
 * acceptance, docs/decisions/0001-ilink-viability.md; S0.2 done the same
 * day, spikes/s0.2-fixture-recording/). This union is proposed FINAL as of
 * this draft, not still-provisional busywork — see the per-event
 * provenance notes below for exactly which states were observed live vs.
 * transcribed from design-spec §14 and never reproduced.
 *
 * This is the event stream the client Durable Object exposes over SSE
 * (GET /v1/clients/{id}/pairing/events, C1.2) and the UI's pairing
 * state-machine consumes (design-spec §11, T10.2).
 */

/**
 * A QR code has been issued and is awaiting a scan. `qrcodeUrl` is the
 * WeChat-openable link — S0.2 confirmed the real service returns a
 * `liteapp.weixin.qq.com` URL here (not a base64 image), directly openable
 * on the phone that will scan it. `expiresAt` lets the UI show a countdown;
 * the underlying QR has a real, observed expiry (S0.2) though the plan
 * notes the exact window was not precisely measured — treat this as
 * best-effort UI, not a hard client-side timer the DO also trusts.
 */
export interface PairingEventQrIssued {
  type: "qr_issued";
  qrcodeUrl: string;
  expiresAt: number; // epoch ms, best-effort estimate — see note above
}

/** No status change yet. Emitted on each unproductive long-poll cycle so the UI can show liveness (e.g. a subtle "still waiting" pulse) without the stream going silent. Observed live, S0.2. */
export interface PairingEventWaiting {
  type: "waiting";
}

/** The QR was scanned but not yet confirmed in the WeChat app. Observed live, S0.2. */
export interface PairingEventScanned {
  type: "scanned";
}

/**
 * The user must be shown a verification code prompt: WeChat displayed a
 * code in the app, and the human must type it back. This is a genuine
 * BLOCKING step in the pairing sequence — the DO holds the long-poll open
 * (re-submitting the same qrcode with `verify_code` attached, per §14) until
 * `PairingSession.submitVerifyCode()` is called. `attempt` counts prior
 * failed submissions for this same session (see `verify_code_blocked`
 * folded into `failed` below).
 *
 * PROVENANCE: **not observed by S0.2** — normal pairing never triggered
 * this state. Transcribed from design-spec §14 / the reference client's
 * `login-qr.ts`, not from live traffic. Mark any adapter code path for
 * this event `@unvalidated` per plan §3.3 until a real occurrence is
 * captured (e.g. by a future S0.2-style session that deliberately
 * triggers it, or opportunistically during real Phase 5 operation).
 */
export interface PairingEventVerifyCodeRequired {
  type: "verify_code_required";
  attempt: number; // 1-based
}

/**
 * A silent host/IDC redirect occurred mid-poll (§14 `scaned_but_redirect`).
 * No UI change is required — this event exists so the DO's internal base
 * URL switch is observable/loggable, not so the UI renders anything
 * different. PROVENANCE: **not observed by S0.2** (normal pairing on this
 * account never redirected) — transcribed from §14, `@unvalidated`.
 */
export interface PairingEventRedirecting {
  type: "redirecting";
}

/**
 * The QR expired unscanned and is being replaced. `attempt` is 1-based and
 * capped at 3 (design-spec §11 / the reference client's own
 * `MAX_QR_REFRESH_COUNT`) — a 4th expiry transitions to `failed`, not
 * another `qr_refreshing`. **Observed live by S0.2** (a deliberately
 * unscanned QR was left to expire and re-polled; see
 * `91-get_qrcode_status-unscanned.json`), though S0.2 only exercised
 * attempt 1 of the ladder — attempts 2–3 are transcribed from the
 * reference client's refresh-count constant, not independently observed.
 */
export interface PairingEventQrRefreshing {
  type: "qr_refreshing";
  attempt: 1 | 2 | 3;
  newQrcodeUrl: string;
}

/**
 * Pairing succeeded. This is the terminal success event — the DO closes
 * the SSE stream after emitting it. Does not carry the bot_token or any
 * other credential (design-spec §12: never return credentials through the
 * API in any form) — the UI's next action is a plain client-status poll,
 * which returns only `ClientStatus`, never `EncryptedBlob`. **Observed
 * live by S0.2** (real QR scan → confirmed, twice).
 */
export interface PairingEventConfirmed {
  type: "confirmed";
}

/**
 * Terminal failure. Folds together every way pairing can end badly, so the
 * UI has exactly one failure branch to render rather than one per cause:
 *   - `expired_max_retries` — 3 unscanned expiries (see qr_refreshing).
 *   - `verify_code_blocked` — too many wrong verify-code submissions
 *     (§14's `verify_code_blocked` status). @unvalidated, same as
 *     verify_code_required — not observed by S0.2.
 *   - `already_bound` — §14's `binded_redirect`: this WeChat account/bot
 *     pairing already exists. NOT actually a failure server-side (the
 *     reference client treats it as "already done" and keeps existing
 *     credentials) — surfaced here as `failed` from the *new pairing
 *     attempt's* point of view only; the DO's underlying client is fine.
 *     The UI must render this distinctly from a real failure (e.g. "you're
 *     already connected" not "something went wrong"). @unvalidated.
 *   - `timeout` — the overall pairing TTL (design-spec §11: 5 minutes)
 *     elapsed without confirmation, independent of the QR-level expiry
 *     ladder above.
 *   - `network_error` — the DO's transport to ilinkai.weixin.qq.com failed
 *     outright (not a protocol-level failure).
 */
export interface PairingEventFailed {
  type: "failed";
  reason:
    | "expired_max_retries"
    | "verify_code_blocked"
    | "already_bound"
    | "timeout"
    | "network_error";
}

export type PairingEvent =
  | PairingEventQrIssued
  | PairingEventWaiting
  | PairingEventScanned
  | PairingEventVerifyCodeRequired
  | PairingEventRedirecting
  | PairingEventQrRefreshing
  | PairingEventConfirmed
  | PairingEventFailed;

/**
 * Reconnect/resume semantics (design-spec §11's SSE requirement).
 *
 * The SSE stream has no server-side event ID / Last-Event-ID resume model
 * — pairing is a short-lived (≤5 min), single-attempt-at-a-time flow per
 * client, not a durable event log. On client-side reconnect (e.g. a mobile
 * browser backgrounding and resuming), the UI does NOT resume a byte
 * offset; it re-subscribes to GET /v1/clients/{id}/pairing/events with the
 * `pairing_session_id` returned by create/re-pair, and the
 * DO replays the **current state only** as a single event (whichever of
 * the above best describes where the pairing session currently is — most
 * commonly `waiting` or `qr_issued` with a fresh `expiresAt`), not the full
 * history. This is a deliberate simplification: pairing state is small and
 * cheap to re-derive, so a resume protocol would add complexity for no
 * real benefit at this scale.
 *
 * Close conditions: the DO closes the SSE connection after emitting
 * `confirmed` or `failed` (both terminal), or after the pairing TTL elapses
 * server-side regardless of client activity (design-spec §4.2: an
 * indefinitely-held SSE response bills wall-clock and disqualifies
 * hibernation — this is not just a UX choice, it's a cost control, per
 * S0.3's confirmed measurement that a 5-minute SSE hold bills in full).
 */
export const PAIRING_SSE_RESUME_SEMANTICS =
  "state-snapshot-on-reconnect, no byte-offset resume" as const;
