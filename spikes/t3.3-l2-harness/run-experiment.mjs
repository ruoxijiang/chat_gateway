// T3.3 L2 spike run script. THROWAWAY — mirrors spikes/s0.3-do-eviction's
// run-experiment.mjs methodology (poll a status endpoint on an interval,
// log every sample, drive real state transitions), pointed at the harness
// Worker's cross-script relay instead of a private stub DO.
//
// Usage: node run-experiment.mjs <clientId> <outFile>
//
// Timeline driven:
//   0s        register real interest (ttlMs=90000) -> should push the DO
//             into "hot" tier (35s cadence) per design-spec §4.2's ladder.
//   0-600s    sample /status every 10s, logging the full getHealth() result
//             plus wall-clock arrival time. Interest naturally expires at
//             90s; warm tier (60s cadence) should hold until 90s+120s=210s;
//             idle tier (300s cadence) after that.
const HARNESS_BASE = "https://chat-gateway-spike-t33-l2-harness.gtkrab.workers.dev";
const [, , clientId, outFile] = process.argv;
if (!clientId || !outFile) {
  console.error("usage: node run-experiment.mjs <clientId> <outFile>");
  process.exit(1);
}

const SAMPLE_INTERVAL_MS = 10_000;
const RUN_MS = 600_000; // 10 minutes: covers hot -> warm -> idle transitions

async function status() {
  const resp = await fetch(`${HARNESS_BASE}/do/${clientId}/status`);
  return resp.json();
}

async function registerInterest(ttlMs) {
  const resp = await fetch(`${HARNESS_BASE}/do/${clientId}/register-interest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ttlMs }),
  });
  return resp.json();
}

const { appendFileSync, writeFileSync } = await import("node:fs");
writeFileSync(outFile, "");
function log(obj) {
  appendFileSync(outFile, JSON.stringify(obj) + "\n");
}

const interestResult = await registerInterest(90_000);
log({ kind: "register-interest", ttlMs: 90_000, at: Date.now(), result: interestResult });
console.error("registered interest, ttlMs=90000:", JSON.stringify(interestResult));

const start = Date.now();
while (Date.now() - start < RUN_MS) {
  const sample = await status();
  log({ kind: "status", sample });
  console.error(
    Date.now(),
    "incarnation=" + sample.result?.health?.incarnation,
    "status=" + sample.result?.health?.status,
    "lastSuccessfulPollAt=" + sample.result?.health?.lastSuccessfulPollAt,
    "nextPollAt=" + sample.result?.health?.nextPollAt,
  );
  await new Promise((r) => setTimeout(r, SAMPLE_INTERVAL_MS));
}
console.error("done, wrote", outFile);
