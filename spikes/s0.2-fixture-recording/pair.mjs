// S0.2 — iLink pairing flow, run against the real service.
// Throwaway spike code. Records redacted request/response fixtures for
// docs/implementation-plan.md task S0.2.
import { writeFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";

const BASE_URL = "https://ilinkai.weixin.qq.com";
const FIXTURES_DIR = new URL("./fixtures/ilink/", import.meta.url).pathname;
mkdirSync(FIXTURES_DIR, { recursive: true });

const REDACT_KEYS = new Set([
  "bot_token", "ilink_bot_id", "ilink_user_id", "qrcode", "aes_key",
  "aeskey", "encrypt_query_param", "upload_param", "thumb_upload_param",
  "upload_full_url", "full_url", "typing_ticket",
  // qrcode_img_content sounds like display metadata but is actually a full
  // liteapp.weixin.qq.com URL with the live qrcode value embedded as a
  // query param — the same class of gap as get_updates_buf (innocuous name,
  // recoverable secret). Treat as fully sensitive, same as qrcode itself.
  "qrcode_img_content",
]);

// GET request URLs (get_qrcode_status) embed the raw qrcode value directly
// in the query string. redact() only walks JSON object keys, so it never
// touches the `url` field — this scrubs known-sensitive query params out of
// any URL before it's persisted to a fixture.
function redactUrl(url) {
  try {
    const u = new URL(url);
    for (const key of ["qrcode", "verify_code"]) {
      if (u.searchParams.has(key)) {
        u.searchParams.set(key, `<REDACTED:len${u.searchParams.get(key).length}>`);
      }
    }
    return u.toString();
  } catch {
    return url;
  }
}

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
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

function commonHeaders() {
  return {
    "iLink-App-Id": "bot",
    "iLink-App-ClientVersion": "65536", // 0x00010000 -> 1.0.0
  };
}

let fixtureSeq = 0;
function saveFixture(name, { method, url, reqHeaders, reqBody, status, respHeaders, respBody }) {
  fixtureSeq += 1;
  const record = {
    seq: fixtureSeq,
    name,
    recorded_at: new Date().toISOString(),
    request: {
      method,
      url: redactUrl(url),
      headers: redact(Object.fromEntries(
        Object.entries(reqHeaders).map(([k, v]) => [
          k,
          k.toLowerCase() === "authorization" ? "<REDACTED>" : v,
        ]),
      )),
      body: reqBody ? redact(JSON.parse(reqBody)) : undefined,
    },
    response: {
      status,
      headers: Object.fromEntries(respHeaders.entries()),
      body: redact(respBody),
    },
  };
  const path = `${FIXTURES_DIR}${String(fixtureSeq).padStart(2, "0")}-${name}.json`;
  writeFileSync(path, JSON.stringify(record, null, 2));
  console.error(`[fixture] saved ${path}`);
  return record;
}

async function apiPost(endpoint, body, { token, name } = {}) {
  const headers = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...commonHeaders(),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const bodyStr = JSON.stringify(body);
  const url = `${BASE_URL}/${endpoint}`;
  const res = await fetch(url, { method: "POST", headers, body: bodyStr });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (name) {
    saveFixture(name, {
      method: "POST", url, reqHeaders: headers, reqBody: bodyStr,
      status: res.status, respHeaders: res.headers, respBody: json,
    });
  }
  return { status: res.status, json };
}

async function apiGet(endpoint, { name } = {}) {
  const headers = { ...commonHeaders() };
  const url = `${BASE_URL}/${endpoint}`;
  const res = await fetch(url, { method: "GET", headers });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (name) {
    saveFixture(name, {
      method: "GET", url, reqHeaders: headers, reqBody: undefined,
      status: res.status, respHeaders: res.headers, respBody: json,
    });
  }
  return { status: res.status, json };
}

// --- Step 1: issue QR ---
const cmd = process.argv[2];

if (cmd === "start") {
  const { json } = await apiPost(
    "ilink/bot/get_bot_qrcode?bot_type=3",
    { local_token_list: [] },
    { name: "get_bot_qrcode" },
  );
  console.log(JSON.stringify({ qrcode: json.qrcode, qrcode_img_content: json.qrcode_img_content }));
} else if (cmd === "poll") {
  const qrcode = process.argv[3];
  const verifyCode = process.argv[4];
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
  const { json } = await apiGet(endpoint, { name: `get_qrcode_status-${Date.now()}` });
  console.log(JSON.stringify(json));
} else {
  console.error("usage: pair.mjs start | poll <qrcode> [verifyCode]");
  process.exit(1);
}
