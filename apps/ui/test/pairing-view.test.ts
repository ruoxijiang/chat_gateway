import { describe, expect, it } from "vitest";
import { pairingView } from "../public/pairing.js";

describe("T10.2 pairing UI state machine", () => {
  const cases = [
    [{ type: "qr_issued", qrcodeUrl: "https://liteapp.weixin.qq.com/q/a", expiresAt: 1 }, { title: "Scan this QR code", terminal: false }],
    [{ type: "waiting" }, { title: "Waiting for scan", terminal: false }],
    [{ type: "scanned" }, { title: "QR code scanned", terminal: false }],
    [{ type: "verify_code_required", attempt: 2 }, { title: "Enter verification code", terminal: false }],
    [{ type: "redirecting" }, { title: "Continuing pairing", terminal: false }],
    [{ type: "qr_refreshing", attempt: 1, newQrcodeUrl: "https://liteapp.weixin.qq.com/q/b" }, { title: "Refreshing QR code", terminal: false }],
    [{ type: "confirmed" }, { title: "Connected", terminal: true }],
    [{ type: "failed", reason: "already_bound" }, { title: "Already connected", terminal: true }],
    [{ type: "failed", reason: "network_error" }, { title: "Pairing failed", terminal: true }],
  ] as const;

  it.each(cases)("renders %o distinctly", (event, expected) => {
    expect(pairingView(event)).toMatchObject(expected);
  });
});
