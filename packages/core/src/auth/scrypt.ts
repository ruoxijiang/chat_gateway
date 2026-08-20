// T7.1 — password hashing for the email+password SessionProvider (OQ2).
// node:crypto's scrypt, not Web Crypto's PBKDF2: scrypt is memory-hard
// (resistant to GPU/ASIC brute-force in a way PBKDF2 is not), and the plan
// entry is explicit ("scrypt via node:crypto — argon2 is not available in
// workerd") rather than silently substituting a weaker primitive Web Crypto
// happens to support natively. This is the first module in the repo to need
// nodejs_compat (packages/core/src/crypto/* is pure Web Crypto,
// spikes/s0.4-crypto-feasibility/README.md already validated node:crypto
// works under workerd generally) — whichever Worker imports this needs the
// flag turned on (apps/ui/wrangler.jsonc, T7.1).
//
// Deliberately never touches node:buffer's Buffer beyond the immediate
// node:crypto call boundary: @cloudflare/workers-types and @types/node both
// declare a global `Buffer`-adjacent surface, and mixing them makes
// `Buffer.prototype.toString(encoding)` resolve to a narrower overload
// (found by hand: `tsc` rejected `buf.toString("base64")` with "Expected 0
// arguments, but got 1"). Converting to plain Uint8Array immediately after
// every node:crypto call sidesteps the whole ambiguity — and matches
// packages/core/src/crypto/key-ring.ts's own bytesToBase64/base64ToBytes
// convention (duplicated locally, not imported, to keep auth/ decoupled
// from crypto/'s internals — both are two-line functions).
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

const SCRYPT_N = 16384; // cost — 2^14, OWASP's current minimum recommendation
const SCRYPT_R = 8; // block size
const SCRYPT_P = 1; // parallelization
const SALT_BYTES = 16;
const KEY_BYTES = 64;
// 128 * N * r bytes of memory are required; default maxmem (32 MiB) already
// covers this (128*16384*8 = 16 MiB) — set explicitly so a future N/r bump
// fails loudly (ERR_CRYPTO_INVALID_SCRYPT_PARAMS) instead of silently
// exceeding a raised-without-noticing default.
const SCRYPT_MAXMEM = 32 * 1024 * 1024;
const ZERO_SALT = new Uint8Array(SALT_BYTES);

function base64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function scrypt(password: string, salt: Uint8Array, keylen: number, N: number, r: number, p: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, { N, r, p, maxmem: SCRYPT_MAXMEM }, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(new Uint8Array(derivedKey));
    });
  });
}

/** Self-describing stored form: `scrypt$N$r$p$saltBase64$hashBase64` — a
 *  future cost-parameter change doesn't strand already-hashed rows. */
export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(randomBytes(SALT_BYTES));
  const derived = await scrypt(password, salt, KEY_BYTES, SCRYPT_N, SCRYPT_R, SCRYPT_P);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${bytesToBase64(salt)}$${bytesToBase64(derived)}`;
}

/** `stored` may be `null` (no local password set, e.g. an IdP-only user,
 *  OQ2's "second implementation") or a value in a future/foreign format —
 *  both are treated as "does not match," never thrown, so a caller can't
 *  distinguish "no such user"/"no password set"/"wrong password" by
 *  exception shape (SessionProvider.authenticate()'s own contract: reject
 *  uniformly, never leak which case occurred). */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const parts = stored?.split("$");
  const isWellFormed = parts && parts.length === 6 && parts[0] === "scrypt";
  if (!isWellFormed) {
    // Still do the scrypt work against a fixed dummy salt so a
    // no-such-user / no-password-set / malformed-record request takes
    // roughly the same wall time as a real mismatch, not measurably less —
    // a timing side-channel that would otherwise reveal which emails exist.
    await scrypt(password, ZERO_SALT, KEY_BYTES, SCRYPT_N, SCRYPT_R, SCRYPT_P);
    return false;
  }
  const [, nStr, rStr, pStr, saltB64, hashB64] = parts;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  const salt = base64ToBytes(saltB64!);
  const expected = base64ToBytes(hashB64!);
  const derived = await scrypt(password, salt, expected.length, N, r, p);
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}
