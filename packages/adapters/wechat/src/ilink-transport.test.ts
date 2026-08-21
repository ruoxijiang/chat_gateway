// T5.1 "Tests first", the parts not covered by fixture-replay.test.ts:
//  - X-WECHAT-UIN differs across two consecutive calls
//  - a baseurl/redirect_host durably switches subsequent calls and
//    survives a simulated DO restart
//  - iLink-App-Id is read from injected config, never a literal
//  - the @unvalidated endpoints (no S0.2 fixture exists for these)
//  - error paths (HTTP failure, CDN upload failure shapes)
import { describe, expect, it, vi } from "vitest";
import { createIlinkTransport, IlinkTransport, type CredentialsState, type CredentialsStore } from "./ilink-transport.js";
import { scriptedFetch } from "./test-fixtures.js";

const APP_ID = "bot";

describe("X-WECHAT-UIN", () => {
  it("is regenerated per request — two consecutive calls carry different values", async () => {
    const { fetchImpl, calls } = scriptedFetch([
      { status: 200, body: { qrcode: "q", qrcode_img_content: "u" } },
      { status: 200, body: { qrcode: "q2", qrcode_img_content: "u2" } },
    ]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await transport.getBotQrcode(3);
    await transport.getBotQrcode(3);

    const uin1 = (calls[0]!.init!.headers as Record<string, string>)["X-WECHAT-UIN"];
    const uin2 = (calls[1]!.init!.headers as Record<string, string>)["X-WECHAT-UIN"];
    expect(uin1).toBeTruthy();
    expect(uin2).toBeTruthy();
    expect(uin1).not.toBe(uin2);
  });
});

describe("iLink-App-Id", () => {
  it("is whatever the caller injected at construction, never a hardcoded literal", async () => {
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: { qrcode: "q", qrcode_img_content: "u" } }]);
    const transport = new IlinkTransport({ appId: "some-other-app-id-entirely", fetchImpl });

    await transport.getBotQrcode(3);

    expect((calls[0]!.init!.headers as Record<string, string>)["iLink-App-Id"]).toBe("some-other-app-id-entirely");
  });

  it("reads the production app id from the Worker runtime binding", async () => {
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: { qrcode: "q", qrcode_img_content: "u" } }]);
    const transport = await createIlinkTransport({ ILINK_APP_ID: "configured-app-id" }, { fetchImpl });

    await transport.getBotQrcode(3);

    expect((calls[0]!.init!.headers as Record<string, string>)["iLink-App-Id"]).toBe("configured-app-id");
  });
});

