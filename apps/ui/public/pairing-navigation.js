/** Build the pairing page URL from the stable stream Location returned by
 * create/re-pair. `Client.pairing_session_id` is only a live-health field and
 * can already be null when an upstream attempt terminates immediately. */
export function pairingPageUrl(clientId, streamLocation, livePairingSessionId, origin) {
  let pairingSessionId = livePairingSessionId;
  if (streamLocation) {
    try {
      pairingSessionId = new URL(streamLocation, origin).searchParams.get("pairing_session_id") || pairingSessionId;
    } catch {
      // The server response is same-origin; retain the legacy body fallback
      // if an intermediary supplies a malformed Location header.
    }
  }
  if (!pairingSessionId) throw new Error("Pairing started, but its session identifier was missing.");
  return `/?pairing_client_id=${encodeURIComponent(clientId)}&pairing_session_id=${encodeURIComponent(pairingSessionId)}`;
}
