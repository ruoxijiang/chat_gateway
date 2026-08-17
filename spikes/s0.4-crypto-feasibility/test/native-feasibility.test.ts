import { describe, it, expect } from "vitest";
import { createCipheriv } from "node:crypto";
import { encryptAesEcb, decryptAesEcb, aesEcbPaddedSize, md5Hex } from "../src/aes-ecb.js";

// NIST FIPS-197 AES-128 ECB known-answer test vector.
const NIST_KEY = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
const NIST_PLAINTEXT = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const NIST_CIPHERTEXT_NO_PADDING = Buffer.from(
  "69c4e0d86a7b0430d8cdb78070b4c55a",
  "hex",
);

// RFC 1321 MD5 known-answer test vectors.
const MD5_VECTORS: Array<[string, string]> = [
  ["", "d41d8cd98f00b204e9800998ecf8427e"],
  ["abc", "900150983cd24fb0d6963f7d28e17f72"],
  [
    "abcdefghijklmnopqrstuvwxyz",
    "c3fcd3d76192e4007dfb496cca67e13b",
  ],
];

describe("runtime sanity — actually workerd, not plain Node", () => {
  it("navigator.userAgent identifies the Cloudflare Workers runtime", () => {
    // Committed check (previously only run ad hoc during development) that
    // this whole suite is executing inside real workerd via
    // @cloudflare/vitest-pool-workers, not silently falling back to a Node
    // pool — which would make every "confirmed working in workerd" claim in
    // this spike's README false.
    expect(navigator.userAgent).toBe("Cloudflare-Workers");
  });
});

describe("node:crypto inside workerd — S0.4 feasibility", () => {
  it("createCipheriv('aes-128-ecb', key, null) throws in workerd (platform quirk vs. real Node.js)", () => {
    // Documents + regression-guards the divergence found from the reference
    // client, which passes `null` for ECB's unused IV — that's valid in
    // real Node.js but throws here. src/aes-ecb.ts uses Buffer.alloc(0)
    // instead (exercised by every other test in this file).
    expect(() => createCipheriv("aes-128-ecb", NIST_KEY, null)).toThrow(
      /iv/i,
    );
  });

  it("createHash('md5') matches RFC 1321 known-answer vectors", () => {
    for (const [input, expected] of MD5_VECTORS) {
      expect(md5Hex(Buffer.from(input, "utf8"))).toBe(expected);
    }
  });

  it("createCipheriv('aes-128-ecb', ...) matches the NIST AES-128 ECB KAT (raw block, no padding)", () => {
    // Use the raw single-block vector by disabling auto-padding and feeding
    // exactly one 16-byte block, to compare directly against NIST's
    // published raw-block ciphertext (which has no padding concept).
    const cipher = createCipheriv("aes-128-ecb", NIST_KEY, Buffer.alloc(0));
    cipher.setAutoPadding(false);
    const ct = Buffer.concat([cipher.update(NIST_PLAINTEXT), cipher.final()]);
    expect(ct.toString("hex")).toBe(NIST_CIPHERTEXT_NO_PADDING.toString("hex"));
  });

  it("encrypt -> decrypt round-trips for a realistic payload with PKCS#7 padding", () => {
    const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const plaintext = Buffer.from("hello world 1234"); // 16 bytes exactly
    const ct = encryptAesEcb(plaintext, key);
    expect(ct.length).toBe(32); // PKCS#7 always pads, even on exact multiples
    const pt = decryptAesEcb(ct, key);
    expect(pt.equals(plaintext)).toBe(true);
  });

  it("aesEcbPaddedSize matches actual ciphertext length across boundary cases", () => {
    const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    for (const size of [0, 1, 15, 16, 17, 31, 32, 1000, 65536]) {
      const plaintext = Buffer.alloc(size, 0x42);
      const ct = encryptAesEcb(plaintext, key);
      expect(ct.length).toBe(aesEcbPaddedSize(size));
    }
  });

  it("handles a realistic 1MB payload without error", () => {
    const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
    const plaintext = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < plaintext.length; i++) plaintext[i] = i & 0xff;
    const ct = encryptAesEcb(plaintext, key);
    expect(ct.length).toBe(aesEcbPaddedSize(plaintext.length));
    const pt = decryptAesEcb(ct, key);
    expect(pt.equals(plaintext)).toBe(true);
    expect(md5Hex(plaintext)).toHaveLength(32);
  });
});