describe("baseurl/bot_token persistence and simulated DO restart", () => {
  it("a confirmed pairing durably switches baseurl and adopts bot_token for subsequent calls", async () => {
    const changes: Array<{ baseUrl: string; botToken: string | undefined }> = [];
    const { fetchImpl, calls } = scriptedFetch([
      {
        status: 200,
        body: {
          ret: 0,
          status: "confirmed",
          baseurl: "https://redirected.ilinkai.weixin.qq.com",
          bot_token: "secret-token-abc",
          ilink_bot_id: "bot-1",
          ilink_user_id: "user-1",
        },
      },
      { status: 200, body: { ret: 0 } }, // the subsequent notifyStart call
    ]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl, onCredentialsChange: (s) => { changes.push(s); } });

    await transport.getQrcodeStatus("q".repeat(32));
    expect(transport.getCredentialsState()).toEqual({
      baseUrl: "https://redirected.ilinkai.weixin.qq.com",
      botToken: "secret-token-abc",
    });
    // One atomic snapshot prevents a slow first persistence write from
    // overwriting a later token-bearing snapshot.
    expect(changes).toEqual([{ baseUrl: "https://redirected.ilinkai.weixin.qq.com", botToken: "secret-token-abc" }]);

    await transport.notifyStart();
    const notifyStartUrl = new URL(String(calls[1]!.input));
    expect(notifyStartUrl.origin).toBe("https://redirected.ilinkai.weixin.qq.com");
    expect((calls[1]!.init!.headers as Record<string, string>).Authorization).toBe("Bearer secret-token-abc");
  });

  it("scaned_but_redirect switches baseurl mid-flight (@unvalidated: S0.2 never observed this status live)", async () => {
    const { fetchImpl } = scriptedFetch([
      { status: 200, body: { ret: 0, status: "scaned_but_redirect", redirect_host: "https://other-idc.example.com" } },
    ]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await transport.getQrcodeStatus("q".repeat(32));

    expect(transport.getCredentialsState().baseUrl).toBe("https://other-idc.example.com");
  });

  it("does not fire onCredentialsChange when confirmed carries the same baseurl already in use", async () => {
    const changes: Array<{ baseUrl: string; botToken: string | undefined }> = [];
    const { fetchImpl } = scriptedFetch([
      {
        status: 200,
        body: { ret: 0, status: "confirmed", baseurl: "https://ilinkai.weixin.qq.com", bot_token: "tok" },
      },
    ]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl, onCredentialsChange: (s) => { changes.push(s); } });

    await transport.getQrcodeStatus("q".repeat(32));

    // baseUrl unchanged (already the default) -> one atomic token update.
    expect(changes).toEqual([{ baseUrl: "https://ilinkai.weixin.qq.com", botToken: "tok" }]);
  });

  it("works with no onCredentialsChange callback at all (optional — a one-shot caller may omit it)", async () => {
    const { fetchImpl } = scriptedFetch([
      { status: 200, body: { ret: 0, status: "confirmed", baseurl: "https://x.example.com", bot_token: "tok" } },
    ]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await expect(transport.getQrcodeStatus("q".repeat(32))).resolves.toBeDefined();
  });

  it("keeps the old endpoint/token and retries persistence after a store failure", async () => {
    let attempts = 0;
    const { fetchImpl } = scriptedFetch([
      { status: 200, body: { ret: 0, status: "confirmed", baseurl: "https://redirected.example.com", bot_token: "tok" } },
      { status: 200, body: { ret: 0, status: "confirmed", baseurl: "https://redirected.example.com", bot_token: "tok" } },
    ]);
    const transport = new IlinkTransport({
      appId: APP_ID,
      fetchImpl,
      onCredentialsChange: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("D1 temporarily unavailable");
      },
    });

    await expect(transport.getQrcodeStatus("q".repeat(32))).rejects.toThrow("D1 temporarily unavailable");
    expect(transport.getCredentialsState()).toEqual({ baseUrl: "https://ilinkai.weixin.qq.com", botToken: undefined });
    await transport.getQrcodeStatus("q".repeat(32));

    expect(attempts).toBe(2);
    expect(transport.getCredentialsState()).toEqual({ baseUrl: "https://redirected.example.com", botToken: "tok" });
  });

  it("serializes concurrent credential updates so durable snapshots cannot complete out of order", async () => {
    const writes: string[] = [];
    let releaseFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let signalFirstWrite!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => { signalFirstWrite = resolve; });
    const { fetchImpl } = scriptedFetch([
      { status: 200, body: { ret: 0, status: "confirmed", baseurl: "https://first.example.com", bot_token: "first" } },
      { status: 200, body: { ret: 0, status: "confirmed", baseurl: "https://second.example.com", bot_token: "second" } },
    ]);
    const transport = new IlinkTransport({
      appId: APP_ID,
      fetchImpl,
      onCredentialsChange: async (state) => {
        writes.push(state.baseUrl);
        if (state.baseUrl === "https://first.example.com") {
          signalFirstWrite();
          await firstWrite;
        }
      },
    });

    const first = transport.getQrcodeStatus("q".repeat(32));
    const second = transport.getQrcodeStatus("q".repeat(32));
    await firstWriteStarted;
    expect(writes).toEqual(["https://first.example.com"]);
    releaseFirst();
    await Promise.all([first, second]);

    expect(writes).toEqual(["https://first.example.com", "https://second.example.com"]);
    expect(transport.getCredentialsState()).toEqual({ baseUrl: "https://second.example.com", botToken: "second" });
  });

  it("merges a queued confirmed token with an earlier redirect when confirmed omits baseurl", async () => {
    const writes: CredentialsState[] = [];
    let releaseRedirect!: () => void;
    const redirectWrite = new Promise<void>((resolve) => { releaseRedirect = resolve; });
    let signalRedirectWrite!: () => void;
    const redirectWriteStarted = new Promise<void>((resolve) => { signalRedirectWrite = resolve; });
    const { fetchImpl } = scriptedFetch([
      { status: 200, body: { ret: 0, status: "scaned_but_redirect", redirect_host: "https://redirect.example.com" } },
      { status: 200, body: { ret: 0, status: "confirmed", bot_token: "confirmed-token" } },
    ]);
    const transport = new IlinkTransport({
      appId: APP_ID,
      fetchImpl,
      onCredentialsChange: async (state) => {
        writes.push(state);
        if (state.baseUrl === "https://redirect.example.com" && !state.botToken) {
          signalRedirectWrite();
          await redirectWrite;
        }
      },
    });

    const redirect = transport.getQrcodeStatus("q".repeat(32));
    const confirmation = transport.getQrcodeStatus("q".repeat(32));
    await redirectWriteStarted;
    releaseRedirect();
    await Promise.all([redirect, confirmation]);

    expect(writes).toEqual([
      { baseUrl: "https://redirect.example.com", botToken: undefined },
      { baseUrl: "https://redirect.example.com", botToken: "confirmed-token" },
    ]);
    expect(transport.getCredentialsState()).toEqual({ baseUrl: "https://redirect.example.com", botToken: "confirmed-token" });
  });

  it("survives a simulated DO restart: its durable credential store is read by a fresh instance", async () => {
    class SimulatedDoCredentialStore implements CredentialsStore {
      private value: CredentialsState = { baseUrl: "https://ilinkai.weixin.qq.com", botToken: undefined };

      async load(): Promise<CredentialsState> {
        return { ...this.value };
      }

      async save(state: CredentialsState): Promise<void> {
        this.value = { ...state };
      }
    }
    const store = new SimulatedDoCredentialStore();
    const pairingRun = scriptedFetch([
      {
        status: 200,
        body: {
          ret: 0,
          status: "confirmed",
          baseurl: "https://redirected.ilinkai.weixin.qq.com",
          bot_token: "secret-token-abc",
        },
      },
    ]);
    const transportBeforeRestart = await createIlinkTransport({ ILINK_APP_ID: APP_ID }, {
      fetchImpl: pairingRun.fetchImpl,
      credentialsStore: store,
    });
    await transportBeforeRestart.getQrcodeStatus("q".repeat(32));
    expect(await store.load()).toEqual({ baseUrl: "https://redirected.ilinkai.weixin.qq.com", botToken: "secret-token-abc" });

    // "Restart": a brand new instance, as a DO reincarnation would
    // construct after reading clients.base_url/credential_blob fresh from
    // D1 — nothing carried over in memory from transportBeforeRestart.
    const afterRestart = scriptedFetch([{ status: 200, body: { ret: 0 } }]);
    const transportAfterRestart = await createIlinkTransport({ ILINK_APP_ID: APP_ID }, {
      fetchImpl: afterRestart.fetchImpl,
      credentialsStore: store,
    });

    await transportAfterRestart.notifyStart();

    const call = afterRestart.calls[0]!;
    expect(new URL(String(call.input)).origin).toBe("https://redirected.ilinkai.weixin.qq.com");
    expect((call.init!.headers as Record<string, string>).Authorization).toBe("Bearer secret-token-abc");
  });
});

