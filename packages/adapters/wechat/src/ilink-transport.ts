/**
 * T5.1 — the IlinkTransport network seam (C1.3 annex,
 * contracts/adapter-wechat-transport.ts). Implements: design-spec.md §14,
 * §12. This is the ONLY thing in the WeChat adapter allowed to touch the
 * network (plan §3.3) — no pairing/messaging business logic lives here,
 * that is T5.2+; this file exists purely to turn `IlinkTransport`'s method
 * calls into real HTTP requests matching S0.2's verified live corpus
 * (spikes/s0.2-fixture-recording/fixtures/ilink/) byte-for-byte, modulo
 * the documented exclusion list (X-WECHAT-UIN, SKRouteTag when unset, any
 * timestamp/nonce field).
 *
 * Deliberately constructible from nothing but plain config — no D1, no
 * DurableObjectStorage, no env binding. `fetchImpl` is injected so the L0
 * fixture-replay suite never makes a real network call, and `appId` is a
 * required constructor field (never a literal — plan §3.5's CI check,
 * test/wrangler-config.test.ts) so the caller is the one reading
 * `env.ILINK_APP_ID`, not this file. Same reasoning for `initialBaseUrl`/
 * `initialBotToken`/`onCredentialsChange`: this class has no opinion about
 * *how* `clients.base_url`/`credential_blob` get persisted, only that a
 * caller who wants to persist them gets a hook. That is also why "survives
 * a simulated DO restart" (T5.1's Tests-first line) is provable at L0: a
 * DO restart, from this class's perspective, is indistinguishable from
 * "construct a fresh instance from whatever the caller persisted last" —
 * there is no in-memory state whose loss this class needs real
 * DurableObjectStorage to demonstrate surviving.
 *
 * DEVIATION (T5.1, 2026-08-20): the original §14 text called its headers
 * common to every request and said every JSON body carried `base_info`.
 * S0.2 instead recorded a header-minimal, bodyless `get_qrcode_status` GET
 * and a `get_bot_qrcode` POST without `base_info`. The corrected §14 and
 * this transport follow those verified exceptions.
 */
import type {
  CdnUploadResult,
  GetBotQrcodeResponse,
  GetConfigResponse,
  GetQrcodeStatusResponse,
  GetUpdatesResponse,
  GetUploadUrlParams,
  GetUploadUrlResponse,
  IlinkTransport as IlinkTransportInterface,
  SendMessageResponse,
  TypingStatus,
  WeixinMessageEnvelope,
} from "@chat-gateway/contracts/adapter-wechat-transport";

import { InboundMediaTooLargeError } from "@chat-gateway/contracts/adapter-wechat-transport";
import { iterableBody, mediaChunks } from "@chat-gateway/core/media";

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
// S0.2's fixtures: "iLink-App-ClientVersion": "65536" -> 0x00010000 -> 1.0.0
// (major<<16 | minor<<8 | patch). A caller with a real reason to bump this
// may override it; nothing in this project has one yet.
const DEFAULT_CLIENT_VERSION = "65536";

/** Workerd's native fetch requires the global receiver. Keep that runtime
 * detail at the transport boundary so API composition never performs a
 * platform request directly. */
export function workerdFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init);
}

export interface CredentialsState {
  baseUrl: string;
  botToken: string | undefined;
}

type CredentialsUpdate = Partial<CredentialsState>;

/** The owning DO supplies this seam around its encrypted credential storage.
 * The transport never receives a D1 binding or encryption key, which keeps
 * §12's decrypt capability out of the adapter package. */
export interface CredentialsStore {
  load(): Promise<CredentialsState>;
  save(state: CredentialsState): Promise<void>;
}

export interface IlinkRuntimeConfig {
  ILINK_APP_ID: string;
}

export interface IlinkTransportOptions {
  /** From `env.ILINK_APP_ID` — never a literal here (plan §3.5's CI check,
   *  test/wrangler-config.test.ts's scanForHardcodedAppId). */
  appId: string;
  /** Injected so tests never make a real network call — production callers
   *  pass the Worker's own global `fetch`. */
  fetchImpl: typeof fetch;
  /** Falls back to design-spec §14's documented default. Overridable from a
   *  previously-persisted `clients.base_url` (a `confirmed` pairing or a
   *  `scaned_but_redirect` may have switched it on an earlier instance). */
  initialBaseUrl?: string;
  /** From a previously-decrypted `clients.credential_blob`. Absent for a
   *  client mid-pairing (getBotQrcode/getQrcodeStatus precede having one —
   *  design-spec §14's own common-headers table: "omitted for the
   *  QR-issuance call"). */
  initialBotToken?: string;
  clientVersion?: string;
  /** Self-identification sent in every JSON POST other than QR issuance.
   * Defaults to this gateway's current identifier; injected in fixture tests
   * so `base_info` remains part of the byte-equivalence assertion. */
  baseInfo?: { channel_version: string; bot_agent: string };
  /** Persists an atomically-published credentials snapshot. The owning DO
   * encrypts `botToken` before its D1 write; this transport waits for that
   * write so a returned `confirmed` response is restart-safe. */
  onCredentialsChange?: (state: CredentialsState) => Promise<void> | void;
}

