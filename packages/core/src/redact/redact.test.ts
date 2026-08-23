import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactString, redactValue } from "./redact.js";
import type { LogFields } from "./safe-logger.js";
import { SafeLogger } from "./safe-logger.js";

// T2.5: "a property/fuzz suite feeding synthetic secrets — bearer tokens,
// bot_token, ilink_bot_id, ilink_user_id, AES keys, encrypt_query_param,
// get_updates_buf, message bodies — nested in arrays, in Error.cause, in URL
// query strings, and inside already-stringified JSON, asserting none reach
// output." Every (category x nesting shape) combination below is a real,
// independently-runnable test — see redact.ts's header for why each nesting
// shape exists (all four map directly to an S0.2 finding or an explicit
// design-spec §12 requirement).

let captured: string[];

beforeEach(() => {
  captured = [];
  for (const method of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      captured.push(args.map((a) => String(a)).join(" "));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function loggedOutput(): string {
  return captured.join("\n");
}

// Alnum-only and marker-prefixed so a match can only mean the redactor let
// the real secret through — never a coincidental substring of surrounding
// log scaffolding (timestamps, level names, punctuation).
const secretArb = fc.stringMatching(/^[A-Za-z0-9]{20,40}$/).map((s) => `SECRET${s}`);

interface Category {
  name: string;
  fieldName: string;
  wrap: (secret: string) => string;
}

// The seven wire-protocol secret categories design-spec §12 / T2.5 name.
const CATEGORIES: Category[] = [
  { name: "bearer token", fieldName: "authorization", wrap: (s) => `Bearer ${s}` },
  { name: "bot_token", fieldName: "bot_token", wrap: (s) => s },
  { name: "ilink_bot_id", fieldName: "ilink_bot_id", wrap: (s) => s },
  { name: "ilink_user_id", fieldName: "ilink_user_id", wrap: (s) => s },
  { name: "AES key", fieldName: "aes_key", wrap: (s) => s },
  { name: "encrypt_query_param", fieldName: "encrypt_query_param", wrap: (s) => s },
  { name: "get_updates_buf", fieldName: "get_updates_buf", wrap: (s) => s },
];

interface Shape {
  name: string;
  build: (fieldName: string, wrappedValue: string) => LogFields;
}

const SHAPES: Shape[] = [
  { name: "as a direct field", build: (f, v) => ({ [f]: v }) },
  { name: "nested in an array", build: (f, v) => ({ list: [{ [f]: v }, "benign"] }) },
  {
    name: "in Error.cause",
    build: (f, v) => ({ err: new Error("upstream failure", { cause: { [f]: v } }) }),
  },
  {
    name: "in a URL query string",
    build: (f, v) => ({
      requestUrl: `https://api.example.com/getupdates?${f}=${encodeURIComponent(v)}`,
    }),
  },
  {
    name: "inside already-stringified JSON",
    build: (f, v) => ({ payload: JSON.stringify({ [f]: v, other: "benign" }) }),
  },
];

describe("SafeLogger never leaks a secret value, across every category x nesting shape", () => {
  for (const category of CATEGORIES) {
    for (const shape of SHAPES) {
      it(`${category.name} — ${shape.name}`, () => {
        fc.assert(
          fc.property(secretArb, (secret) => {
            const fields = shape.build(category.fieldName, category.wrap(secret));
            captured.length = 0;
            SafeLogger.info("test event", fields);
            expect(loggedOutput()).not.toContain(secret);
          }),
          { numRuns: 25 },
        );
      });
    }
  }
});

describe("message bodies", () => {
  it("truncates a long body rather than logging it in full", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Za-z0-9 ]{600,800}$/), (body) => {
        captured.length = 0;
        SafeLogger.info("inbound message", { body });
        const output = loggedOutput();
        expect(output).not.toContain(body);
        expect(output).toMatch(/TRUNCATED/);
      }),
      { numRuns: 10 },
    );
  });

  it("still redacts a secret-shaped substring embedded within body text", () => {
    fc.assert(
      fc.property(secretArb, (secret) => {
        const body = `Here is my token: Bearer ${secret} — please keep it safe.`;
        captured.length = 0;
        SafeLogger.info("inbound message", { body });
        expect(loggedOutput()).not.toContain(secret);
      }),
      { numRuns: 15 },
    );
  });
});

