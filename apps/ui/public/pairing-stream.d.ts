import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";

export interface PairingEventSource {
  addEventListener(type: string, listener: (message: MessageEvent<string>) => void): void;
  onerror: (() => void) | null;
  close(): void;
}

export interface PairingEventHandlers {
  onEvent(event: PairingEvent): void;
  onMalformedEvent(): void;
  onReconnect(): void;
}

export const PAIRING_EVENT_TYPES: readonly PairingEvent["type"][];
export function openPairingEventStream(
  clientId: string,
  pairingSessionId: string,
  handlers: PairingEventHandlers,
  EventSourceImpl?: new (url: string) => PairingEventSource,
): { close(): void };