/** Production construction seam: reads the app id from the Worker binding,
 * never a transport literal. The real adapter/DO supplies a credential store
 * once T5.2 wires pairing into ClientSessionDO. */
export async function createIlinkTransport(
  runtime: IlinkRuntimeConfig,
  opts: Omit<IlinkTransportOptions, "appId" | "initialBaseUrl" | "initialBotToken" | "onCredentialsChange"> & {
    credentialsStore?: CredentialsStore;
  },
): Promise<IlinkTransport> {
  const state = opts.credentialsStore ? await opts.credentialsStore.load() : undefined;
  return new IlinkTransport({
    ...opts,
    appId: runtime.ILINK_APP_ID,
    initialBaseUrl: state?.baseUrl,
    initialBotToken: state?.botToken,
    onCredentialsChange: opts.credentialsStore ? (next) => opts.credentialsStore!.save(next) : undefined,
  });
}

function randomWechatUin(): string {
  // Reference client (S0.2's pair.mjs/messaging.mjs, matching
  // src/util/random.ts): base64 of the decimal-string representation of a
  // random uint32 — NOT base64 of the raw 4 bytes. crypto.getRandomValues
  // is a Web Standard API (no nodejs_compat needed, unlike node:crypto).
  const uint32 = crypto.getRandomValues(new Uint32Array(1))[0]!;
  return btoa(String(uint32));
}

/** Fetches iLink's response body as JSON regardless of its (always
 *  `application/octet-stream`, per every S0.2 fixture) declared
 *  content-type — the protocol never uses that header to mean what it
 *  usually means. Throws only on a genuine HTTP-level failure; a
 *  protocol-level error (`ret != 0`, `errcode`) is returned as normal data
 *  for the caller to interpret, matching every response type's own
 *  `ret`/`errcode`/`errmsg` fields. */
async function readJson(response: Response, endpoint: string): Promise<unknown> {
  if (!response.ok) {
    throw new Error(`iLink ${endpoint}: HTTP ${response.status}`);
  }
  return response.json();
}

export class IlinkTransport implements IlinkTransportInterface {
  private readonly appId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly clientVersion: string;
  private readonly baseInfoValue: { channel_version: string; bot_agent: string };
  private readonly onCredentialsChange: ((state: CredentialsState) => Promise<void> | void) | undefined;
  /** Serializes asynchronous durable writes. The rejection handler keeps a
   * failed write from poisoning the queue, so the next poll can retry it. */
  private credentialUpdateChain: Promise<void> = Promise.resolve();
  private baseUrl: string;
  private botToken: string | undefined;

  constructor(opts: IlinkTransportOptions) {
    this.appId = opts.appId;
    this.fetchImpl = opts.fetchImpl;
    this.clientVersion = opts.clientVersion ?? DEFAULT_CLIENT_VERSION;
    this.baseInfoValue = opts.baseInfo ?? { channel_version: "0.0.0", bot_agent: "chat-gateway/0.0.0" };
    this.onCredentialsChange = opts.onCredentialsChange;
    this.baseUrl = opts.initialBaseUrl ?? DEFAULT_BASE_URL;
    this.botToken = opts.initialBotToken;
  }

  /** Current durable state — what a caller should persist as
   *  `clients.base_url`/`credential_blob` after any call that might have
   *  changed it. Also delivered proactively via `onCredentialsChange`. */
  getCredentialsState(): CredentialsState {
    return { baseUrl: this.baseUrl, botToken: this.botToken };
  }

  /** Hydrates a newly-created transport from credentials the owning DO has
   * already decrypted. This is intentionally not persisted again: it is a
   * restart restore, not a protocol transition. */
  restoreStoredCredentials(state: CredentialsState): void {
    this.baseUrl = state.baseUrl || DEFAULT_BASE_URL;
    this.botToken = state.botToken;
  }