describe("negative control: redaction does not black-hole benign content", () => {
  it("passes through an ordinary field unchanged", () => {
    SafeLogger.info("client connected", { platform: "wechat", status: "connected" });
    const output = loggedOutput();
    expect(output).toContain("wechat");
    expect(output).toContain("connected");
  });

  it("does not redact client_id (routing ID, not authentication material — S0.2's call)", () => {
    SafeLogger.info("message routed", { client_id: "not-a-secret-routing-id" });
    expect(loggedOutput()).toContain("not-a-secret-routing-id");
  });

  it("does not redact key_id (a rotation version label, not the key material itself)", () => {
    SafeLogger.info("credential decrypted", { key_id: "v3" });
    expect(loggedOutput()).toContain("v3");
  });
});

describe("SafeLogger's other three levels (T2.8: coverage found only .info was exercised)", () => {
  it.each(["debug", "warn", "error"] as const)("%s redacts the same as info", (level) => {
    SafeLogger[level]("event", { bot_token: "SECRETshouldnotleak12345" });
    const output = loggedOutput();
    expect(output).not.toContain("SECRETshouldnotleak12345");
    expect(output).toContain(`"level":"${level}"`);
  });
});

describe("T11.2 production-shaped structured output", () => {
  it("keeps event, client_id, and platform queryable while redacting a realistic upstream failure", () => {
    const secret = "SECRETproductionLogToken123456789";
    SafeLogger.error("ClientSessionDO: failed to enqueue inbound event", {
      client_id: "client-observability-1",
      platform: "wechat",
      detail: new Error(`upstream rejected https://ilink.example/get?bot_token=${secret}`),
      request: { authorization: `Bearer ${secret}`, get_updates_buf: secret },
    });
    const line = JSON.parse(captured.at(-1)!) as { event: string; fields: { client_id: string; platform: string } };
    expect(line.event).toBe("clientsessiondo_failed_to_enqueue_inbound_event");
    expect(line.fields).toMatchObject({ client_id: "client-observability-1", platform: "wechat" });
    expect(loggedOutput()).not.toContain(secret);
  });

  it("does not leak a secret-bearing dynamic message through the event dimension", () => {
    const secret = "SECRETeventDimensionLeak123456789";
    SafeLogger.warn(`platform rejected Bearer ${secret}`, { client_id: "client-1", platform: "wechat" });
    expect(loggedOutput()).not.toContain(secret);
  });
});

describe("redactString edge cases", () => {
  it("falls back to the textual key:value regex when a {...}-shaped string isn't valid JSON", () => {
    // Must actually start with { and end with } to enter the JSON.parse
    // attempt at all (redact.ts's structural check) — this is malformed
    // *inside* those braces, exercising the parse-failure catch specifically,
    // not the separate non-brace-shaped textual-fallback branch.
    const malformed = '{this is not json: "bot_token": "SECRETmalformed12345"}';
    const result = redactString(malformed);
    expect(result).not.toContain("SECRETmalformed12345");
  });

  it("leaves a URL-shaped substring that fails URL parsing untouched, rather than throwing", () => {
    // Matches the outer /https?:\/\/\S+/ scan but is malformed enough that
    // `new URL()` itself rejects it — exercises redact.ts's inner catch.
    const withBrokenUrl = "see https://[not-a-valid-host for details";
    expect(() => redactString(withBrokenUrl)).not.toThrow();
  });

  it("passes non-string, non-object primitives through redactValue unchanged", () => {
    expect(redactValue(42)).toBe(42);
    expect(redactValue(true)).toBe(true);
    expect(redactValue(null)).toBe(null);
    expect(redactValue(undefined)).toBe(undefined);
  });

  it("a non-plain object (e.g. a Map) is walked as key/value pairs like anything else object-shaped, not specially preserved", () => {
    // Documents the flattening quirk redact.ts's header now calls out
    // explicitly — Map has no *own enumerable* properties, so
    // Object.entries sees none of its actual contents.
    expect(redactValue(new Map([["a", 1]]))).toEqual({});
  });
});
