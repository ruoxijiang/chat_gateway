/**
 * THROWAWAY SPIKE (task S0.4). Minimal worker + Durable Object used only to
 * run crypto correctness/perf checks inside real `workerd` (not just Node),
 * per the plan's requirement that the DO is where the production adapter
 * would actually run this encryption. Not a production entrypoint.
 */
import { encryptAesEcb, aesEcbPaddedSize, md5Hex } from "./aes-ecb.js";

export interface Env {
  CRYPTO_DO: DurableObjectNamespace;
}

export type BenchResult = {
  sizeBytes: number;
  ciphertextBytes: number;
  plaintextMd5: string;
  ciphertextMd5: string;
  wallMs: number;
  heapUsedBeforeBytes: number | null;
  heapUsedAfterBytes: number | null;
  heapUsedDeltaBytes: number | null;
};

/**
 * Durable Object that performs the encrypt+hash pipeline for a synthetic
 * payload of `sizeBytes`, timing it and (where available) sampling
 * process.memoryUsage() under nodejs_compat. This mirrors where the
 * production adapter would run media encryption (§14: it happens in the
 * Worker/DO, never streamed to R2 directly, because size+MD5 must be known
 * before the upload request).
 */
export class CryptoBenchDO implements DurableObject {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const sizeBytes = Number(url.searchParams.get("size") ?? "1048576");
    const result = await this.runOnce(sizeBytes);
    return Response.json(result);
  }

  async runOnce(sizeBytes: number): Promise<BenchResult> {
    // Deterministic-but-non-trivial synthetic payload (not all-zero, so ECB's
    // per-block patterning is exercised the way real media bytes would be).
    const plaintext = Buffer.alloc(sizeBytes);
    for (let i = 0; i < sizeBytes; i++) plaintext[i] = (i * 2654435761) & 0xff;
    const key = Buffer.from(
      "00112233445566778899aabbccddeeff".slice(0, 32),
      "hex",
    );

    let memBefore: number | null = null;
    let memAfter: number | null = null;
    try {
      // node:process under nodejs_compat; guarded in case it's unavailable.
      // FINDING (S0.4): under workerd's nodejs_compat, memoryUsage() is a
      // stub that always returns all-zero fields (rss/heapTotal/heapUsed/
      // external/arrayBuffers) — it is not wired to real isolate memory
      // accounting. This block is kept so the shape is documented and so a
      // future workerd version that wires it up would be picked up
      // automatically, but treat heapUsed*/heapUsedDeltaBytes as
      // informational only, never as a real measurement. See README.
      const { memoryUsage } = await import("node:process");
      memBefore = memoryUsage().heapUsed;
      const t0 = performance.now();
      const ciphertext = encryptAesEcb(plaintext, key);
      const plaintextMd5 = md5Hex(plaintext);
      const ciphertextMd5 = md5Hex(ciphertext);
      const wallMs = performance.now() - t0;
      memAfter = memoryUsage().heapUsed;
      return {
        sizeBytes,
        ciphertextBytes: ciphertext.length,
        plaintextMd5,
        ciphertextMd5,
        wallMs,
        heapUsedBeforeBytes: memBefore,
        heapUsedAfterBytes: memAfter,
        heapUsedDeltaBytes: memAfter - memBefore,
      };
    } catch {
      const t0 = performance.now();
      const ciphertext = encryptAesEcb(plaintext, key);
      const plaintextMd5 = md5Hex(plaintext);
      const ciphertextMd5 = md5Hex(ciphertext);
      const wallMs = performance.now() - t0;
      return {
        sizeBytes,
        ciphertextBytes: ciphertext.length,
        plaintextMd5,
        ciphertextMd5,
        wallMs,
        heapUsedBeforeBytes: null,
        heapUsedAfterBytes: null,
        heapUsedDeltaBytes: null,
      };
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const id = env.CRYPTO_DO.idFromName("bench");
    const stub = env.CRYPTO_DO.get(id);
    return stub.fetch(request);
  },
};

// Re-export for direct in-worker-runtime test usage (vitest-pool-workers
// SELF/runInDurableObject helpers).
export { encryptAesEcb, aesEcbPaddedSize, md5Hex };
