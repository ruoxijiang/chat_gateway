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
 * DEVIATION (T5.1, 2026-08-20): design-spec §14 says "Every JSON body
 * additionally carries a `base_info` object" — true for every endpoint
 * except `get_bot_qrcode`. S0.2's own recording script (pair.mjs) never
 * added `base_info` to that one call, and the corpus fixture
 * (fixtures/ilink/01-get_bot_qrcode.json) confirms the live server
 * accepted a body with no `base_info` key at all. Matching the verified
 * corpus wins over the spec's general-case prose (CLAUDE.md §4) —
 * `getBotQrcode` below omits `base_info`; every other endpoint includes
 * it. §14 corrected in the same change as this file.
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

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
// S0.2's fixtures: "iLink-App-ClientVersion": "65536" -> 0x00010000 -> 1.0.0
// (major<<16 | minor<<8 | patch). A caller with a real reason to bump this
// may override it; nothing in this project has one yet.
const DEFAULT_CLIENT_VERSION = "65536";

export interface CredentialsState {
  baseUrl: string;
  botToken: string | undefined;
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
  /** Fires synchronously whenever this instance's own view of
   *  `baseUrl`/`botToken` changes (a `confirmed` pairing response, or a
   *  mid-flight `scaned_but_redirect`) — the only hook this class offers
   *  for persisting durable per-client state. Optional: a caller that
   *  doesn't care (e.g. a one-shot pairing script) may omit it. */
  onCredentialsChange?: (state: CredentialsState) => void;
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
  private readonly onCredentialsChange: ((state: CredentialsState) => void) | undefined;
  private baseUrl: string;
  private botToken: string | undefined;

  constructor(opts: IlinkTransportOptions) {
    this.appId = opts.appId;
    this.fetchImpl = opts.fetchImpl;
    this.clientVersion = opts.clientVersion ?? DEFAULT_CLIENT_VERSION;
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

  private setBaseUrl(url: string): void {
    if (url === this.baseUrl) return;
    this.baseUrl = url;
    this.onCredentialsChange?.(this.getCredentialsState());
  }

  private setBotToken(token: string): void {
    if (token === this.botToken) return;
    this.botToken = token;
    this.onCredentialsChange?.(this.getCredentialsState());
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
   *  only, not used for auth or routing" (§14) — the fixture-replay suite
   *  excludes `base_info` entirely from its byte-equivalence check (neither
   *  its presence nor its internal shape is compared), since S0.2's
   *  fixtures carry the spike's own self-identifying strings
   *  ("chat-gateway-spike/0.0.1"), which would be a misleading identifier
   *  to ship in production code that isn't the spike. */
  private baseInfo(): { channel_version: string; bot_agent: string } {
    return { channel_version: "0.0.0", bot_agent: "chat-gateway/0.0.0" };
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
      if (body.baseurl) this.setBaseUrl(body.baseurl);
      if (body.bot_token) this.setBotToken(body.bot_token);
    } else if (body.status === "scaned_but_redirect" && body.redirect_host) {
      // @unvalidated (S0.2 README: "Not reproduced ... scaned_but_redirect").
      this.setBaseUrl(body.redirect_host);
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

  async uploadToCdn(uploadUrl: string, ciphertext: Uint8Array): Promise<CdnUploadResult> {
    // POST (not PUT), Content-Type: application/octet-stream, download
    // reference comes back as the x-encrypted-param RESPONSE HEADER, not a
    // JSON body — all three confirmed live by S0.2 after a PUT attempt
    // returned a clean, plausible-looking 404
    // (fixtures/ilink/12-cdn-put-upload.json vs .../12-cdn-post-upload.json).
    const response = await this.fetchImpl(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: ciphertext,
    });
    if (!response.ok) {
      throw new Error(`iLink CDN upload: HTTP ${response.status}`);
    }
    const encryptedQueryParam = response.headers.get("x-encrypted-param");
    if (!encryptedQueryParam) {
      throw new Error("iLink CDN upload: missing x-encrypted-param response header");
    }
    return { encryptedQueryParam };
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
