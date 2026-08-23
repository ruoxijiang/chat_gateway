/** T5.2 thin driver for the pure pairing reducer. Its storage and credential
 * callbacks are supplied by the owning ClientSessionDO; raw bot tokens never
 * reach a persistence callback without first passing through encryptToken. */
import type { PairingSession } from "@chat-gateway/contracts/adapter";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import type { PairingEvent } from "@chat-gateway/contracts/pairing-events";
import { SafeLogger } from "@chat-gateway/core/redact";
import { pairingReducer, type PairingEffect, type PairingReducerEvent, type PairingReducerState } from "./pairing-reducer.js";

export interface PairingDriverStore {
  save(state: PairingReducerState): Promise<void>;
  clear(): Promise<void>;
  setAlarm(at: number): Promise<void>;
  clearAlarm(): Promise<void>;
}

export interface ConfirmedPairingPersistence {
  /** Returns an encrypted blob. The driver never writes the bot token itself. */
  encryptToken(token: string): Promise<{ blob: Uint8Array; keyId: string }>;
  saveConfirmed(input: { encryptedToken: Uint8Array; keyId: string; ilinkBotId: string; ownerIlinkUserId: string; allowFrom: string[] }): Promise<void>;
}

export interface WechatPairingSessionOptions {
  clientId: string;
  transport: IlinkTransport;
  store: PairingDriverStore;
  confirmedPersistence: ConfirmedPairingPersistence;
  now?: () => number;
}

class AsyncEventQueue implements AsyncIterable<PairingEvent> {
  private values: PairingEvent[] = [];
  private waiter: ((result: IteratorResult<PairingEvent>) => void) | undefined;
  private closed = false;
  push(value: PairingEvent): void {
    if (this.closed) return;
    const waiter = this.waiter;
    this.waiter = undefined;
    if (waiter) waiter({ value, done: false }); else this.values.push(value);
  }
  close(): void {
    this.closed = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = undefined;
  }
  async *[Symbol.asyncIterator](): AsyncIterator<PairingEvent> {
    for (;;) {
      const queued = this.values.shift();
      if (queued) { yield queued; continue; }
      if (this.closed) return;
      const next = await new Promise<IteratorResult<PairingEvent>>((resolve) => { this.waiter = resolve; });
      if (next.done) return;
      yield next.value;
    }
  }
}

export class WechatPairingSession implements PairingSession {
  readonly id = crypto.randomUUID();
  readonly events: AsyncIterable<PairingEvent>;
  private readonly queue = new AsyncEventQueue();
  private state: PairingReducerState | undefined;
  private readonly now: () => number;
  private aborted = false;
  /** Decision 0005 requires production detection on first observation of
   * each unvalidated state in a pairing attempt, not repeated log noise. */
  private readonly observedUnvalidatedStates = new Set<"need_verifycode" | "scaned_but_redirect">();

  constructor(private readonly options: WechatPairingSessionOptions) {
    this.now = options.now ?? Date.now;
    this.events = this.queue;
    void this.dispatch({ type: "start", now: this.now() });
  }

  async submitVerifyCode(code: string): Promise<void> {
    if (this.aborted) throw new Error("pairing session has been aborted");
    await this.dispatch({ type: "verify_code_submitted", now: this.now(), code });
  }

  async abort(): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    await this.cleanupStore();
    this.queue.close();
  }

  async onAlarm(): Promise<void> {
    if (this.aborted || !this.state) return;
    await this.dispatch({ type: "ttl_expired", now: this.now() });
  }

  private async dispatch(event: PairingReducerEvent): Promise<void> {
    if (this.aborted) return;
    let result;
    try {
      result = pairingReducer(this.state, event);
    } catch (error) {
      if (event.type === "verify_code_submitted") throw error;
      result = pairingReducer(this.state, { type: "transport_failed", now: this.now() });
    }
    this.state = result.state;
    try {
      await this.options.store.save(result.state);
      if (result.state.phase === "terminal") await this.options.store.clearAlarm();
      else await this.options.store.setAlarm(result.state.expiresAt);
    } catch {
      await this.failStorage();
      return;
    }
    // Credential persistence and production-detection logs must complete
    // before an SSE terminal event is observable. Network follow-ups run
    // afterwards, so the current state event is never overtaken by the
    // next poll's state event.
    for (const effect of result.effects) {
      if (effect.type === "persist_confirmed" || effect.type === "unvalidated_protocol_state_observed") {
        try {
          await this.execute(effect);
        } catch {
          // A persistence failure must never expose a successful pairing:
          // turn it into the normal terminal error event after leaving the
          // previous credential state untouched.
          await this.dispatch({ type: "transport_failed", now: this.now() });
          return;
        }
      }
    }
    if (result.sseEvent) {
      if (result.state.phase === "terminal") {
        try {
          await this.options.store.clear();
        } catch {
          await this.failStorage();
          return;
        }
        this.queue.push(result.sseEvent);
        this.queue.close();
      } else {
        this.queue.push(result.sseEvent);
      }
    }
    for (const effect of result.effects) {
      if (effect.type === "issue_qrcode" || effect.type === "poll_qrcode") {
        try {
          await this.execute(effect);
        } catch (error) {
          // The browser receives the safe `network_error` union member, while
          // operators retain the redacted upstream failure and effect stage
          // needed to distinguish QR issuance from status polling failures.
          SafeLogger.warn("wechat_pairing_effect_failed", {
            client_id: this.options.clientId,
            effect: effect.type,
            detail: error,
          });
          await this.dispatch({ type: "transport_failed", now: this.now() });
          return;
        }
      }
    }
  }

  private async cleanupStore(): Promise<void> {
    try { await this.options.store.clear(); } catch { /* best effort */ }
    try { await this.options.store.clearAlarm(); } catch { /* best effort */ }
  }

  /** Storage failure makes this session unrecoverable in this incarnation.
   * Close it deterministically and attempt to remove any previous alarm; a
   * later DO incarnation can start a fresh pairing attempt. */
  private async failStorage(): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    await this.cleanupStore();
    this.queue.push({ type: "failed", reason: "network_error" });
    this.queue.close();
  }

  private async execute(effect: PairingEffect): Promise<void> {
    switch (effect.type) {
      case "issue_qrcode": {
        const qr = await this.options.transport.getBotQrcode(3);
        await this.dispatch({ type: "qrcode_issued", now: this.now(), qrcode: qr.qrcode, qrcodeUrl: qr.qrcode_img_content });
        return;
      }
      case "poll_qrcode": {
        const response = await this.options.transport.getQrcodeStatus(effect.qrcode, effect.verifyCode);
        await this.dispatch({ type: "qrcode_status", now: this.now(), response });
        return;
      }
      case "unvalidated_protocol_state_observed":
        if (this.observedUnvalidatedStates.has(effect.state)) return;
        this.observedUnvalidatedStates.add(effect.state);
        SafeLogger.warn("unvalidated_protocol_state_observed", { client_id: this.options.clientId, state: effect.state });
        return;
      case "persist_confirmed": {
        const encrypted = await this.options.confirmedPersistence.encryptToken(effect.botToken);
        await this.options.confirmedPersistence.saveConfirmed({
          encryptedToken: encrypted.blob,
          keyId: encrypted.keyId,
          ilinkBotId: effect.ilinkBotId,
          ownerIlinkUserId: effect.ilinkUserId,
          allowFrom: [effect.ilinkUserId],
        });
        await this.dispatch({ type: "confirmed_persisted", now: this.now() });
        return;
      }
    }
  }
}
