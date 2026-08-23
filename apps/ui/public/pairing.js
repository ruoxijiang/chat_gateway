// Pure C1.5b-to-view projection. app.js owns EventSource lifecycle and DOM
// operations; this file is intentionally browser-testable without either.
export function pairingView(event) {
  switch (event.type) {
    case "qr_issued": return { title: "Scan this QR code", detail: "Open WeChat and scan to continue.", qrCodeUrl: event.qrcodeUrl, verifyCode: false, terminal: false };
    case "waiting": return { title: "Waiting for scan", detail: "The QR code is still active.", qrCodeUrl: null, verifyCode: false, terminal: false };
    case "scanned": return { title: "QR code scanned", detail: "Confirm the pairing in WeChat.", qrCodeUrl: null, verifyCode: false, terminal: false };
    case "verify_code_required": return { title: "Enter verification code", detail: `Enter the code shown in WeChat (attempt ${event.attempt}).`, qrCodeUrl: null, verifyCode: true, terminal: false };
    case "redirecting": return { title: "Continuing pairing", detail: "WeChat is completing the connection.", qrCodeUrl: null, verifyCode: false, terminal: false };
    case "qr_refreshing": return { title: "Refreshing QR code", detail: `Getting a new QR code (attempt ${event.attempt} of 3).`, qrCodeUrl: event.newQrcodeUrl, verifyCode: false, terminal: false };
    case "confirmed": return { title: "Connected", detail: "Your WeChat account is connected.", qrCodeUrl: null, verifyCode: false, terminal: true };
    case "failed": return event.reason === "already_bound"
      ? { title: "Already connected", detail: "This WeChat account is already paired.", qrCodeUrl: null, verifyCode: false, terminal: true }
      : { title: "Pairing failed", detail: "Pairing did not complete. Start a new attempt to try again.", qrCodeUrl: null, verifyCode: false, terminal: true };
  }
}
