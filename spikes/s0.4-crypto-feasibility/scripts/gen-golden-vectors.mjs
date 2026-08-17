/**
 * Regenerates fixtures/golden-vectors.json. Runs under plain Node (NOT
 * workerd) — deliberately, so the fixture is produced by the same runtime
 * family (Node.js) the actual openclaw-weixin reference client ships as.
 * test/golden-vectors.test.ts then independently re-derives the same values
 * *inside workerd* and asserts equality against this fixture, which is what
 * cross-validates "workerd matches the reference" rather than just
 * "workerd matches itself".
 *
 * THROWAWAY SPIKE CODE (task S0.4).
 *
 * Usage: node scripts/gen-golden-vectors.mjs [output-path]
 *   (defaults to ./golden-vectors.json in the current directory)
 */
import { createCipheriv, createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

// Verbatim reference algorithm (Tencent/openclaw-weixin @ cef0bfc3,
// src/cdn/aes-ecb.ts) — PKCS#7 padding, no IV (ECB has no chaining state).
function encryptAesEcb(plaintext, key) {
  const cipher = createCipheriv("aes-128-ecb", key, Buffer.alloc(0));
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}
function aesEcbPaddedSize(n) {
  return Math.ceil((n + 1) / 16) * 16;
}
function md5Hex(buf) {
  return createHash("md5").update(buf).digest("hex");
}

// Deterministic synthetic payload generator (documented so T5.5 or anyone
// else can reproduce the exact same plaintext bytes independently):
//   byte[i] = (i * 2654435761) mod 256      (Knuth multiplicative constant)
function genPlaintext(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 2654435761) & 0xff;
  return buf;
}

const KEY_HEX = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6"; // 16 bytes, fixed/labelled test key — not a real credential
const key = Buffer.from(KEY_HEX, "hex");

const sizes = [
  { label: "small_1KB", sizeBytes: 1024 },
  { label: "medium_100KB", sizeBytes: 100 * 1024 },
  { label: "large_1MB", sizeBytes: 1024 * 1024 },
];

const vectors = sizes.map(({ label, sizeBytes }) => {
  const plaintext = genPlaintext(sizeBytes);
  const ciphertext = encryptAesEcb(plaintext, key);
  const plaintextMd5 = md5Hex(plaintext);
  const ciphertextMd5 = md5Hex(ciphertext);
  const ciphertextSizeBytes = ciphertext.length;
  const predictedCiphertextSizeBytes = aesEcbPaddedSize(sizeBytes);

  const vector = {
    label,
    sizeBytes,
    keyHex: KEY_HEX,
    generator: "byte[i] = (i * 2654435761) mod 256, i in [0, sizeBytes)",
    padding: "PKCS#7 (node:crypto createCipheriv default autoPadding)",
    plaintextMd5,
    ciphertextSizeBytes,
    predictedCiphertextSizeBytes,
    ciphertextMd5,
  };
  // Embed full bytes for the smallest vector only, so it's directly
  // byte-inspectable without re-running the generator; larger vectors rely
  // on the documented generator formula + MD5 to stay reproducible without
  // bloating the fixture with megabytes of hex text.
  if (sizeBytes <= 2048) {
    vector.plaintextHex = plaintext.toString("hex");
    vector.ciphertextHex = ciphertext.toString("hex");
  }
  return vector;
});

const outPath = process.argv[2] ?? "golden-vectors.json";
writeFileSync(
  outPath,
  JSON.stringify({ source: "node:crypto reference run (S0.4 spike)", vectors }, null, 2) + "\n",
);
console.log(`Wrote ${outPath}`);
console.log(
  JSON.stringify(
    vectors.map((v) => ({
      label: v.label,
      plaintextMd5: v.plaintextMd5,
      ciphertextSizeBytes: v.ciphertextSizeBytes,
      ciphertextMd5: v.ciphertextMd5,
      sizesMatch: v.ciphertextSizeBytes === v.predictedCiphertextSizeBytes,
    })),
    null,
    2,
  ),
);
