import { getUserDisclosureAck } from "@chat-gateway/core";

/** §12 risk 2. Bump the text version whenever the user-facing warning
 * materially changes; older acknowledgements then stop satisfying the gate. */
export const WECHAT_PAIRING_DISCLOSURE_KEY = "wechat_pairing_risk";
export const WECHAT_PAIRING_DISCLOSURE_VERSION = "2026-08-23";

export const WECHAT_PAIRING_DISCLOSURE_TEXT =
  "Pairing connects this bot to your personal WeChat identity. Automated or high-volume behavior can trigger restrictions against your personal account.";

export async function hasCurrentWechatPairingDisclosure(db: D1Database, userId: string): Promise<boolean> {
  const acknowledgement = await getUserDisclosureAck(db, userId, WECHAT_PAIRING_DISCLOSURE_KEY);
  return acknowledgement?.text_version === WECHAT_PAIRING_DISCLOSURE_VERSION;
}
