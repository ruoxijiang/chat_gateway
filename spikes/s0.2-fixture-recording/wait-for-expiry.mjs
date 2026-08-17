// Poll a freshly-issued, deliberately-unscanned QR until it reports
// "expired" (required fixture state per S0.2's Done-when), then capture
// one refresh (re-issue) cycle. Never prints the qrcode value itself.
import { readFileSync } from "node:fs";

const latest = readFileSync(new URL("./fixtures/ilink/01-get_bot_qrcode.json", import.meta.url), "utf8");
const qrcode = JSON.parse(latest).request.body.local_token_list !== undefined
  ? null // placeholder, real value comes from response, not request
  : null;

// Response body has the real qrcode (request body only has local_token_list).
const resp = JSON.parse(latest).response.body;
const QRCODE = resp.qrcode;

const BASE_URL = "https://ilinkai.weixin.qq.com";
function commonHeaders() {
  return { "iLink-App-Id": "bot", "iLink-App-ClientVersion": "65536" };
}

const REDACT_KEYS = new Set(["bot_token", "ilink_bot_id", "ilink_user_id", "qrcode", "aes_key", "aeskey", "qrcode_img_content"]);
function redact(obj) {
  if (Array.isArray(obj)) return obj.map(redact);
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = REDACT_KEYS.has(k) && typeof v === "string" ? `<REDACTED:len${v.length}>` : redact(v);
    }
    return out;
  }
  return obj;
}

// GET request URLs embed the raw qrcode value in the query string; redact()
// only walks JSON keys and never sees `url`. Same gap as pair.mjs.
function redactUrl(url) {
  try {
    const u = new URL(url);
    if (u.searchParams.has("qrcode")) {
      u.searchParams.set("qrcode", `<REDACTED:len${u.searchParams.get("qrcode").length}>`);
    }
    return u.toString();
  } catch {
    return url;
  }
}

let seq = 90;
async function pollOnce() {
  const endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(QRCODE)}`;
  const url = `${BASE_URL}/${endpoint}`;
  const res = await fetch(url, { method: "GET", headers: commonHeaders() });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  seq += 1;
  const record = {
    seq, name: "get_qrcode_status-unscanned", recorded_at: new Date().toISOString(),
    request: { method: "GET", url: redactUrl(url), headers: commonHeaders() },
    response: { status: res.status, body: redact(json) },
  };
  const fpath = new URL(`./fixtures/ilink/${String(seq).padStart(2, "0")}-get_qrcode_status-unscanned.json`, import.meta.url);
  const fs = await import("node:fs");
  fs.writeFileSync(fpath, JSON.stringify(record, null, 2));
  return json.status;
}

const deadline = Date.now() + 8 * 60_000; // up to 8 minutes
let lastStatus = null;
while (Date.now() < deadline) {
  const status = await pollOnce();
  console.log(`[${new Date().toISOString()}] status=${status}`);
  lastStatus = status;
  if (status === "expired") break;
  await new Promise((r) => setTimeout(r, 20_000));
}
console.log(`FINAL_STATUS=${lastStatus}`);
