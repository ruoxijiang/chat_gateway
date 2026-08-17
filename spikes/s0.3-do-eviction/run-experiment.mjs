#!/usr/bin/env node
// S0.3 spike harness: orchestrates a real run against a deployed instance of
// worker.mjs. THROWAWAY code -- not part of the production build.
//
// This script was written but NEVER EXECUTED against a real Cloudflare
// deployment in the session that produced it -- see README.md "Deploy
// mechanism actually used / blocker encountered". It is provided so a human
// with working `wrangler` credentials (or a CLOUDFLARE_API_TOKEN scoped for
// Workers Scripts:Edit + Durable Objects) can run the real S0.3 measurement
// by following README.md's steps, without having to re-derive this logic.
//
// Usage:
//   BASE_URL=https://chat-gateway-spike-s03-do-eviction.<subdomain>.workers.dev \
//     node run-experiment.mjs --phase1-minutes 8 --phase2-minutes 8 --poll-interval-s 20
//
// What it does:
//   1. POSTs /do/bounded-1/start  (mode=bounded, pollMs=35000, ceilingMs=240000)
//   2. POSTs /do/single-1/start   (mode=single,  pollMs=35000, cadenceMs=500)
//   3. Polls both DOs' /status every --poll-interval-s seconds for
//      --phase1-minutes minutes, snapshotting to ./runs/<ts>/phase1-*.json
//   4. Prints a clear STOP-AND-REDEPLOY prompt, then waits --phase2-minutes
//      minutes while continuing to poll -- the operator must, in a separate
//      terminal, bump NOOP_MARKER in src/worker.mjs and run `npm run deploy`
//      (or re-run the API multipart upload) during this window to force the
//      eviction this harness is trying to observe.
//   5. Fires the SSE-hold probe (GET /do/sse-1/sse?holdMs=300000) as a
//      background fetch at the start of phase 2, so its ~5 minute duration
//      overlaps the redeploy.
//   6. Writes a final combined snapshot and runs analyze.mjs's logic (imported
//      directly) against each DO's final status, printing the verdict.
//
// This script does not itself invoke `wrangler deploy` -- forcing the
// operator to do that by hand is deliberate: it is the one step this harness
// cannot safely automate without write-scoped Cloudflare credentials, and
// making the human press the button also means a human visually confirms the
// redeploy actually happened (avoiding a silent no-op that would produce
// the exact vacuous "DO never evicted" false pass the plan warns against).

import { analyze } from "./analyze.mjs";
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const out = { phase1Minutes: 8, phase2Minutes: 8, pollIntervalS: 20, sseHoldMs: 300000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--phase1-minutes") out.phase1Minutes = Number(argv[++i]);
    if (argv[i] === "--phase2-minutes") out.phase2Minutes = Number(argv[++i]);
    if (argv[i] === "--poll-interval-s") out.pollIntervalS = Number(argv[++i]);
    if (argv[i] === "--sse-hold-ms") out.sseHoldMs = Number(argv[++i]);
  }
  return out;
}

async function startDO(baseUrl, name, config, stubBase) {
  const resp = await fetch(baseUrl + "/do/" + name + "/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...config, stubBase }),
  });
  if (!resp.ok) throw new Error("start " + name + " failed: " + resp.status + " " + (await resp.text()));
  return resp.json();
}

