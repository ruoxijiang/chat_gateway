// S0.2 — post-pairing messaging flow: getupdates, sendmessage, media round trip.
// Loads credentials from .session.json (gitignored, never printed).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { randomBytes, createHash, createCipheriv } from "node:crypto";

// Matches reference src/util/random.ts generateId() + src/messaging/send.ts
// generateClientId(). client_id, message_type (BOT=2), message_state
// (FINISH=2), and from_user_id: "" are all required on the outer message —
// omitted in the first three attempts, which is why text (apparently
// lenient server-side) worked but FILE items never rendered.
function generateClientId() {
  return `openclaw-weixin:${Date.now()}-${randomBytes(4).toString("hex")}`;
}

const session = JSON.parse(readFileSync(new URL("./.session.json", import.meta.url)));
const BASE_URL = session.baseurl || "https://ilinkai.weixin.qq.com";
const TOKEN = session.bot_token;
const FIXTURES_DIR = new URL("./fixtures/ilink/", import.meta.url).pathname;
mkdirSync(FIXTURES_DIR, { recursive: true });

const REDACT_KEYS = new Set([
  "bot_token", "ilink_bot_id", "ilink_user_id", "qrcode", "aes_key",
  // "aeskey" (no underscore) is the RAW hex AES-128 key sent to
  // getuploadurl — a distinct field name from the "aes_key" used on the
  // outbound file_item.media envelope. The underscore mismatch meant this
  // one was never redacted; it's a real cryptographic key, not a naming
  // nicety.
  "aeskey",
  "encrypt_query_param", "upload_param", "thumb_upload_param",
  "upload_full_url", "full_url", "typing_ticket", "to_user_id",
  "from_user_id", "context_token", "session_id", "group_id",
  // Confirmed by decoding a real one: despite being described as an
  // "opaque cursor," get_updates_buf has the bot_token recoverably
  // embedded in its base64 encoding. Treat as a secret, not just a cursor.
  "get_updates_buf", "sync_buf", "x-encrypted-param",
]);

function redact(obj) {
  if (Array.isArray(obj)) return obj.map(redact);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (REDACT_KEYS.has(k) && typeof v === "string") {
        out[k] = `<REDACTED:len${v.length}>`;
      } else {
        out[k] = redact(v);
      }
    }
    return out;
  }
  return obj;
}

function randomWechatUin() {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf-8").toString("base64");
}

let fixtureSeq = 10; // continue numbering after pair.mjs's fixtures
function saveFixture(name, { method, url, reqHeaders, reqBody, status, respHeaders, respBody }) {
  fixtureSeq += 1;
  const record = {
    seq: fixtureSeq,
    name,
    recorded_at: new Date().toISOString(),
    request: {
      method, url,
      headers: redact(Object.fromEntries(
        Object.entries(reqHeaders).map(([k, v]) => [k, k.toLowerCase() === "authorization" ? "<REDACTED>" : v]),
      )),
      body: reqBody ? redact(JSON.parse(reqBody)) : undefined,
    },
    response: { status, headers: Object.fromEntries(respHeaders.entries()), body: redact(respBody) },
  };
  const path = `${FIXTURES_DIR}${String(fixtureSeq).padStart(2, "0")}-${name}.json`;
  writeFileSync(path, JSON.stringify(record, null, 2));
  console.error(`[fixture] saved ${path}`);
  return record;
}

function baseInfo() {
  return { channel_version: "0.0.1-spike", bot_agent: "chat-gateway-spike/0.0.1" };
}

async function apiPost(endpoint, body, { name, timeoutMs } = {}) {
  const headers = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    Authorization: `Bearer ${TOKEN}`,
    "X-WECHAT-UIN": randomWechatUin(),
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": "65536",
  };
  const bodyStr = JSON.stringify({ ...body, base_info: baseInfo() });
  const url = `${BASE_URL}/${endpoint}`;
  const controller = timeoutMs ? new AbortController() : undefined;
  const t = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const res = await fetch(url, { method: "POST", headers, body: bodyStr, signal: controller?.signal });
  if (t) clearTimeout(t);
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (name) saveFixture(name, { method: "POST", url, reqHeaders: headers, reqBody: bodyStr, status: res.status, respHeaders: res.headers, respBody: json });
  return { status: res.status, json };
}

