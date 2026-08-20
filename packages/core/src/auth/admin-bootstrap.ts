// T7.2 — admin bootstrap (design-spec §7 "Admin credential"). Consumes the
// ADMIN_BOOTSTRAP_SECRET Wrangler secret exactly once, to create the
// account that subsequently authenticates through the normal
// KvSessionProvider path like any other user. "One-time" is enforced by
// checking whether an admin row already exists, not a consumed-flag on the
// secret — see this module's own bootstrapAdmin() doc comment for why that
// is deliberate, not a shortcut.
import { timingSafeEqual } from "node:crypto";
import { hashPassword } from "./scrypt.js";

export async function adminExists(db: D1Database): Promise<boolean> {
  const row = await db.prepare("SELECT 1 FROM users WHERE is_admin = 1 LIMIT 1").first();
  return row !== null;
}

/** Constant-time-ish secret comparison: hashes both sides first so unequal
 *  lengths never short-circuit a raw byte-by-byte compare (the length
 *  itself would otherwise leak a little), then `timingSafeEqual`s the
 *  fixed-length digests. */
async function secretsMatch(candidate: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(candidate)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

export interface BootstrapAdminInput {
  db: D1Database;
  providedSecret: string;
  expectedSecret: string;
  email: string;
  password: string;
}

/** Creates the one and only admin account. Both failure modes — a wrong
 *  secret, and "an admin already exists" — throw the identical message
 *  (uniform rejection, same convention as SessionProvider.authenticate()):
 *  distinguishing them would let an unauthenticated caller probe whether
 *  bootstrap had already happened, which is itself a small information
 *  leak this endpoint has no reason to offer. Both checks always run (never
 *  short-circuited on `exists` alone) so the two failure modes don't differ
 *  in timing either.
 *
 *  The `adminExists()` check above is inherently TOCTOU-racy on its own —
 *  two concurrent calls can both observe "no admin yet" before either
 *  INSERT commits (round-1 review, 2026-08-20). `idx_users_single_admin`
 *  (contracts/schema.sql, a partial unique index on `is_admin=1`, same
 *  pattern as `idx_messages_client_idempotency`) is the actual enforcement;
 *  the `adminExists()` check above is only a fast, friendly pre-check that
 *  avoids hashing a password and hitting D1 for the common case. A losing
 *  INSERT (either that index, or an ordinary `users.email` collision with
 *  an existing non-admin user) is folded into the same uniform rejection,
 *  not surfaced as a distinct error — an email-collision-specific message
 *  would itself be a user-enumeration leak. */
export async function bootstrapAdmin(input: BootstrapAdminInput): Promise<{ userId: string }> {
  const [exists, secretOk] = await Promise.all([
    adminExists(input.db),
    secretsMatch(input.providedSecret, input.expectedSecret),
  ]);
  if (exists || !secretOk) {
    throw new Error("admin bootstrap is not available");
  }
  const userId = crypto.randomUUID();
  const now = Date.now();
  const passwordHash = await hashPassword(input.password);
  try {
    await input.db
      .prepare(
        "INSERT INTO users (id, email, is_admin, password_hash, disabled, created_at, updated_at) VALUES (?, ?, 1, ?, 0, ?, ?)",
      )
      .bind(userId, input.email, passwordHash, now, now)
      .run();
  } catch {
    throw new Error("admin bootstrap is not available");
  }
  return { userId };
}