describe("@unvalidated endpoints (no S0.2 fixture exists for any of these)", () => {
  it("getConfig: best-effort shape per design-spec §14's endpoint table", async () => {
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: { ret: 0, typing_ticket: "ticket-1" } }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl, initialBotToken: "tok" });

    const result = await transport.getConfig("ilink-user-1", "context-token-1");

    expect(new URL(String(calls[0]!.input)).pathname).toBe("/ilink/bot/getconfig");
    const body = JSON.parse(calls[0]!.init!.body as string);
    expect(body.ilink_user_id).toBe("ilink-user-1");
    expect(body.context_token).toBe("context-token-1");
    expect(result.typing_ticket).toBe("ticket-1");
  });

  it("sendTyping: best-effort shape per design-spec §14's endpoint table", async () => {
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: { ret: 0 } }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl, initialBotToken: "tok" });

    await transport.sendTyping("ilink-user-1", "ticket-1", 1);

    expect(new URL(String(calls[0]!.input)).pathname).toBe("/ilink/bot/sendtyping");
    const body = JSON.parse(calls[0]!.init!.body as string);
    expect(body).toMatchObject({ ilink_user_id: "ilink-user-1", typing_ticket: "ticket-1", status: 1 });
  });

  it("notifyStop: same endpoint family as the validated notifyStart, but S0.2 never called it live", async () => {
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: { ret: 0 } }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl, initialBotToken: "tok" });

    await transport.notifyStop();

    expect(new URL(String(calls[0]!.input)).pathname).toBe("/ilink/bot/msg/notifystop");
  });
});

