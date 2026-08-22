// The Phase-4 REST fixture suite gets credentials through this single helper.
// Production never accepts this format: OAuthProvider's external-token
// callback also requires Vitest's per-process secret binding.
import { ALL_SCOPES, type Scope } from "@chat-gateway/contracts/auth";

declare const __CHAT_GATEWAY_TEST_AUTH_SECRET__: string;

/** `clientIds` defaults to empty — a caller must opt a client into the
 * grant explicitly, just as a genuine authorization grant does. */
export function testOAuthHeaders(
  userId: string,
  clientIds: readonly string[] = [],
  scopes?: readonly Scope[],
): HeadersInit {
  const payload = JSON.stringify({ userId, clientIds: [...clientIds], scopes: [...(scopes ?? ALL_SCOPES)] });
  const token = btoa(payload).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return { authorization: `Bearer test.${__CHAT_GATEWAY_TEST_AUTH_SECRET__}.${token}` };
}
