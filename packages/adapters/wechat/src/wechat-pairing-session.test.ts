import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { SafeLogger } from "@chat-gateway/core/redact";
import type { PairingReducerState } from "./pairing-reducer.js";
import { WechatPairingSession, type ConfirmedPairingPersistence, type PairingDriverStore } from "./wechat-pairing-session.js";

function fixtureTransport(statuses: Array<Record<string, unknown>>): IlinkTransport {
  return {
    getBotQrcode: vi.fn().mockResolvedValue({ qrcode: "q".repeat(32), qrcode_img_content: "https://liteapp.weixin.qq.com/q/one" }),
    getQrcodeStatus: vi.fn().mockImplementation(async () => statuses.shift()),
  } as unknown as IlinkTransport;
}

function fixtureStore(): PairingDriverStore & { saved: PairingReducerState[]; alarms: number[]; cleared: number; clearedAlarms: number } {
  return {
    saved: [], alarms: [], cleared: 0, clearedAlarms: 0,
    async save(state) { this.saved.push(state); },
    async clear() { this.cleared += 1; },
    async setAlarm(at) { this.alarms.push(at); },
    async clearAlarm() { this.clearedAlarms += 1; },
  };
}

describe("WechatPairingSession", () => {
  it("persists each transition, logs unvalidated verification, and stores only an encrypted owner credential", async () => {
    const store = fixtureStore();
    const persistence: ConfirmedPairingPersistence = {
      encryptToken: vi.fn().mockResolvedValue({ blob: new Uint8Array([1, 2, 3]), keyId: "v1" }),
      saveConfirmed: vi.fn().mockResolvedValue(undefined),
    };
    const logger = vi.spyOn(SafeLogger, "warn").mockImplementation(() => undefined);
    const session = new WechatPairingSession({
      clientId: "client-1",
      transport: fixtureTransport([
        { ret: 0, status: "need_verifycode" },
        { ret: 0, status: "confirmed", bot_token: "never-persist-plaintext", ilink_bot_id: "bot-1", ilink_user_id: "owner-1" },
      ]),
      store,
      confirmedPersistence: persistence,
      now: () => 1_700_000_000_000,
    });
    const iterator = session.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "qr_issued" });
    expect((await iterator.next()).value).toEqual({ type: "verify_code_required", attempt: 1 });
    expect(logger).toHaveBeenCalledWith("unvalidated_protocol_state_observed", { client_id: "client-1", state: "need_verifycode" });

    await session.submitVerifyCode("123456");
    expect((await iterator.next()).value).toEqual({ type: "confirmed" });
    expect(persistence.saveConfirmed).toHaveBeenCalledWith({
      encryptedToken: new Uint8Array([1, 2, 3]), keyId: "v1", ilinkBotId: "bot-1", ownerIlinkUserId: "owner-1", allowFrom: ["owner-1"],
    });
    expect(store.saved.map((state) => state.phase)).toEqual(["issuing", "polling", "awaiting_verify_code", "polling", "persisting_confirmation", "terminal"]);
    expect(store.cleared).toBe(1);
    expect(store.clearedAlarms).toBe(1);
    logger.mockRestore();
  });

  it("logs an unvalidated state once even when a rejected code returns to the same prompt", async () => {
    const logger = vi.spyOn(SafeLogger, "warn").mockImplementation(() => undefined);
    const session = new WechatPairingSession({
      clientId: "client-1",
      transport: fixtureTransport([
        { ret: 0, status: "need_verifycode" },
        { ret: 0, status: "need_verifycode" },
      ]),
      store: fixtureStore(),
      confirmedPersistence: { encryptToken: vi.fn(), saveConfirmed: vi.fn() },
      now: () => 1_700_000_000_000,
    });
    const iterator = session.events[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await session.submitVerifyCode("wrong-code");
    await iterator.next();
    expect(logger).toHaveBeenCalledTimes(1);
    logger.mockRestore();
  });

  it("expires from the DO alarm into a cleanly re-pairable state", async () => {
    const store = fixtureStore();
    const session = new WechatPairingSession({
      clientId: "client-1",
      transport: fixtureTransport([{ ret: 0, status: "need_verifycode" }]),
      store,
      confirmedPersistence: { encryptToken: vi.fn(), saveConfirmed: vi.fn() },
      now: () => 1_700_000_000_000,
    });
    const iterator = session.events[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await session.onAlarm();
    expect((await iterator.next()).value).toEqual({ type: "failed", reason: "timeout" });
    expect(store.cleared).toBe(1);
    expect(store.clearedAlarms).toBe(1);
  });

  it("fails cleanly instead of emitting confirmed when encrypted credential persistence fails", async () => {
    const store = fixtureStore();
    const persistence: ConfirmedPairingPersistence = {
      encryptToken: vi.fn().mockRejectedValue(new Error("encryption unavailable")),
      saveConfirmed: vi.fn(),
    };
    const session = new WechatPairingSession({
      clientId: "client-1",
      transport: fixtureTransport([
        { ret: 0, status: "confirmed", bot_token: "secret", ilink_bot_id: "bot-1", ilink_user_id: "owner-1" },
      ]),
      store,
      confirmedPersistence: persistence,
      now: () => 1_700_000_000_000,
    });
    const iterator = session.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "qr_issued" });
    expect((await iterator.next()).value).toEqual({ type: "failed", reason: "network_error" });
    expect(persistence.saveConfirmed).not.toHaveBeenCalled();
    expect(store.cleared).toBe(1);
    expect(store.clearedAlarms).toBe(1);
  });

  it("maps a polling transport rejection to the terminal network-error event", async () => {
    const store = fixtureStore();
    const transport = fixtureTransport([]);
    (transport.getQrcodeStatus as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("upstream unavailable"));
    const logger = vi.spyOn(SafeLogger, "warn").mockImplementation(() => undefined);
    const session = new WechatPairingSession({
      clientId: "client-1",
      transport,
      store,
      confirmedPersistence: { encryptToken: vi.fn(), saveConfirmed: vi.fn() },
      now: () => 1_700_000_000_000,
    });
    const iterator = session.events[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ type: "qr_issued" });
    expect((await iterator.next()).value).toEqual({ type: "failed", reason: "network_error" });
    expect(store.cleared).toBe(1);
    expect(logger).toHaveBeenCalledWith("wechat_pairing_effect_failed", expect.objectContaining({ client_id: "client-1", effect: "poll_qrcode" }));
    logger.mockRestore();
  });

  it("rejects a verify code after the session has terminated", async () => {
    const session = new WechatPairingSession({
      clientId: "client-1",
      transport: fixtureTransport([
        { ret: 0, status: "confirmed", bot_token: "secret", ilink_bot_id: "bot-1", ilink_user_id: "owner-1" },
      ]),
      store: fixtureStore(),
      confirmedPersistence: {
        encryptToken: vi.fn().mockResolvedValue({ blob: new Uint8Array([1]), keyId: "v1" }),
        saveConfirmed: vi.fn(),
      },
      now: () => 1_700_000_000_000,
    });
    const iterator = session.events[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.next();
    await expect(session.submitVerifyCode("123456")).rejects.toThrow("already terminated");
  });
});