  private async setCredentials(updateState: CredentialsUpdate): Promise<void> {
    const persistThenPublish = async () => {
      // Merge inside the serialized operation, not at response-arrival time:
      // a confirmed response may omit baseurl while an earlier redirect is
      // still being persisted. Reading this.baseUrl here preserves that
      // redirect instead of putting the pre-redirect default back in D1.
      const next: CredentialsState = {
        baseUrl: updateState.baseUrl ?? this.baseUrl,
        botToken: updateState.botToken ?? this.botToken,
      };
      if (next.baseUrl === this.baseUrl && next.botToken === this.botToken) return;
      // Do not make the new endpoint/token observable until the owning DO
      // confirms its durable (and, for botToken, encrypted) write. If save
      // fails the old state remains live and the next identical response
      // retries instead of silently skipping persistence.
      await this.onCredentialsChange?.(next);
      this.baseUrl = next.baseUrl;
      this.botToken = next.botToken;
    };
    const update = this.credentialUpdateChain.then(persistThenPublish, persistThenPublish);
    this.credentialUpdateChain = update.catch(() => undefined);
    await update;
  }

  /** Common headers (§14's table), minus `SKRouteTag`: no S0.2 fixture
   *  ever showed how a route tag is obtained ("set when known, e.g. after
   *  an IDC redirect" is the spec's only description, with no worked
   *  example), so this transport never emits it — building a setter for a
   *  signal nothing here can observe would be speculative. T5.1's own
   *  Tests-first line already excludes "SKRouteTag when unset" from the
   *  byte-equivalence bar for exactly this reason. */
  private authedHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      "X-WECHAT-UIN": randomWechatUin(),
      "iLink-App-Id": this.appId,
      "iLink-App-ClientVersion": this.clientVersion,
    };
    if (this.botToken) headers.Authorization = `Bearer ${this.botToken}`;
    return headers;
  }

  /** "a self-declared, UA-style identifier for observability/log-attribution
   * only, not used for auth or routing" (§14). */
  private baseInfo(): { channel_version: string; bot_agent: string } {
    return this.baseInfoValue;
  }

  private async postJson<T>(endpoint: string, body: Record<string, unknown> | undefined): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}/${endpoint}`, {
      method: "POST",
      headers: this.authedHeaders(),
      body: JSON.stringify(body ?? {}),
    });
    return readJson(response, endpoint) as Promise<T>;
  }

  async getBotQrcode(botType: 3): Promise<GetBotQrcodeResponse> {
    // No Authorization (no token yet), no base_info (see this file's
    // header DEVIATION note) — matches fixtures/ilink/01-get_bot_qrcode.json
    // exactly.
    const response = await this.fetchImpl(`${this.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=${botType}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        AuthorizationType: "ilink_bot_token",
        "X-WECHAT-UIN": randomWechatUin(),
        "iLink-App-Id": this.appId,
        "iLink-App-ClientVersion": this.clientVersion,
      },
      body: JSON.stringify({ local_token_list: [] }),
    });
    return readJson(response, "get_bot_qrcode") as Promise<GetBotQrcodeResponse>;
  }

  async getQrcodeStatus(qrcode: string, verifyCode?: string): Promise<GetQrcodeStatusResponse> {
    // GET, and ONLY iLink-App-Id/iLink-App-ClientVersion — no
    // AuthorizationType/Authorization/X-WECHAT-UIN. Matches
    // fixtures/ilink/01-get_qrcode_status-*.json and pair.mjs's apiGet
    // exactly (this call precedes having a token, and the reference
    // client's own poll loop never adds a UIN header to it either).
    let url = `${this.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (verifyCode) url += `&verify_code=${encodeURIComponent(verifyCode)}`;
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: {
        "iLink-App-Id": this.appId,
        "iLink-App-ClientVersion": this.clientVersion,
      },
    });
    const body = (await readJson(response, "get_qrcode_status")) as GetQrcodeStatusResponse;
    if (body.status === "confirmed") {
      await this.setCredentials({ baseUrl: body.baseurl, botToken: body.bot_token });
    } else if (body.status === "scaned_but_redirect" && body.redirect_host) {
      // @unvalidated (S0.2 README: "Not reproduced ... scaned_but_redirect").
      await this.setCredentials({ baseUrl: body.redirect_host });
    }
    return body;
  }

  async getUpdates(cursor: string): Promise<GetUpdatesResponse> {
    return this.postJson<GetUpdatesResponse>("ilink/bot/getupdates", {
      get_updates_buf: cursor,
      base_info: this.baseInfo(),
    });
  }

  async sendMessage(envelope: WeixinMessageEnvelope): Promise<SendMessageResponse> {
    return this.postJson<SendMessageResponse>("ilink/bot/sendmessage", {
      msg: envelope,
      base_info: this.baseInfo(),
    });
  }

  async getUploadUrl(params: GetUploadUrlParams): Promise<GetUploadUrlResponse> {
    return this.postJson<GetUploadUrlResponse>("ilink/bot/getuploadurl", {
      ...params,
      base_info: this.baseInfo(),
    });
  }

  async uploadToCdn(uploadUrl: string, ciphertext: Uint8Array | ReadableStream<Uint8Array>, sizeBytes?: number): Promise<CdnUploadResult> {
    // POST (not PUT), Content-Type: application/octet-stream, download
    // reference comes back as the x-encrypted-param RESPONSE HEADER, not a
    // JSON body — all three confirmed live by S0.2 after a PUT attempt
    // returned a clean, plausible-looking 404
    // (fixtures/ilink/12-cdn-put-upload.json vs .../12-cdn-post-upload.json).
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5 * 60_000)]);
    let pump: Promise<void> | undefined;
    let body: Uint8Array | ReadableStream<Uint8Array> = ciphertext;
    if (ciphertext instanceof ReadableStream) {
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes! < 0) throw new Error("Streamed CDN upload requires an exact length");
      const fixed = new FixedLengthStream(sizeBytes!);
      pump = ciphertext.pipeTo(fixed.writable, { signal });
      void pump.catch(() => undefined);
      body = fixed.readable;
    }
    let response: Response;
    try {
      const sending = this.fetchImpl(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body, signal,
      }).then(result => {
        if (!result.ok) { abort.abort(); void result.body?.cancel().catch(() => undefined); throw new Error(`iLink CDN upload: HTTP ${result.status}`); }
        return result;
      });
      [response] = await Promise.all([sending, pump]);
    } catch (error) {
      abort.abort(); await pump?.catch(() => undefined); throw error;
    }
    await response.body?.cancel().catch(() => undefined);
    const encryptedQueryParam = response.headers.get("x-encrypted-param");
    if (!encryptedQueryParam) {
      throw new Error("iLink CDN upload: missing x-encrypted-param response header");
    }
    return { encryptedQueryParam };
  }

  async downloadStreamFromCdn(downloadUrl: string, maximumBytes: number): Promise<ReadableStream<Uint8Array>> {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) throw new Error("invalid CDN download byte limit");
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5 * 60_000)]);
    const response = await this.fetchImpl(downloadUrl, { signal });
    if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`iLink CDN download: HTTP ${response.status}`); }
    if (Number(response.headers.get("content-length")) > maximumBytes) {
      await response.body?.cancel().catch(() => undefined); throw new InboundMediaTooLargeError();
    }
    const source = response.body;
    return iterableBody((async function* () {
      let total = 0;
      if (source) for await (const chunk of mediaChunks(source, signal)) {
        total += chunk.byteLength;
        if (total > maximumBytes) throw new InboundMediaTooLargeError();
        yield chunk;
      }
    })(), () => abort.abort());
  }

  async downloadFromCdn(downloadUrl: string, maximumBytes?: number): Promise<Uint8Array> {
    if (maximumBytes !== undefined && (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0)) {
      throw new Error("invalid CDN download byte limit");
    }
    const response = await this.fetchImpl(downloadUrl);
    if (!response.ok) {
      throw new Error(`iLink CDN download: HTTP ${response.status}`);
    }
    if (maximumBytes === undefined) return new Uint8Array(await response.arrayBuffer());
    if (Number(response.headers.get("content-length")) > maximumBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new InboundMediaTooLargeError();
    }
    if (!response.body) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maximumBytes) {
          await reader.cancel().catch(() => undefined);
          throw new InboundMediaTooLargeError();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  }

  /** @unvalidated — no S0.2 fixture recorded this call (the spike never
   *  exercised typing). Best-effort shape per design-spec §14's endpoint
   *  table ("Fetch typing_ticket for a user"); not proven against the live
   *  service. Do not treat this method's success as validated protocol
   *  coverage. */
  async getConfig(ilinkUserId: string, contextToken?: string): Promise<GetConfigResponse> {
    return this.postJson<GetConfigResponse>("ilink/bot/getconfig", {
      ilink_user_id: ilinkUserId,
      context_token: contextToken,
      base_info: this.baseInfo(),
    });
  }

  /** @unvalidated — see getConfig's doc comment; same reasoning. */
  async sendTyping(ilinkUserId: string, typingTicket: string, status: TypingStatus): Promise<void> {
    await this.postJson("ilink/bot/sendtyping", {
      ilink_user_id: ilinkUserId,
      typing_ticket: typingTicket,
      status,
      base_info: this.baseInfo(),
    });
  }

  async notifyStart(): Promise<void> {
    // Load-bearing, not a lifecycle ping (design-spec §14) — validated live
    // by S0.2 (fixtures/ilink/11-notifystart-*.json).
    await this.postJson("ilink/bot/msg/notifystart", { base_info: this.baseInfo() });
  }

  /** @unvalidated — same endpoint family/shape as notifyStart (validated),
   *  but S0.2 never actually called notifystop live — the spike had no
   *  reason to disconnect a bot mid-session. Structural confidence is high;
   *  live confidence is not, per this file's own honesty convention. */
  async notifyStop(): Promise<void> {
    await this.postJson("ilink/bot/msg/notifystop", { base_info: this.baseInfo() });
  }
}
