// T5.1 "Tests first": replaying the S0.2 corpus asserts requests are
// byte-equivalent except for a documented exclusion list. See
// test-fixtures.ts's assertByteEquivalent/assertUrlEquivalent doc comments
// for the exact exclusion set and reasoning.
import { describe, expect, it } from "vitest";
import { IlinkTransport } from "./ilink-transport.js";
import { assertByteEquivalent, assertUrlEquivalent, loadFixture, scriptedFetch } from "./test-fixtures.js";

// Matches S0.2's own recording scripts exactly (pair.mjs/messaging.mjs) —
// the corpus was recorded under the real "bot" app-id.
const APP_ID = "bot";
const EXCLUDE_HEADERS = new Set(["X-WECHAT-UIN"]);
const EXCLUDE_BODY_KEYS = new Set(["base_info"]);

function bodyOf(init: RequestInit | undefined): unknown {
  return init?.body ? JSON.parse(init.body as string) : undefined;
}

describe("fixture replay: get_bot_qrcode", () => {
  it("matches fixtures/ilink/01-get_bot_qrcode.json byte-for-byte (modulo the exclusion list)", async () => {
    const fixture = loadFixture("01-get_bot_qrcode.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: fixture.response.body }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    const result = await transport.getBotQrcode(3);

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.init?.method).toBe(fixture.request.method);
    expect(assertUrlEquivalent(fixture.request.url, String(call.input), new Set())).toEqual([]);
    expect(assertByteEquivalent("headers", fixture.request.headers, call.init?.headers, EXCLUDE_HEADERS)).toEqual([]);
    expect(assertByteEquivalent("body", fixture.request.body, bodyOf(call.init), EXCLUDE_BODY_KEYS)).toEqual([]);
    // get_bot_qrcode precedes having a bot_token — Authorization must be
    // absent entirely, not just excluded from comparison (§14's common
    // headers table: "omitted for the QR-issuance call").
    expect(Object.keys(call.init?.headers as Record<string, string>)).not.toContain("Authorization");
    expect(result).toEqual(fixture.response.body);
  });
});

