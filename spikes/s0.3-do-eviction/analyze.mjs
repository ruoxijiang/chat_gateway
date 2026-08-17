#!/usr/bin/env node
// S0.3 spike harness: assertion + cost-analysis logic.
// THROWAWAY code — not part of the production build.
//
// Consumes one or more DO /status JSON dumps (as saved by run-experiment.mjs,
// or fetched live) and:
//   1. Asserts eviction actually happened: max(incarnation) >= 2, else the
//      run is INCONCLUSIVE (never PASS) per implementation-plan.md S0.3.
//   2. Asserts no heartbeat gap exceeds cadence + slack.
//   3. Asserts the cursor is strictly monotonic across every incarnation
//      boundary, with zero replayed and zero skipped message IDs against the
//      stub's deterministic emitted sequence (msgId == prevCursor, for every
//      heartbeat, everywhere -- including across a boundary).
//   4. Computes GB-s from the recorded wall-clock timing log (alarm
//      invocations) and sseLog (SSE holds), extrapolates to a month, and
//      applies implementation-plan.md S0.3's three decision branches against
//      design-spec.md §4.2's ~332,000 GB-s/month single-client projection.
//
// GB-s methodology (must be stated because we do not have access to Cloudflare's
// billing dashboard in this harness): GB-s = sum(billed wall-clock ms) / 1000 *
// DO_MEMORY_GB, where DO_MEMORY_GB defaults to the platform default of 128MiB =
// 0.125GB. It does not include the API Worker's own separate (tiny) billed time
// or the stub Worker's (which is a *plain* Worker, not a DO, and is not billed
// as GB-s at all -- plain Workers bill CPU time, not wall-clock * memory).
//
// CORRECTION (found against real S0.3 data, not hypothetical): the first version
// of this function summed only `timingLog` (one entry per *completed* alarm
// invocation, written after its loop finishes). In `bounded` mode, a real forced
// eviction cut an alarm handler off mid-loop -- it never reached the line that
// appends to timingLog, even though Cloudflare had already billed the wall-clock
// time for the cycles it *did* run before being killed. Measured effect: on a
// 20-cycle bounded-mode run, summing timingLog gave 490355ms of alarm time, but
// summing each individual heartbeat's `pollDurMs` (persisted immediately after
// every single poll, independent of whether the outer alarm loop ever returns)
// gave 700519ms -- a 210164ms undercount, ~30% of the true total, from exactly
// one truncated invocation. `single` mode wasn't affected in that run (each
// alarm invocation is one poll, so at most one cycle's time could ever be lost
// at an eviction boundary, and none was, in that run) but the fix applies to
// both for the same reason: sum(heartbeats[].pollDurMs) is the complete, correct
// alarm-time signal; timingLog alone is not, whenever an eviction can truncate
// an in-progress invocation -- which is exactly the scenario this spike exists
// to characterise, so undercounting it here would have been a self-defeating.
// sseLog is unaffected (SSE holds close and log themselves from a `waitUntil`
// that isn't gated on returning from the same call that could be evicted mid-way
// in the same manner -- still worth re-checking if a real run ever shows a hold
// cut short with no sseLog entry at all).
const DO_MEMORY_GB = 0.125;
const MONTH_SECONDS = 30 * 24 * 60 * 60; // 2,592,000s
const SPEC_MONTHLY_GBS_ESTIMATE = 332000; // design-spec.md §4.2, one continuously-polling client

function assertEviction(status) {
  const incarnations = (status.incarnationLog || []).map((e) => e.incarnation);
  const maxIncarnation = incarnations.length ? Math.max(...incarnations) : status.incarnation || 1;
  const evicted = maxIncarnation >= 2;
  return {
    name: "eviction-occurred",
    pass: evicted,
    verdict: evicted ? "PASS" : "INCONCLUSIVE",
    detail:
      "max(incarnation)=" +
      maxIncarnation +
      (evicted
        ? " -- DO was reconstructed at least once, so heartbeat continuity across that boundary is real evidence."
        : " -- DO never left its first incarnation. This run proves NOTHING about eviction recovery; it must be reported INCONCLUSIVE, never PASS, per implementation-plan.md S0.3."),
    maxIncarnation,
  };
}

