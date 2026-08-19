import { describe, expect, it } from "vitest";
import { findOutboundFetchUsage, scanDirs } from "../scripts/ci-checks/no-outbound-fetch.mjs";

// T4.1's architecture test (implementation-plan.md's "Tests first" line):
// design-spec §4 — "The API Worker never talks to a platform directly; it
// always routes through the owning client's DO by ID." apps/api/src is the
// Worker's own code; only the adapter/transport layer behind a client's
// Durable Object (packages/adapters/*) may reach a platform host.

describe("findOutboundFetchUsage (inline good/bad inputs)", () => {
  const bad = [
    ['fetch("https://weixin.qq.com")', "bare call"],
    ["await fetch(url, { method: 'POST' })", "awaited call with options"],
    ["const res = fetch(\n  url,\n)", "call split across lines"],
    // Round-1 review: the original version's "preceded by `.` or a word
    // character" exclusion (meant only to spare SELF.fetch/stub.fetch, per
    // git history) was broad enough to blind the check to exactly the
    // bypasses that matter — a real platform call dressed up as a member
    // access. These three must all still flag after the fix.
    ["await SELF.fetch(url)", "member-access call is not exempt just for being dotted"],
    ["await stub.fetch(request)", "same — a DO stub's own fetch is still a real network call"],
    ["await self.fetch(\"https://weixin.qq.com\")", "the global-scope alias for fetch()"],
    ["await globalThis.fetch(\"https://weixin.qq.com\")", "another global-scope alias"],
    // Round-2 review: neither of the dot-call patterns above matches
    // bracket notation or an optional-chained call on `fetch` itself —
    // both are real, unremarkable JS, not exotic evasions.
    ['await self["fetch"]("https://weixin.qq.com")', "bracket notation, double-quoted"],
    ["await self['fetch'](url)", "bracket notation, single-quoted"],
    ["fetch?.(url)", "fetch itself called through optional chaining"],
    ["await self?.[\"fetch\"](url)", "optional-chained bracket notation"],
  ];
  it.each(bad)("flags: %s (%s)", (snippet) => {
    expect(findOutboundFetchUsage(snippet)).toBe(true);
  });

  const good = [
    ["const refetchData = () => {}", "an identifier that merely contains the word fetch"],
    ["async fetch(request: Request, env: Env): Promise<Response> {", "the Workers ExportedHandler.fetch() method declaration itself"],
    ["", "empty file"],
  ];
  it.each(good)("does not flag: %s (%s)", (snippet) => {
    expect(findOutboundFetchUsage(snippet)).toBe(false);
  });

  // Disclosed, unfixed limitation (documented in no-outbound-fetch.mjs's own
  // header, same class as no-bare-console.mjs's comment-blindness): this is
  // a text scan, not a parser, so aliasing evades it. Asserted here so the
  // gap is visible and intentional, not silently reintroduced as "fixed"
  // later without anyone noticing it never was.
  it("known gap: aliasing fetch to another name before calling it is NOT detected", () => {
    expect(findOutboundFetchUsage("const f = fetch; f(url)")).toBe(false);
  });
});

describe("no direct fetch() in apps/api/src", () => {
  it("real code has zero hits", () => {
    expect(scanDirs(["apps/api/src"])).toEqual([]);
  });

  it("the fixture is correctly flagged — the detector isn't vacuous", () => {
    const hits = scanDirs(["test/fixtures/outbound-fetch/apps/api/src"]);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/bad\.ts$/);
  });
});
