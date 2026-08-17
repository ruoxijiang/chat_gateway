/**
 * Chat Gateway — C1.5 webhook HMAC scheme, exercised through a reference
 * verifier.
 *
 * Not required by C1.5's "Done when" (that names the queue envelopes only —
 * see wire.queue-sufficiency.test.ts). It is here because the signature
 * scheme is the one part of this contract a reviewer cannot check by
 * reading: "HMAC-SHA256 over body+timestamp" is under-specified until
 * something actually signs and verifies a byte string, and the two
 * obligations that are silently omissible (timestamp tolerance, and
 * verifying the RAW body rather than a re-serialisation) only show up when
 * a verifier exists to omit them.
 *
 * The verifier below is written the way a *subscriber* would write it, from
 * the contract alone — deliberately not sharing a helper with the signer
 * beyond `buildWebhookSigningPayload`, or it would prove nothing.
 */

import { describe, it, expect } from "vitest";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import {
  WEBHOOK_HEADERS,
  WEBHOOK_NOTIFICATION_POLICY,
  WEBHOOK_SIGNATURE_ALGORITHM,
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
  WIRE_VERSION,
  buildWebhookSigningPayload,
  formatWebhookSignatureHeader,
  parseWebhookSignatureHeader,
  type ClientNeedsReauthWebhook,
  type MessageReceivedWebhook,
} from "./wire.js";

const SECRET = "whsec_test_9c1f4e2a"; // webhook_subscriptions.secret (C1.1)

function sign(rawBody: string, timestampSeconds: number): Record<string, string> {
  const digest = createHmac("sha256", SECRET)
    .update(buildWebhookSigningPayload(timestampSeconds, rawBody))
    .digest("hex");
  return {
    [WEBHOOK_HEADERS.signature]: formatWebhookSignatureHeader(digest),
    [WEBHOOK_HEADERS.timestamp]: String(timestampSeconds),
  };
}

type VerifyOutcome =
  | { ok: true }
  | { ok: false; reason: "missing_header" | "stale_timestamp" | "bad_signature" };

/** A subscriber-side verifier written from wire.ts's stated obligations. */
function verify(
  rawBody: string,
  headers: Record<string, string>,
  nowSeconds: number,
): VerifyOutcome {
  const signatureHeader = headers[WEBHOOK_HEADERS.signature];
  const timestampHeader = headers[WEBHOOK_HEADERS.timestamp];
  if (!signatureHeader || !timestampHeader) return { ok: false, reason: "missing_header" };

  const timestamp = Number(timestampHeader);
  if (Math.abs(nowSeconds - timestamp) > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS) {
    return { ok: false, reason: "stale_timestamp" };
  }

  const provided = parseWebhookSignatureHeader(signatureHeader);
  if (!provided) return { ok: false, reason: "missing_header" };

  const expected = createHmac("sha256", SECRET)
    .update(buildWebhookSigningPayload(timestamp, rawBody))
    .digest("hex");
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true };
}

const messageReceived: MessageReceivedWebhook = {
  v: WIRE_VERSION,
  deliveryId: "whd-0001",
  attempt: 1,
  event: "message.received",
  createdAt: 1_760_000_000_000,
  userId: "user-0001",
  subscriptionId: "whs-0001",
  data: {
    clientId: "client-0001",
    platform: "wechat",
    conversationId: "conv-1",
    conversationExternalId: "wx-conv-1",
    conversationType: "direct",
    messageId: "msg-1",
    messageExternalId: "wx-msg-1",
    fromContactExternalId: "wx-user-1",
    contentType: "text",
    sentAt: 1_760_000_000_000,
  },
};

const needsReauth: ClientNeedsReauthWebhook = {
  v: WIRE_VERSION,
  deliveryId: "whd-0002",
  attempt: 1,
  event: "client.needs_reauth",
  createdAt: 1_760_000_000_000,
  userId: "user-0001",
  subscriptionId: "whs-0001",
  data: {
    clientId: "client-0001",
    platform: "wechat",
    status: "needs_reauth",
    since: 1_760_000_000_000,
    lastErrorCode: "-14",
    reauthCooldownUntil: 1_760_000_000_000 + 3_600_000,
    reauthUrl: "https://gateway.example.test/clients/client-0001/repair",
    notificationPolicy: WEBHOOK_NOTIFICATION_POLICY,
  },
};

