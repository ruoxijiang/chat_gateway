// Browser transport for pairing C1.5b events. Native EventSource owns
// reconnect/backoff; the server sends a fresh state snapshot on each new
// connection, so this module deliberately has no polling fallback.
export const PAIRING_EVENT_TYPES = [
  "qr_issued", "waiting", "scanned", "verify_code_required",
  "redirecting", "qr_refreshing", "confirmed", "failed",
];

export function openPairingEventStream(clientId, pairingSessionId, handlers, EventSourceImpl = EventSource) {
  const query = new URLSearchParams({ client_id: clientId, pairing_session_id: pairingSessionId });
  const stream = new EventSourceImpl(`/api/pairing-events?${query}`);
  for (const type of PAIRING_EVENT_TYPES) {
    stream.addEventListener(type, (message) => {
      try {
        handlers.onEvent(JSON.parse(message.data));
      } catch {
        handlers.onMalformedEvent();
      }
    });
  }
  // EventSource automatically reconnects. Keep rendering the current state
  // until the API/DO provides its next snapshot, rather than querying the
  // client REST endpoint and risking a stale or unauthorized poll.
  stream.onerror = () => handlers.onReconnect();
  return { close: () => stream.close() };
}
