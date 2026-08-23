// Redaction module (T2.5). design-spec.md §12: "a required, tested module,
// not a guideline." A field-name allowlist alone is not sufficient — S0.2
// (2026-08-17, spikes/s0.2-fixture-recording/README.md) found live secrets
// escaping a field-name-only redactor twice: a value embedded inside another
// field that looked innocuous (get_updates_buf, documented as an "opaque
// cursor," had the bot token recoverably embedded in its base64) and values
// that only ever appear in a URL query string, never a JSON body key, which
// a redactor that only walks object keys never sees at all. This module
// combines three passes, not one:
//   1. Field-name blocklist (structural) — whole-value redaction for known
//      sensitive keys, regardless of what the value looks like. This is
//      get_updates_buf's fix: treat the field as opaque-and-sensitive by
//      name, not by trying to detect a token transformed by base64 (which
//      would not appear as a literal substring post-encoding anyway).
//   2. URL query-string stripping — any string that parses as a URL with a
//      query component gets its entire query string removed, not just
//      specific known-sensitive param names (S0.2's qrcode/aeskey leaks were
//      both query params the field-name pass never saw, because it only
//      walked object keys).
//   3. Bearer-token pattern matching and JSON-embedded-in-a-string
//      recursion — a string field can itself be a JSON blob (design-spec
//      §12's "already-stringified JSON"); if it parses, redact it
//      structurally via pass 1 and re-stringify, rather than leaving it
//      untouched because it wasn't a real nested object at the type level.
//
// Field names are matched case-insensitively as a *substring*, not a whole
// segment — see SENSITIVE_FIELD_PATTERN below, which has no word-boundary
// anchors (this over-redacts-by-default on purpose; full reasoning by
// SENSITIVE_FIELD_NAMES). `client_id` (a WeChat message-routing ID / gateway
// client identifier, not authentication material — S0.2 made the same call,
// flagged for a human, judged not sensitive) and `key_id` (a key *rotation
// version identifier*, schema.sql's own convention — the encrypted material
// it labels is sensitive, the version label itself is not, and redacting it
// would hide useful debugging info for no security benefit) are deliberately
// excluded — not via a boundary anchor, but because neither bare "id" nor
// bare "key" appears anywhere in SENSITIVE_FIELD_NAMES. Adding either would
// blanket-redact every *_id/*_key field in the system — don't.

const REDACTED = "[REDACTED]";
const MAX_STRING_LENGTH = 500;

// Real wire field-name roots from design-spec.md §14 / the reference client,
// plus generic auth-header shapes. Matched as a case-insensitive *substring*
// of the key, deliberately not an exact match: S0.2's own failure mode was
// missing a spelling variant ("aeskey" alongside "aes_key"), and a security
// redactor should fail toward over-redaction, not under-redaction. "token"
// alone therefore covers bot_token/access_token/refresh_token/context_token/
// id_token/etc. without listing each separately — the URL/JSON/Bearer passes
// below exist precisely so a name this list still doesn't anticipate isn't
// the only line of defense. Deliberately excluded: `client_id` (a WeChat
// message-routing ID / gateway client identifier, not authentication
// material — S0.2 made the same call) and `key_id` (a key *rotation version*
// label, schema.sql's own convention — the material it labels is sensitive,
// the version label is not, and redacting it hides useful debugging info for
// no security benefit); neither "id" nor "key" alone appears below so
// substring matching can't accidentally catch them.
const SENSITIVE_FIELD_NAMES = [
  "authorization",
  "bearer",
  "token",
  "secret",
  "credential_blob",
  "platform_ref_blob",
  "ilink_bot_id",
  "ilink_user_id",
  "aes_key",
  "aeskey",
  "encrypt_query_param",
  "get_updates_buf",
  "qrcode_img_content",
];

const SENSITIVE_FIELD_PATTERN = new RegExp(
  SENSITIVE_FIELD_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
  "i",
);

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;

// JSON-embedded-in-a-string backstop: if JSON.parse fails (malformed/partial
// JSON-ish text), still catch `"key":"value"` shapes for sensitive keys
// textually, matching the reference client's redactBody approach. The key
// group matches any key *containing* a sensitive substring (same
// over-redact-by-default reasoning as SENSITIVE_FIELD_PATTERN above), not
// just an exact name.
const JSON_KEY_VALUE_PATTERN = new RegExp(
  `"([^"]*(?:${SENSITIVE_FIELD_NAMES.join("|")})[^"]*)"\\s*:\\s*"[^"]*"`,
  "gi",
);

function redactUrlQueryString(url: URL): string {
  return url.search ? `${url.origin}${url.pathname}?${REDACTED}` : `${url.origin}${url.pathname}`;
}

function truncateIfLong(s: string): string {
  if (s.length <= MAX_STRING_LENGTH) return s;
  return `${s.slice(0, MAX_STRING_LENGTH)}…[TRUNCATED len=${s.length}]`;
}

export function redactString(input: string): string {
  // Whole-string URL, e.g. a logged request.url.
  if (/^https?:\/\//i.test(input)) {
    try {
      const asUrl = new URL(input);
      return redactUrlQueryString(asUrl);
    } catch {
      // Not a valid HTTP URL — fall through to substring-level passes.
    }
  }

  let out = input;

  // Already-stringified JSON: redact structurally and re-serialize so
  // nested sensitive fields are caught the same way real objects are,
  // not just via the flatter textual backstop below.
  const trimmed = out.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      out = JSON.stringify(redactValue(parsed));
    } catch {
      // Not valid JSON — fall through to the textual backstop.
      out = out.replace(JSON_KEY_VALUE_PATTERN, (_m, key: string) => `"${key}":"${REDACTED}"`);
    }
  } else {
    out = out.replace(JSON_KEY_VALUE_PATTERN, (_m, key: string) => `"${key}":"${REDACTED}"`);
  }

  out = out.replace(BEARER_PATTERN, `Bearer ${REDACTED}`);

  // A URL embedded within a larger string (not the whole string itself),
  // e.g. "fetching https://api.example.com/x?qrcode=abc failed".
  out = out.replace(/https?:\/\/\S+/g, (match) => {
    try {
      return redactUrlQueryString(new URL(match));
    } catch {
      return match;
    }
  });

  return truncateIfLong(out);
}

/**
 * Recursively redacts a value for safe logging. Strings, arrays, and Error
 * objects (message + cause, recursively — the cause chain is exactly where
 * an un-redacted upstream error payload tends to hide) get their own
 * handling; everything else object-shaped is walked as key/value pairs via
 * Object.entries. LogFields is meant to be JSON-serializable data — a raw
 * Date/Map/RegExp passed as a field value has no own enumerable properties,
 * so it would flatten to `{}` here rather than being preserved; not handled
 * specially since real callers shouldn't be passing those, and adding
 * special cases for types nothing in this codebase actually logs would be
 * speculative (T2.8 coverage review: an earlier version of this function had
 * a passthrough branch for "anything else," but by the point it could run,
 * null/Array/Error were already excluded above, so it was dead — removed
 * along with the now-redundant isPlainObject check, rather than writing a
 * test to force-cover unreachable code).
 */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (value == null || typeof value !== "object") return value;

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      ...("cause" in value && value.cause !== undefined ? { cause: redactValue(value.cause) } : {}),
    };
  }

  if (Array.isArray(value)) return value.map((v) => redactValue(v));

  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] = SENSITIVE_FIELD_PATTERN.test(key) ? REDACTED : redactValue(v);
  }
  return out;
}
