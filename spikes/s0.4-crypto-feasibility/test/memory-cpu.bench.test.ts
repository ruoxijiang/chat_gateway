import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import type { BenchResult } from "../src/worker.js";

/**
 * Measures wall-clock time (proxy for CPU ms — see README caveat: workerd
 * doesn't expose accounted CPU-ms to script, and this workload is entirely
 * synchronous crypto with no I/O waits, so wall time is a tight upper bound
 * on actual CPU time) and heap delta (via node:process.memoryUsage() under
 * nodejs_compat) for encrypting+hashing synthetic payloads inside the DO —
 * i.e. where the production adapter would actually run this (§14: the file
 * must be fully buffered before upload, so this happens in the Worker/DO).
 *
 * Run with: npx vitest run test/memory-cpu.bench.test.ts
 */
const SIZES_MB = [1, 5, 10, 25];

describe("S0.4 memory/CPU bench — CryptoBenchDO", () => {
  for (const mb of SIZES_MB) {
    it(`${mb}MB payload`, async () => {
      const id = env.CRYPTO_DO.idFromName(`bench-${mb}mb`);
      const stub = env.CRYPTO_DO.get(id);
      const sizeBytes = mb * 1024 * 1024;
      const res = await stub.fetch(`http://do/?size=${sizeBytes}`);
      expect(res.status).toBe(200);
      const result = (await res.json()) as BenchResult;

      expect(result.sizeBytes).toBe(sizeBytes);
      expect(result.ciphertextBytes).toBeGreaterThan(sizeBytes);
      expect(result.plaintextMd5).toHaveLength(32);
      expect(result.ciphertextMd5).toHaveLength(32);

      // eslint-disable-next-line no-console
      console.log(
        `[S0.4 bench] ${mb}MB: wallMs=${result.wallMs.toFixed(2)} ` +
          `heapDeltaBytes=${result.heapUsedDeltaBytes ?? "n/a"} ` +
          `(${
            result.heapUsedDeltaBytes != null
              ? (result.heapUsedDeltaBytes / (1024 * 1024)).toFixed(2) + "MB"
              : "n/a"
          })`,
      );
    });
  }
});
