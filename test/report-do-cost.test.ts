import { describe, expect, it } from "vitest";
import {
  decisionForRatio,
  renderMarkdownReport,
  run,
  summarizeDoDurations,
} from "../scripts/report-do-cost.mjs";

describe("T11.4 Durable Object cost report", () => {
  it("applies every S0.3 decision branch", () => {
    expect(decisionForRatio(0.1)).toContain("always-on affordable");
    expect(decisionForRatio(1.05)).toContain("demand-scaled");
    expect(decisionForRatio(3)).toContain("architecture review");
    expect(decisionForRatio(10)).toContain("redesign");
  });

  it("converts observed duration to 128-MiB GB-s and monthly projection", () => {
    const [row] = summarizeDoDurations([{ clientId: "client-a", durationMs: 3_600_000 }], 1);
    expect(row).toMatchObject({ clientId: "client-a", observedGbSeconds: 450, monthlyGbSeconds: 324_000 });
    expect(row!.ratio).toBeCloseTo(324_000 / 332_000);
    const report = renderMarkdownReport([row!], { dataset: "observability", observedHours: 1, generatedAt: "2026-08-23T00:00:00.000Z" });
    expect(report).toContain("client-a");
    expect(report).toContain("lower bound only");
    expect(report).toContain("INCONCLUSIVE");
    expect(report).not.toContain("demand-scaled cadence remains mandatory");
  });

  it("queries the configured dataset without exposing the token in its report", async () => {
    let requestBody = "";
    const report = await run({
      accountId: "account-id",
      token: "do-not-print-me",
      dataset: "chat_gateway_observability_prod",
      hours: 168,
      fetchImpl: async (_input, init) => {
        requestBody = String(init?.body);
        return Response.json({ data: [{ client_id: "client-a", duration_ms: 3_600_000 }] });
      },
    });
    expect(requestBody).toContain("FROM chat_gateway_observability_prod");
    expect(report).toContain("client-a");
    expect(report).toContain("cross-check actual billed duration");
    expect(report).not.toContain("do-not-print-me");
  });
});
