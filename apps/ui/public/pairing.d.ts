import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";
export interface PairingView { title: string; detail: string; qrCodeUrl: string | null; verifyCode: boolean; terminal: boolean; }
export function pairingView(event: PairingEvent): PairingView;