async function getStatus(baseUrl, name) {
  const resp = await fetch(baseUrl + "/do/" + name + "/status");
  if (!resp.ok) throw new Error("status " + name + " failed: " + resp.status);
  return resp.json();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const baseUrl = process.env.BASE_URL;
  const stubBase = process.env.STUB_BASE_URL;
  if (!baseUrl || !stubBase) {
    console.error("set BASE_URL (the DO harness worker) and STUB_BASE_URL (the separate stub worker), e.g.");
    console.error("  BASE_URL=https://chat-gateway-spike-s03-do-eviction.<subdomain>.workers.dev \\");
    console.error("  STUB_BASE_URL=https://chat-gateway-spike-s03-stub.<subdomain>.workers.dev \\");
    console.error("    node run-experiment.mjs");
    console.error("");
    console.error("These must be TWO SEPARATE Workers -- Cloudflare error 1042 blocks a Worker");
    console.error("(including from inside a DO) from fetch()-ing another Worker on the same zone");
    console.error("(*.workers.dev counts), so the DO cannot call its own script's /stub route in");
    console.error("production even though it works under local `wrangler dev`. See README.md");
    console.error('"A real blocker found and fixed: same-zone fetch".');
    process.exit(2);
  }
  const args = parseArgs(process.argv.slice(2));
  const runDir = path.join("runs", new Date().toISOString().replace(/[:.]/g, "-"));
  fs.mkdirSync(runDir, { recursive: true });
  console.log("run dir:", runDir);
  console.log("config:", args);

  console.log("\n--- starting bounded-1 (mode=bounded, pollMs=35000, ceilingMs=240000, cadenceMs=500) ---");
  console.log(await startDO(baseUrl, "bounded-1", { mode: "bounded", pollMs: 35000, ceilingMs: 240000, cadenceMs: 500 }, stubBase));

  console.log("\n--- starting single-1 (mode=single, pollMs=35000, cadenceMs=500) ---");
  console.log(await startDO(baseUrl, "single-1", { mode: "single", pollMs: 35000, cadenceMs: 500 }, stubBase));

  const phase1End = Date.now() + args.phase1Minutes * 60000;
  let snap = 0;
  console.log("\n--- phase 1: warm run, " + args.phase1Minutes + " minutes, polling every " + args.pollIntervalS + "s ---");
  while (Date.now() < phase1End) {
    await sleep(args.pollIntervalS * 1000);
    const [b, s] = await Promise.all([getStatus(baseUrl, "bounded-1"), getStatus(baseUrl, "single-1")]);
    fs.writeFileSync(path.join(runDir, "phase1-" + snap + "-bounded.json"), JSON.stringify(b, null, 2));
    fs.writeFileSync(path.join(runDir, "phase1-" + snap + "-single.json"), JSON.stringify(s, null, 2));
    console.log(
      "[phase1 #" + snap + "] bounded: incarnation=" + b.incarnation + " cursor=" + b.cursor + " cycleN=" + b.cycleN,
      "| single: incarnation=" + s.incarnation + " cursor=" + s.cursor + " cycleN=" + s.cycleN
    );
    snap++;
  }

  console.log("\n" + "=".repeat(70));
  console.log("STOP: force eviction now.");
  console.log("In another terminal, from spikes/s0.3-do-eviction/:");
  console.log("  1. bump NOOP_MARKER in src/worker.mjs to a new string");
  console.log("  2. `npm run deploy` (requires `wrangler login` to have succeeded,");
  console.log("     or CLOUDFLARE_API_TOKEN set with Workers Scripts:Edit).");
  console.log("This harness will keep polling through phase 2 regardless.");
  console.log("=".repeat(70) + "\n");

  console.log("--- firing SSE-hold probe against sse-1 (holdMs=" + args.sseHoldMs + ") ---");
  fetch(baseUrl + "/do/sse-1/sse?holdMs=" + args.sseHoldMs).catch((e) => console.error("sse probe error:", e));

  const phase2End = Date.now() + args.phase2Minutes * 60000;
  console.log("\n--- phase 2: post-eviction run, " + args.phase2Minutes + " minutes ---");
  while (Date.now() < phase2End) {
    await sleep(args.pollIntervalS * 1000);
    const [b, s] = await Promise.all([getStatus(baseUrl, "bounded-1"), getStatus(baseUrl, "single-1")]);
    fs.writeFileSync(path.join(runDir, "phase2-" + snap + "-bounded.json"), JSON.stringify(b, null, 2));
    fs.writeFileSync(path.join(runDir, "phase2-" + snap + "-single.json"), JSON.stringify(s, null, 2));
    console.log(
      "[phase2 #" + snap + "] bounded: incarnation=" + b.incarnation + " cursor=" + b.cursor + " cycleN=" + b.cycleN,
      "| single: incarnation=" + s.incarnation + " cursor=" + s.cursor + " cycleN=" + s.cycleN
    );
    snap++;
  }

  console.log("\n--- final status + SSE probe result ---");
  const [boundedFinal, singleFinal, sseFinal] = await Promise.all([
    getStatus(baseUrl, "bounded-1"),
    getStatus(baseUrl, "single-1"),
    getStatus(baseUrl, "sse-1"),
  ]);
  fs.writeFileSync(path.join(runDir, "final-bounded.json"), JSON.stringify(boundedFinal, null, 2));
  fs.writeFileSync(path.join(runDir, "final-single.json"), JSON.stringify(singleFinal, null, 2));
  fs.writeFileSync(path.join(runDir, "final-sse.json"), JSON.stringify(sseFinal, null, 2));

  const totalWindowSeconds = (args.phase1Minutes + args.phase2Minutes) * 60;

  console.log("\n=== bounded-1 verdict ===");
  const boundedResult = analyze(boundedFinal, { cadenceMs: 500, measuredWindowSeconds: totalWindowSeconds });
  console.log(JSON.stringify(boundedResult, null, 2));

  console.log("\n=== single-1 verdict ===");
  const singleResult = analyze(singleFinal, { cadenceMs: 35500, measuredWindowSeconds: totalWindowSeconds });
  console.log(JSON.stringify(singleResult, null, 2));

  console.log("\n=== sse-1 hold log ===");
  console.log(JSON.stringify(sseFinal.sseLog, null, 2));
  if (sseFinal.sseLog && sseFinal.sseLog.length) {
    const last = sseFinal.sseLog[sseFinal.sseLog.length - 1];
    const sseGbs = (last.durMs / 1000) * 0.125;
    console.log("SSE hold: " + last.durMs + "ms wall-clock => " + sseGbs.toFixed(4) + " GB-s for this one hold.");
  }

  fs.writeFileSync(
    path.join(runDir, "SUMMARY.json"),
    JSON.stringify({ args, boundedResult, singleResult, sseLog: sseFinal.sseLog }, null, 2)
  );
  console.log("\nWrote", path.join(runDir, "SUMMARY.json"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