describe("fixture replay: get_qrcode_status", () => {
  const TEST_QRCODE = "q".repeat(32); // fixture's redacted qrcode is len32

  it("matches fixtures/ilink/01-get_qrcode_status-1786973539755.json (status: wait)", async () => {
    const fixture = loadFixture("01-get_qrcode_status-1786973539755.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: fixture.response.body }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    const result = await transport.getQrcodeStatus(TEST_QRCODE);

    const call = calls[0]!;
    expect(call.init?.method).toBe(fixture.request.method);
    expect(assertUrlEquivalent(fixture.request.url, String(call.input), new Set())).toEqual([]);
    expect(assertByteEquivalent("headers", fixture.request.headers, call.init?.headers, new Set())).toEqual([]);
    expect(call.init?.body).toBeUndefined();
    expect(result.status).toBe("wait");
  });

  it("matches fixtures/ilink/91-get_qrcode_status-unscanned.json (status: expired)", async () => {
    const fixture = loadFixture("91-get_qrcode_status-unscanned.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: fixture.response.body }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    const result = await transport.getQrcodeStatus(TEST_QRCODE);

    expect(assertByteEquivalent("headers", fixture.request.headers, calls[0]?.init?.headers, new Set())).toEqual([]);
    expect(result.status).toBe("expired");
  });

  it("matches fixtures/ilink/01-get_qrcode_status-1786973615718.json (status: confirmed) and adopts bot_token", async () => {
    const fixture = loadFixture("01-get_qrcode_status-1786973615718.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: fixture.response.body }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    const result = await transport.getQrcodeStatus(TEST_QRCODE);

    expect(assertByteEquivalent("headers", fixture.request.headers, calls[0]?.init?.headers, new Set())).toEqual([]);
    expect(result.status).toBe("confirmed");
    // The fixture's own bot_token is a real (redacted) secret — this
    // transport must have adopted it as its own credential state.
    expect(transport.getCredentialsState().botToken).toBe((fixture.response.body as { bot_token: string }).bot_token);
  });

  it("appends verify_code to the query string when supplied (need_verifycode resubmission — @unvalidated: no S0.2 fixture recorded a verify_code resubmission)", async () => {
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: { ret: 0, status: "wait" } }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await transport.getQrcodeStatus(TEST_QRCODE, "123456");

    const url = new URL(String(calls[0]!.input));
    expect(url.searchParams.get("qrcode")).toBe(TEST_QRCODE);
    expect(url.searchParams.get("verify_code")).toBe("123456");
  });
});

describe("fixture replay: getupdates", () => {
  it("matches fixtures/ilink/11-getupdates-1786973765116.json byte-for-byte", async () => {
    const fixture = loadFixture("11-getupdates-1786973765116.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: fixture.response.body }]);
    const transport = new IlinkTransport({
      appId: APP_ID,
      fetchImpl,
      initialBotToken: "test-bot-token-for-replay",
    });

    const result = await transport.getUpdates("");

    const call = calls[0]!;
    expect(assertByteEquivalent("headers", fixture.request.headers, call.init?.headers, EXCLUDE_HEADERS)).toEqual([]);
    expect(assertByteEquivalent("body", fixture.request.body, bodyOf(call.init), EXCLUDE_BODY_KEYS)).toEqual([]);
    expect(result).toEqual(fixture.response.body);
  });
});

describe("fixture replay: sendmessage", () => {
  // fixtures/ilink/11-sendmessage-text-1786973774811.json is deliberately
  // NOT replayed here: its request body is the pre-correction minimal
  // envelope (to_user_id/context_token/item_list only) — design-spec §14's
  // "Correction from an earlier draft (S0.2, 2026-08-17)" note documents
  // this exact shape as the one that returns HTTP 200 and silently never
  // renders client-side. Replaying it as a "golden" fixture would assert
  // this transport reproduces a known-broken request. The FILE fixture
  // below is the corpus's only recording of the corrected
  // (from_user_id/client_id/message_type/message_state all present)
  // envelope succeeding live, so it is the one used to verify
  // IlinkTransport.sendMessage's envelope-wrapping logic.
  it("matches fixtures/ilink/13-sendmessage-file-1786974643019.json byte-for-byte (the corrected envelope)", async () => {
    const fixture = loadFixture("13-sendmessage-file-1786974643019.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: fixture.response.body }]);
    const transport = new IlinkTransport({
      appId: APP_ID,
      fetchImpl,
      initialBotToken: "test-bot-token-for-replay",
    });

    const fixtureMsg = (fixture.request.body as { msg: Record<string, unknown> }).msg;
    const result = await transport.sendMessage({
      from_user_id: "",
      to_user_id: "u".repeat(38),
      client_id: fixtureMsg.client_id as string,
      message_type: 2,
      message_state: 2,
      context_token: "c".repeat(136),
      item_list: [
        {
          type: 4,
          file_item: {
            media: { encrypt_query_param: "e".repeat(352), aes_key: "a".repeat(44), encrypt_type: 1 },
            file_name: "s02-spike-test.txt",
            len: "47",
          },
        },
      ],
    });

    const call = calls[0]!;
    expect(assertByteEquivalent("headers", fixture.request.headers, call.init?.headers, EXCLUDE_HEADERS)).toEqual([]);
    expect(assertByteEquivalent("body", fixture.request.body, bodyOf(call.init), EXCLUDE_BODY_KEYS)).toEqual([]);
    expect(result).toEqual(fixture.response.body);
  });
});

describe("fixture replay: getuploadurl", () => {
  it("matches fixtures/ilink/11-getuploadurl-1786973791952.json byte-for-byte", async () => {
    const fixture = loadFixture("11-getuploadurl-1786973791952.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: fixture.response.body }]);
    const transport = new IlinkTransport({
      appId: APP_ID,
      fetchImpl,
      initialBotToken: "test-bot-token-for-replay",
    });

    const result = await transport.getUploadUrl({
      filekey: "s02-spike-1786973791952",
      media_type: 3,
      to_user_id: "u".repeat(38),
      rawsize: 47,
      rawfilemd5: "08f3fcdc16e64ed20e45dcc2156def32",
      filesize: 48,
      no_need_thumb: true,
      aeskey: "a".repeat(32),
    });

    const call = calls[0]!;
    expect(assertByteEquivalent("headers", fixture.request.headers, call.init?.headers, EXCLUDE_HEADERS)).toEqual([]);
    expect(assertByteEquivalent("body", fixture.request.body, bodyOf(call.init), EXCLUDE_BODY_KEYS)).toEqual([]);
    expect(result).toEqual(fixture.response.body);
  });
});

describe("fixture replay: msg/notifystart", () => {
  it("matches fixtures/ilink/11-notifystart-1786974641829.json byte-for-byte", async () => {
    const fixture = loadFixture("11-notifystart-1786974641829.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: fixture.response.body }]);
    const transport = new IlinkTransport({
      appId: APP_ID,
      fetchImpl,
      initialBotToken: "test-bot-token-for-replay",
    });

    await transport.notifyStart();

    const call = calls[0]!;
    expect(assertByteEquivalent("headers", fixture.request.headers, call.init?.headers, EXCLUDE_HEADERS)).toEqual([]);
    expect(assertByteEquivalent("body", fixture.request.body, bodyOf(call.init), EXCLUDE_BODY_KEYS)).toEqual([]);
  });
});

describe("fixture replay: CDN media upload", () => {
  it("matches fixtures/ilink/12-cdn-post-upload.json: POST, application/octet-stream, x-encrypted-param response header", async () => {
    const fixture = loadFixture("12-cdn-post-upload.json");
    const { fetchImpl, calls } = scriptedFetch([
      { status: 200, headers: { "x-encrypted-param": "e".repeat(352) } },
    ]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    const ciphertext = new Uint8Array(fixture.request.body_size as number);
    const result = await transport.uploadToCdn("https://cdn.example.test/upload", ciphertext);

    const call = calls[0]!;
    expect(call.init?.method).toBe(fixture.request.method);
    expect((call.init?.headers as Record<string, string>)["Content-Type"]).toBe(fixture.request.content_type);
    expect(call.init?.body).toBe(ciphertext);
    expect(result.encryptedQueryParam).toHaveLength(352);
  });

  it("does NOT replicate fixtures/ilink/12-cdn-put-upload.json's method (PUT) — that recording is the pre-correction failed attempt design-spec §14 documents (clean 404, no error signal)", async () => {
    const fixture = loadFixture("12-cdn-put-upload.json");
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, headers: { "x-encrypted-param": "x" } }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await transport.uploadToCdn("https://cdn.example.test/upload", new Uint8Array(1));

    expect(calls[0]?.init?.method).not.toBe(fixture.request.method);
    expect(calls[0]?.init?.method).toBe("POST");
  });
});
