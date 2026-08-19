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
  ];
  it.each(bad)("flags: %s (%s)", (snippet) => {
    expect(findOutboundFetchUsage(snippet)).toBe(true);
  });

  const good = [
    ["await SELF.fetch(url)", "the vitest-pool-workers test helper, not a bare call"],
    ["await stub.fetch(request)", "a Durable Object stub's own fetch handler, not a network call"],
    ["const refetchData = () => {}", "an identifier that merely contains the word fetch"],
    ["", "empty file"],
  ];
  it.each(good)("does not flag: %s (%s)", (snippet) => {
    expect(findOutboundFetchUsage(snippet)).toBe(false);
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