function assertHeartbeatCadence(status, cadenceMs, slackMs) {
  const hb = status.heartbeats || [];
  const gaps = [];
  for (let i = 1; i < hb.length; i++) {
    gaps.push(hb[i].ts - hb[i - 1].ts);
  }
  const limit = cadenceMs + slackMs;
  const violations = gaps
    .map((g, i) => ({ g, i }))
    .filter(({ g }) => g > limit);
  return {
    name: "heartbeat-cadence",
    pass: violations.length === 0,
    verdict: violations.length === 0 ? "PASS" : "FAIL",
    detail:
      violations.length === 0
        ? "no gap exceeded cadence(" + cadenceMs + "ms) + slack(" + slackMs + "ms) = " + limit + "ms across " + gaps.length + " gaps."
        : violations.length + " gap(s) exceeded " + limit + "ms, e.g. " + JSON.stringify(violations.slice(0, 5)),
    maxGapMs: gaps.length ? Math.max(...gaps) : null,
  };
}

function assertCursorMonotonic(status) {
  const hb = status.heartbeats || [];
  const problems = [];
  for (let i = 0; i < hb.length; i++) {
    const h = hb[i];
    // The stub is a pure function of cursor: given prevCursor=N it emits
    // msgId=N and returns cursor=N+1. So correctness reduces to: for every
    // heartbeat, msgIds === [prevCursor] and cursor === prevCursor + 1.
    const expectedMsgIds = JSON.stringify([h.prevCursor]);
    const gotMsgIds = JSON.stringify(h.msgIds);
    if (gotMsgIds !== expectedMsgIds) {
      problems.push({ i, kind: "id-mismatch", cycle_n: h.cycle_n, expectedMsgIds, gotMsgIds });
    }
    if (h.cursor !== h.prevCursor + 1) {
      problems.push({ i, kind: "cursor-not-plus-one", cycle_n: h.cycle_n, prevCursor: h.prevCursor, cursor: h.cursor });
    }
    if (i > 0 && h.prevCursor !== hb[i - 1].cursor) {
      problems.push({
        i,
        kind: "cursor-discontinuity",
        cycle_n: h.cycle_n,
        prevHeartbeatCursor: hb[i - 1].cursor,
        thisHeartbeatPrevCursor: h.prevCursor,
        incarnationBoundary: h.incarnation !== hb[i - 1].incarnation,
      });
    }
  }
  return {
    name: "cursor-monotonic-no-replay-no-skip",
    pass: problems.length === 0,
    verdict: problems.length === 0 ? "PASS" : "FAIL",
    detail:
      problems.length === 0
        ? "cursor strictly monotonic across all " + hb.length + " heartbeats and every incarnation boundary; zero replayed/skipped message IDs against the stub's deterministic sequence."
        : problems.length + " problem(s) found: " + JSON.stringify(problems.slice(0, 10)),
    heartbeatCount: hb.length,
  };
}

function computeGBs(status) {
  // Primary signal: sum of each individual poll's pollDurMs, from heartbeats.
  // Complete even when an alarm invocation is truncated mid-loop by eviction
  // (see the CORRECTION note at the top of this file).
  const alarmMsFromHeartbeats = (status.heartbeats || []).reduce((sum, h) => sum + (h.pollDurMs || 0), 0);
  // Cross-check only: sum of *completed* alarm invocations. Will under-count
  // whenever an invocation was truncated by eviction before it could log
  // itself -- the gap between the two is itself a finding, not noise.
  const alarmMsFromTimingLog = (status.timingLog || []).reduce((sum, t) => sum + (t.durMs || 0), 0);
  const alarmMs = alarmMsFromHeartbeats;
  const truncatedInvocationUndercountMs = alarmMsFromHeartbeats - alarmMsFromTimingLog;
  const sseMs = (status.sseLog || []).reduce((sum, s) => sum + (s.durMs || 0), 0);
  const totalMs = alarmMs + sseMs;
  const totalSeconds = totalMs / 1000;
  const gbs = totalSeconds * DO_MEMORY_GB;
  return { alarmMs, alarmMsFromTimingLog, truncatedInvocationUndercountMs, sseMs, totalMs, totalSeconds, gbs };
}