const cmd = process.argv[2];

if (cmd === "notifystart") {
  const { json } = await apiPost("ilink/bot/msg/notifystart", {}, { name: `notifystart-${Date.now()}` });
  console.log(JSON.stringify({ ret: json.ret, errmsg: json.errmsg }));
} else if (cmd === "notifystop") {
  const { json } = await apiPost("ilink/bot/msg/notifystop", {}, { name: `notifystop-${Date.now()}` });
  console.log(JSON.stringify({ ret: json.ret, errmsg: json.errmsg }));
} else if (cmd === "getupdates") {
  const { json } = await apiPost("ilink/bot/getupdates", { get_updates_buf: process.argv[3] || "" }, { name: `getupdates-${Date.now()}`, timeoutMs: 36000 });
  // get_updates_buf is NOT safe to print: it's base64 but has the bot_token
  // recoverably embedded (confirmed by decoding it) despite being described
  // as an "opaque cursor." Persist it to the local gitignored session file
  // instead of stdout, and give the caller a redacted length/hash reference.
  if (json.get_updates_buf || json.msgs?.length) {
    const fs = await import("node:fs");
    const path = new URL("./.session.json", import.meta.url);
    const cur = JSON.parse(fs.readFileSync(path, "utf8"));
    if (json.get_updates_buf) cur.get_updates_buf = json.get_updates_buf;
    if (json.msgs?.length) {
      const m = json.msgs[0];
      // Reply-target fields, needed operationally for sendtext — kept local
      // only, never printed to stdout.
      cur.last_message = { to_user_id: m.from_user_id, context_token: m.context_token, group_id: m.group_id };
    }
    fs.writeFileSync(path, JSON.stringify(cur));
  }
  console.log(JSON.stringify({ ret: json.ret, errcode: json.errcode, msg_count: json.msgs?.length ?? 0, reply_target_saved_to: json.msgs?.length ? ".session.json (last_message)" : null, first_msg_summary: json.msgs?.[0] ? summarize(json.msgs[0]) : null }));
} else if (cmd === "sendtext") {
  // Reply target comes from .session.json (set by the last getupdates call
  // that observed a message), never from CLI args — keeps to_user_id and
  // context_token out of shell history / this transcript.
  const { to_user_id: toUserId, context_token: contextToken } = session.last_message || {};
  if (!toUserId) { console.error("no last_message in .session.json — run getupdates first"); process.exit(1); }
  const text = process.argv[3] || "hello from chat-gateway S0.2 spike";
  const { json } = await apiPost("ilink/bot/sendmessage", {
    msg: {
      from_user_id: "", to_user_id: toUserId, client_id: generateClientId(),
      message_type: 2, message_state: 2, context_token: contextToken,
      item_list: [{ type: 1, text_item: { text } }],
    },
  }, { name: `sendmessage-text-${Date.now()}` });
  console.log(JSON.stringify({ ret: json.ret, errmsg: json.errmsg }));
} else if (cmd === "uploadmedia") {
  const toUserId = session.last_message?.to_user_id;
  if (!toUserId) { console.error("no last_message in .session.json — run getupdates first"); process.exit(1); }
  // Small synthetic payload for the media round trip.
  const plaintext = Buffer.from("chat-gateway S0.2 media round-trip test payload");
  const rawfilemd5 = createHash("md5").update(plaintext).digest("hex");
  const rawsize = plaintext.length;
  // AES-128-ECB, PKCS#7 padding, per S0.4's confirmed golden-vector approach.
  const aeskey = randomBytes(16);
  const cipher = createCipheriv("aes-128-ecb", aeskey, Buffer.alloc(0));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const filesize = ciphertext.length;
  const filemd5 = createHash("md5").update(ciphertext).digest("hex");
  const { json: uploadUrlResp } = await apiPost("ilink/bot/getuploadurl", {
    filekey: `s02-spike-${Date.now()}`, media_type: 3, to_user_id: toUserId,
    rawsize, rawfilemd5, filesize, no_need_thumb: true, aeskey: aeskey.toString("hex"),
  }, { name: `getuploadurl-${Date.now()}` });

  const result = {
    getuploadurl: { has_upload_param: !!uploadUrlResp.upload_param, has_upload_full_url: !!uploadUrlResp.upload_full_url, ciphertext_md5: filemd5 },
  };

  const putUrl = uploadUrlResp.upload_full_url;
  if (putUrl) {
    const parsed = new URL(putUrl);
    // Corrected against the reference client's actual src/cdn/cdn-upload.ts:
    // POST (not PUT), Content-Type: application/octet-stream, result comes
    // back as the x-encrypted-param response header, not a JSON body.
    const putRes = await fetch(putUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: ciphertext,
    });
    const putText = await putRes.text();
    const downloadParam = putRes.headers.get("x-encrypted-param");
    fixtureSeq += 1;
    const record = {
      seq: fixtureSeq, name: "cdn-post-upload", recorded_at: new Date().toISOString(),
      request: { method: "POST", url: "<REDACTED: CDN presigned URL>", content_type: "application/octet-stream", body_size: ciphertext.length },
      response: { status: putRes.status, headers: redact(Object.fromEntries(putRes.headers.entries())), has_x_encrypted_param: !!downloadParam, body_preview: putText.slice(0, 300) },
    };
    writeFileSync(`${FIXTURES_DIR}${String(fixtureSeq).padStart(2, "0")}-cdn-post-upload.json`, JSON.stringify(record, null, 2));
    result.cdn_upload = {
      status: putRes.status, ok: putRes.ok,
      url_host: parsed.host, url_path_prefix: parsed.pathname.slice(0, 40),
      has_x_encrypted_param: !!downloadParam,
      body_preview: putText.slice(0, 300),
    };

    if (downloadParam) {
      // Close the loop: attach the CDNMedia reference to a real outbound
      // FILE MessageItem and send it, per §14's media flow.
      const { context_token: contextToken } = session.last_message || {};
      const { json: sendResp } = await apiPost("ilink/bot/sendmessage", {
        msg: {
          from_user_id: "", to_user_id: toUserId, client_id: generateClientId(),
          message_type: 2, message_state: 2, context_token: contextToken,
          item_list: [{
            type: 4, // FILE
            file_item: {
              // Fixed against src/messaging/send.ts's sendFileMessageWeixin:
              // encrypt_type: 1 is required (no default — this is why the
              // first two attempts silently failed to render), and `len` is
              // the PLAINTEXT size (`rawsize`), not the ciphertext size. The
              // reference implementation does not send `md5` on this item at
              // all, so it's dropped here to match exactly.
              // aes_key: replicating the reference client's exact (unusual)
              // encoding: hex-string -> Buffer.from(hexString) [UTF-8 bytes
              // of the hex characters, NOT hex-decoded] -> base64. Sending
              // the "obviously correct" base64-of-raw-key-bytes did not
              // render on the client in two prior attempts.
              media: { encrypt_query_param: downloadParam, aes_key: Buffer.from(aeskey.toString("hex")).toString("base64"), encrypt_type: 1 },
              file_name: "s02-spike-test.txt", len: String(rawsize),
            },
          }],
        },
      }, { name: `sendmessage-file-${Date.now()}` });
      result.sendfile = { ret: sendResp.ret, errmsg: sendResp.errmsg, sent: sendResp.message_id != null || (!sendResp.ret && !sendResp.errmsg) };
    }
  } else {
    result.cdn_put = { skipped: "no upload_full_url in response" };
  }
  console.log(JSON.stringify(result));
} else {
  console.error("usage: messaging.mjs getupdates | sendtext [text] | uploadmedia");
  process.exit(1);
}

function summarize(msg) {
  return {
    message_type: msg.message_type,
    item_types: (msg.item_list || []).map((i) => i.type),
    has_group_id: !!msg.group_id,
    has_context_token: !!msg.context_token,
  };
}
