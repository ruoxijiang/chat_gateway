// Test-only helpers for replaying S0.2's live fixture corpus
// (spikes/s0.2-fixture-recording/fixtures/ilink/) against IlinkTransport.
// Not exported from index.ts — imported directly by *.test.ts files in
// this package only.
import { readFileSync } from "node:fs";
import { fileURLToPath, URL as NodeUrl } from "node:url";

const FIXTURES_DIR = fileURLToPath(new NodeUrl("../../../../spikes/s0.2-fixture-recording/fixtures/ilink/", import.meta.url));

export interface FixtureRecord {
  seq: number;
  name: string;
  recorded_at: string;
  request: {
    method: string;
    url: string;
    headers: Record<string, unknown>;
    body?: unknown;
    /** CDN-upload recordings contain binary metadata rather than a JSON body. */
    content_type?: string;
    body_size?: number;
  };
  response: {
    status: number;
    headers?: Record<string, unknown>;
    body?: unknown;
  };
}

export function loadFixture(filename: string): FixtureRecord {
  const raw = readFileSync(`${FIXTURES_DIR}${filename}`, "utf8");
  return JSON.parse(raw) as FixtureRecord;
}

const REDACTED_PATTERN = /^<REDACTED(:len(\d+))?>$/;

/** True for any of the corpus's redaction markers (`<REDACTED>`, plain, or
 *  `<REDACTED:lenN>` — see spikes/s0.2-fixture-recording's REDACT_KEYS). */
export function isRedactedMarker(value: unknown): value is string {
  return typeof value === "string" && REDACTED_PATTERN.test(value);
}

function redactedLength(marker: string): number | undefined {
  const m = REDACTED_PATTERN.exec(marker);
  const len = m?.[2];
  return len ? Number(len) : undefined;
}

/**
 * Structural byte-equivalence check between a fixture's recorded value and
 * an actual value produced by IlinkTransport, honoring:
 *  - the corpus's own redaction markers (secret material — checked for
 *    type + length only, per isRedactedMarker/redactedLength above);
 *  - `excludeKeys`, this test suite's documented exclusion list
 *    (X-WECHAT-UIN, regenerated per request by design; SKRouteTag, never
 *    emitted by this transport — see ilink-transport.ts's own doc comment;
 *    any timestamp/nonce field; `base_info` entirely — see
 *    IlinkTransport.baseInfo's doc comment for why the self-declared UA
 *    string is excluded from this check altogether).
 * Everything else must match exactly, recursively.
 */
export function assertByteEquivalent(
  path: string,
  expected: unknown,
  actual: unknown,
  excludeKeys: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  walk(path, expected, actual, excludeKeys, errors);
  return errors;
}

function walk(path: string, expected: unknown, actual: unknown, excludeKeys: ReadonlySet<string>, errors: string[]): void {
  if (isRedactedMarker(expected)) {
    if (typeof actual !== "string") {
      errors.push(`${path}: expected a redacted string placeholder, got ${JSON.stringify(actual)}`);
      return;
    }
    const wantLen = redactedLength(expected);
    if (wantLen !== undefined && actual.length !== wantLen) {
      errors.push(`${path}: expected redacted length ${wantLen}, got ${actual.length} ("${actual}")`);
    }
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      errors.push(`${path}: array shape mismatch — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
      return;
    }
    expected.forEach((v, i) => walk(`${path}[${i}]`, v, actual[i], excludeKeys, errors));
    return;
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") {
      errors.push(`${path}: expected an object, got ${JSON.stringify(actual)}`);
      return;
    }
    const expectedObj = expected as Record<string, unknown>;
    const actualObj = actual as Record<string, unknown>;
    const expectedKeys = Object.keys(expectedObj).filter((k) => !excludeKeys.has(k));
    const actualKeys = Object.keys(actualObj).filter((k) => !excludeKeys.has(k));
    const missing = expectedKeys.filter((k) => !actualKeys.includes(k));
    const extra = actualKeys.filter((k) => !expectedKeys.includes(k));
    if (missing.length > 0) errors.push(`${path}: missing keys ${JSON.stringify(missing)}`);
    if (extra.length > 0) errors.push(`${path}: unexpected extra keys ${JSON.stringify(extra)}`);
    for (const key of expectedKeys) {
      if (excludeKeys.has(key)) continue;
      walk(`${path}.${key}`, expectedObj[key], actualObj[key], excludeKeys, errors);
    }
    return;
  }
  if (expected !== actual) {
    errors.push(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

/** Parses a fixture request URL's query string, applying the same
 *  redaction-aware comparison as body/headers to individual param values
 *  (get_qrcode_status embeds the real `qrcode`/`verify_code` value
 *  directly in the URL — see pair.mjs's redactUrl). */
export function assertUrlEquivalent(expectedUrl: string, actualUrl: string, excludeParams: ReadonlySet<string>): string[] {
  const errors: string[] = [];
  const expected = new URL(expectedUrl);
  const actual = new URL(actualUrl);
  if (expected.origin !== actual.origin) errors.push(`origin: expected ${expected.origin}, got ${actual.origin}`);
  if (expected.pathname !== actual.pathname) errors.push(`pathname: expected ${expected.pathname}, got ${actual.pathname}`);
  const expectedParams = [...expected.searchParams.keys()].sort();
  const actualParams = [...actual.searchParams.keys()].sort();
  if (JSON.stringify(expectedParams) !== JSON.stringify(actualParams)) {
    errors.push(`query keys: expected ${JSON.stringify(expectedParams)}, got ${JSON.stringify(actualParams)}`);
  }
  for (const key of expectedParams) {
    if (excludeParams.has(key)) continue;
    const expectedValue = expected.searchParams.get(key)!;
    const actualValue = actual.searchParams.get(key) ?? "";
    walk(`query.${key}`, expectedValue, actualValue, new Set(), errors);
  }
  return errors;
}

/** Captures every call made through a fetchImpl passed to IlinkTransport,
 *  resolving each with a scripted response (in call order) — no real
 *  network access, ever (L0). */
export interface CapturedCall {
  input: RequestInfo | URL;
  init: RequestInit | undefined;
}

export interface ScriptedResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
}

export function scriptedFetch(responses: ScriptedResponse[]): { fetchImpl: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  let i = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ input, init });
    const scripted = responses[i];
    i += 1;
    if (!scripted) throw new Error(`scriptedFetch: no scripted response for call #${calls.length}`);
    return new Response(scripted.body === undefined ? undefined : JSON.stringify(scripted.body), {
      status: scripted.status,
      headers: scripted.headers,
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