describe("error paths", () => {
  it("a non-2xx HTTP response rejects with the endpoint name and status", async () => {
    const { fetchImpl } = scriptedFetch([{ status: 500, body: { raw: "server error" } }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl, initialBotToken: "tok" });

    await expect(transport.getUpdates("")).rejects.toThrow(/getupdates.*HTTP 500/);
  });

  it("get_bot_qrcode also rejects on a non-2xx HTTP response (its own inline fetch call, not postJson)", async () => {
    const { fetchImpl } = scriptedFetch([{ status: 503, body: {} }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await expect(transport.getBotQrcode(3)).rejects.toThrow(/HTTP 503/);
  });

  it("get_qrcode_status also rejects on a non-2xx HTTP response", async () => {
    const { fetchImpl } = scriptedFetch([{ status: 503, body: {} }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await expect(transport.getQrcodeStatus("q".repeat(32))).rejects.toThrow(/HTTP 503/);
  });

  it("CDN upload rejects on a non-2xx HTTP response (the pre-correction PUT-to-this-URL 404 shape)", async () => {
    const { fetchImpl } = scriptedFetch([{ status: 404, body: { message: "Not found", code: 404 } }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await expect(transport.uploadToCdn("https://cdn.example.test/upload", new Uint8Array(1))).rejects.toThrow(
      /HTTP 404/,
    );
  });

  it("CDN upload rejects when the response has no x-encrypted-param header", async () => {
    const { fetchImpl } = scriptedFetch([{ status: 200 }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });

    await expect(transport.uploadToCdn("https://cdn.example.test/upload", new Uint8Array(1))).rejects.toThrow(
      /x-encrypted-param/,
    );
  });
});

describe("iLink CDN download", () => {
  it("fetches encrypted media bytes and rejects an HTTP failure", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const fetchImpl = vi.fn().mockResolvedValue(new Response(bytes, { status: 200 })) as unknown as typeof fetch;
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl });
    await expect(transport.downloadFromCdn("https://cdn.example.test/download")).resolves.toEqual(bytes);
    expect(fetchImpl).toHaveBeenCalledWith("https://cdn.example.test/download");

    const failed = new IlinkTransport({ appId: APP_ID, fetchImpl: vi.fn().mockResolvedValue(new Response(null, { status: 404 })) as unknown as typeof fetch });
    await expect(failed.downloadFromCdn("https://cdn.example.test/download")).rejects.toThrow("HTTP 404");
  });
});

describe("clientVersion override", () => {
  it("defaults to S0.2's observed \"65536\" but is overridable", async () => {
    const { fetchImpl, calls } = scriptedFetch([{ status: 200, body: { qrcode: "q", qrcode_img_content: "u" } }]);
    const transport = new IlinkTransport({ appId: APP_ID, fetchImpl, clientVersion: "131072" });

    await transport.getBotQrcode(3);

    expect((calls[0]!.init!.headers as Record<string, string>)["iLink-App-ClientVersion"]).toBe("131072");
  });
});
