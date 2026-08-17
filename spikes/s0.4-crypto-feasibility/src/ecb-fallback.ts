/**
 * SubtleCrypto-based AES-128-ECB fallback, in case native node:crypto
 * AES-ECB support is ever pulled from workerd. NOT NEEDED today — S0.4 found
 * native node:crypto works (see README) — but implemented and tested per the
 * task's "verify this claim with a real test against a known vector, don't
 * just assert it" instruction, so a validated fallback exists on file rather
 * than a hand-wave.
 *
 * SubtleCrypto has no "AES-ECB" algorithm identifier, but ECB is CBC with no
 * inter-block chaining: encrypting/decrypting each 16-byte block
 * independently under AES-CBC with a *zero IV reset for every block* is
 * byte-identical to real ECB, because CBC's transform for a block only
 * depends on that block's ciphertext/plaintext and the immediately preceding
 * block (or the IV, for the first) — reset that "preceding block" to zero
 * every time and you get ECB's independence.
 *
 * THROWAWAY SPIKE CODE (task S0.4). Not for production import.
 */

function pkcs7Pad(data: Uint8Array, blockSize = 16): Uint8Array {
  const padLen = blockSize - (data.length % blockSize);
  const out = new Uint8Array(data.length + padLen);
  out.set(data, 0);
  out.fill(padLen, data.length);
  return out;
}

function pkcs7Unpad(data: Uint8Array): Uint8Array {
  const padLen = data[data.length - 1];
  if (padLen < 1 || padLen > 16 || padLen > data.length) {
    throw new Error("invalid PKCS#7 padding");
  }
  for (let i = data.length - padLen; i < data.length; i++) {
    if (data[i] !== padLen) throw new Error("invalid PKCS#7 padding");
  }
  return data.slice(0, data.length - padLen);
}

function xor16(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = a[i] ^ b[i];
  return out;
}

async function importCbcKey(rawKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", rawKey, { name: "AES-CBC" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

const ZERO_IV = new Uint8Array(16);

/**
 * Raw single-block AES-ECB-encrypt of exactly one 16-byte block, synthesized
 * from AES-CBC with a zero IV. SubtleCrypto's AES-CBC always PKCS#7-pads
 * *its own* input before encrypting, so a bare 16-byte block becomes 32
 * bytes of ciphertext (the real block, then an all-0x10 padding block); we
 * only want the first 16 bytes. That's safe because CBC's block-0 ciphertext
 * depends only on E(block XOR IV) — never on later blocks.
 */
async function ecbEncryptBlock(key: CryptoKey, block: Uint8Array): Promise<Uint8Array> {
  const out = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CBC", iv: ZERO_IV }, key, block),
  );
  return out.subarray(0, 16);
}

/**
 * Raw single-block AES-ECB-decrypt of one 16-byte ciphertext block.
 * SubtleCrypto's AES-CBC decrypt always validates+strips PKCS#7 padding on
 * the *last* plaintext block of whatever it decrypts, so a bare single
 * ciphertext block decrypted with a zero IV would have its (essentially
 * random) output checked as if it were padding, and fail almost always.
 *
 * Fix: append a second, crafted ciphertext block `X` chosen so that the
 * *second* decrypted block comes out as 16 bytes of 0x10 (a full valid
 * PKCS#7 padding block) — SubtleCrypto strips it, leaving exactly the first
 * (real) decrypted block untouched. `X` is derived using the ecbEncryptBlock
 * primitive above (already independently verified against a NIST vector),
 * so this needs no separate "trust me" step:
 *
 *   want: D(X) XOR cBlock == [0x10 * 16]        (CBC decrypt formula, block 1)
 *   =>    D(X) == [0x10*16] XOR cBlock
 *   =>    X    == E([0x10*16] XOR cBlock)        (apply E to both sides)
 */
async function ecbDecryptBlock(key: CryptoKey, cBlock: Uint8Array): Promise<Uint8Array> {
  const fullPadBlock = new Uint8Array(16).fill(16);
  const target = xor16(fullPadBlock, cBlock);
  const craftedNextBlock = await ecbEncryptBlock(key, target);

  const twoBlocks = new Uint8Array(32);
  twoBlocks.set(cBlock, 0);
  twoBlocks.set(craftedNextBlock, 16);

  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-CBC", iv: ZERO_IV }, key, twoBlocks),
  );
  // SubtleCrypto validated+stripped the crafted full-padding last block,
  // so `plain` is exactly the 16 bytes we wanted: D(cBlock).
  return plain;
}

export async function encryptAesEcbViaSubtleCbc(
  plaintext: Uint8Array,
  rawKey: Uint8Array,
): Promise<Uint8Array> {
  const key = await importCbcKey(rawKey);
  const padded = pkcs7Pad(plaintext, 16);
  const out = new Uint8Array(padded.length);
  for (let b = 0; b < padded.length / 16; b++) {
    const block = padded.subarray(b * 16, b * 16 + 16);
    out.set(await ecbEncryptBlock(key, block), b * 16);
  }
  return out;
}

export async function decryptAesEcbViaSubtleCbc(
  ciphertext: Uint8Array,
  rawKey: Uint8Array,
): Promise<Uint8Array> {
  if (ciphertext.length % 16 !== 0) throw new Error("ciphertext must be block-aligned");
  const key = await importCbcKey(rawKey);
  const paddedOut = new Uint8Array(ciphertext.length);
  for (let b = 0; b < ciphertext.length / 16; b++) {
    const block = ciphertext.subarray(b * 16, b * 16 + 16);
    paddedOut.set(await ecbDecryptBlock(key, block), b * 16);
  }
  return pkcs7Unpad(paddedOut);
}