describe("C1.5 — webhook HMAC signature scheme", () => {
  const now = Math.floor(1_760_000_000_000 / 1000);

  it("a reference verifier accepts a correctly signed delivery", () => {
    for (const payload of [messageReceived, needsReauth]) {
      const rawBody = JSON.stringify(payload);
      expect(verify(rawBody, sign(rawBody, now), now)).toEqual({ ok: true });
    }
  });

  it("rejects a tampered body", () => {
    const rawBody = JSON.stringify(messageReceived);
    const headers = sign(rawBody, now);
    const tampered = rawBody.replace("client-0001", "client-0002");
    expect(verify(tampered, headers, now)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("rejects a replay outside the timestamp tolerance even though the signature is valid", () => {
    const rawBody = JSON.stringify(messageReceived);
    const captured = sign(rawBody, now);
    const later = now + WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS + 1;
    // Signature still verifies against the captured timestamp — the ONLY
    // thing stopping an indefinite replay is the tolerance check, which is
    // why signing timestamp+body rather than body alone is load-bearing.
    expect(verify(rawBody, captured, later)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    expect(verify(rawBody, captured, now + 60)).toEqual({ ok: true });
  });

  it("re-serialising the parsed body instead of verifying raw bytes breaks verification", () => {
    // The concrete failure wire.ts warns about: a subscriber that verifies
    // `JSON.stringify(JSON.parse(body))` is verifying a different byte
    // string whenever key order or number/unicode formatting differs.
    const rawBody = `{"v":1,"deliveryId":"whd-0003","attempt":1,"event":"message.received","createdAt":1760000000000,"userId":"user-0001","subscriptionId":"whs-0001","data":{"clientId":"client-0001","platform":"wechat","conversationId":"conv-1","conversationExternalId":"wx-conv-1","conversationType":"direct","messageId":"msg-1","fromContactExternalId":"wx-user-1","contentType":"text","sentAt":1.76e12}}`;
    const headers = sign(rawBody, now);
    expect(verify(rawBody, headers, now)).toEqual({ ok: true });
    const reserialised = JSON.stringify(JSON.parse(rawBody));
    expect(reserialised).not.toBe(rawBody); // 1.76e12 → 1760000000000
    expect(verify(reserialised, headers, now)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
  });

  it("the signature header is scheme-prefixed and tolerates a future multi-scheme rollout", () => {
    const rawBody = JSON.stringify(messageReceived);
    const headers = sign(rawBody, now);
    const v1 = parseWebhookSignatureHeader(headers[WEBHOOK_HEADERS.signature]!)!;
    expect(headers[WEBHOOK_HEADERS.signature]).toBe(`v1=${v1}`);
    // A future signer emitting both schemes must not break today's verifier.
    const multi = `v1=${v1},v2=deadbeef`;
    expect(parseWebhookSignatureHeader(multi)).toBe(v1);
    expect(verify(rawBody, { ...headers, [WEBHOOK_HEADERS.signature]: multi }, now)).toEqual(
      { ok: true },
    );
    expect(WEBHOOK_SIGNATURE_ALGORITHM).toBe("HMAC-SHA256");
  });

  it("message.received carries no message body (§12 audit rationale)", () => {
    const serialised = JSON.stringify(messageReceived);
    expect(serialised).not.toContain("body");
    // The subscriber gets identity + metadata and fetches content through
    // the audited REST path instead.
    expect(messageReceived.data.messageExternalId).toBeDefined();
  });

  it("client.needs_reauth records OQ-B's resolution on the event itself", () => {
    expect(needsReauth.data.notificationPolicy).toBe("webhook-only-no-gateway-email");
    expect(needsReauth.data.reauthCooldownUntil).toBe(
      needsReauth.data.since + 3_600_000,
    );
  });
});