function extrapolateMonthly(gbs, measuredWindowSeconds) {
  if (measuredWindowSeconds <= 0) return null;
  const scale = MONTH_SECONDS / measuredWindowSeconds;
  return gbs * scale;
}

function decisionBranch(monthlyGbsEstimate) {
  if (monthlyGbsEstimate == null) return { branch: "UNKNOWN", reason: "no measured window to extrapolate from" };
  const ratio = monthlyGbsEstimate / SPEC_MONTHLY_GBS_ESTIMATE;
  if (ratio >= 10) {
    return {
      branch: "≥10x",
      ratio,
      action:
        "one-DO-per-client-always-on is NOT viable at all. Escalate to a design change before Phase 3 " +
        "(one poller DO fanning out over many clients, or accept minutes-scale latency for everyone) " +
        "and amend spec §4 per CLAUDE.md §4.",
    };
  }
  if (ratio <= 0.1) {
    return {
      branch: "≤0.1x",
      ratio,
      action:
        "always-on is affordable. The demand-scaled cadence ladder drops to an optimisation, but T6.2's " +
        "interest signal is still built (cheap, and makes the ladder available later without rework).",
    };
  }
  if (ratio >= 0.5 && ratio <= 2) {
    return {
      branch: "within ~2x",
      ratio,
      action: "demand-scaled cadence is MANDATORY. T3.3 is written to the measured ladder.",
    };
  }
  return {
    branch: "between 2x and 10x (or between 0.1x and 0.5x)",
    ratio,
    action:
      "outside the plan's three named brackets. Treat as closer to the nearer named branch and flag for " +
      "human judgement -- do not silently round to a decision the plan didn't make (CLAUDE.md §2).",
  };
}

export function analyze(status, opts = {}) {
  const cadenceMs = opts.cadenceMs ?? (status.config && status.config.cadenceMs) ?? 500;
  const slackMs = opts.slackMs ?? 15000; // generous slack: alarm scheduling jitter + poll variance
  const measuredWindowSeconds = opts.measuredWindowSeconds ?? null;

  const evictionCheck = assertEviction(status);
  const cadenceCheck = assertHeartbeatCadence(status, cadenceMs, slackMs);
  const cursorCheck = assertCursorMonotonic(status);
  const cost = computeGBs(status);
  const monthlyEstimate = measuredWindowSeconds ? extrapolateMonthly(cost.gbs, measuredWindowSeconds) : null;
  const branch = monthlyEstimate ? decisionBranch(monthlyEstimate) : null;

  const checks = [evictionCheck, cadenceCheck, cursorCheck];
  let overall;
  if (checks.some((c) => c.verdict === "FAIL")) overall = "FAIL";
  else if (checks.some((c) => c.verdict === "INCONCLUSIVE")) overall = "INCONCLUSIVE";
  else overall = "PASS";

  return { overall, checks, cost, monthlyEstimate, branch };
}

// CLI entry point: `node analyze.mjs status.json [cadenceMs] [measuredWindowSeconds]`
if (import.meta.url === "file://" + process.argv[1]) {
  const fs = await import("fs");
  const path = process.argv[2];
  if (!path) {
    console.error("usage: node analyze.mjs <status.json> [cadenceMs] [measuredWindowSeconds]");
    process.exit(2);
  }
  const status = JSON.parse(fs.readFileSync(path, "utf8"));
  const cadenceMs = process.argv[3] ? Number(process.argv[3]) : undefined;
  const measuredWindowSeconds = process.argv[4] ? Number(process.argv[4]) : undefined;
  const result = analyze(status, { cadenceMs, measuredWindowSeconds });
  console.log(JSON.stringify(result, null, 2));
  console.log("\n=== OVERALL: " + result.overall + " ===");
  if (result.overall !== "PASS") process.exitCode = 1;
}
