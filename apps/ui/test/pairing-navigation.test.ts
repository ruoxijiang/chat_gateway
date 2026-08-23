import { describe, expect, it } from "vitest";
import { pairingPageUrl } from "../public/pairing-navigation.js";

describe("pairing start navigation", () => {
  it("uses the Location pairing session when an immediate terminal result cleared live health", () => {
    expect(pairingPageUrl(
      "client/a",
      "/v1/clients/client%2Fa/pairing/events?pairing_session_id=stable-session",
      null,
      "https://chat-gateway-ui.example.test",
    )).toBe("/?pairing_client_id=client%2Fa&pairing_session_id=stable-session");
  });

  it("uses the live response field for an older server without Location", () => {
    expect(pairingPageUrl("client/a", null, "live-session", "https://chat-gateway-ui.example.test"))
      .toBe("/?pairing_client_id=client%2Fa&pairing_session_id=live-session");
  });
});
