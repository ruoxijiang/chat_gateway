// T14.2 account-security primitives. These are storage-level operations; the
// API private-route layer must establish the administrator/session/CSRF
// boundary before calling them. No function here accepts an administrator
// role change or hard deletion, preserving the one-admin invariant.
import { hashPassword } from "./scrypt.js";
import { denyActiveUserGrants } from "./oauth-grant-revocation.js";

export interface ManagedUserRecord {
  id: string;
  email: string;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validCredentials(email: string, password: string): boolean {
  return EMAIL_RE.test(email) && password.length >= 8;
}

async function appendUserEvent(
  db: D1Database,
  actorUserId: string,
  action: "user_created" | "user_password_reset" | "user_deactivated" | "user_reactivated",
  targetUserId: string,
  now: number,
): Promise<void> {
  await db.prepare(
    `INSERT INTO admin_events
       (id, actor_user_id, action, target_user_id, target_grant_id, detail, occurred_at)
     VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
  ).bind(crypto.randomUUID(), actorUserId, action, targetUserId, now).run();
}

export async function createManagedUser(
  db: D1Database,
  actorUserId: string,
  email: string,
  initialPassword: string,
  now = Date.now(),
): Promise<ManagedUserRecord | null> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!validCredentials(normalizedEmail, initialPassword)) return null;
  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(initialPassword);
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO users (id, email, is_admin, password_hash, disabled, created_at, updated_at)
         VALUES (?, ?, 0, ?, 0, ?, ?)`,
      ).bind(id, normalizedEmail, passwordHash, now, now),
      db.prepare(
        `INSERT INTO admin_events
           (id, actor_user_id, action, target_user_id, target_grant_id, detail, occurred_at)
         VALUES (?, ?, 'user_created', ?, NULL, NULL, ?)`,
      ).bind(crypto.randomUUID(), actorUserId, id, now),
    ]);
  } catch {
    // Email uniqueness failures are deliberately not differentiated for the
    // private UI; no partial event survives D1 batch atomicity.
    return null;
  }
  return { id, email: normalizedEmail, disabled: false, createdAt: now, updatedAt: now };
}

/** Resetting a normal user's password invalidates browser sessions and denies
 * every bearer grant before returning. The sole administrator cannot be reset
 * through this normal-user lifecycle surface. */
export async function resetManagedUserPassword(
  db: D1Database,
  actorUserId: string,
  targetUserId: string,
  newPassword: string,
  now = Date.now(),
): Promise<boolean> {
  if (newPassword.length < 8) return false;
  const target = await db.prepare("SELECT disabled, is_admin FROM users WHERE id = ?").bind(targetUserId)
    .first<{ disabled: 0 | 1; is_admin: 0 | 1 }>();
  if (!target || target.is_admin === 1) return false;
  const hash = await hashPassword(newPassword);
  await denyActiveUserGrants(db, actorUserId, targetUserId, "password_reset", now);
  const result = await db.prepare(
    "UPDATE users SET password_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ? AND is_admin = 0",
  ).bind(hash, now, targetUserId).run();
  if ((result.meta?.changes ?? 0) !== 1) return false;
  await appendUserEvent(db, actorUserId, "user_password_reset", targetUserId, now);
  return true;
}

export async function deactivateManagedUser(
  db: D1Database,
  actorUserId: string,
  targetUserId: string,
  now = Date.now(),
): Promise<boolean> {
  const result = await db.prepare(
    `UPDATE users
        SET disabled = 1, session_version = session_version + 1, updated_at = ?
      WHERE id = ? AND disabled = 0 AND is_admin = 0`,
  ).bind(now, targetUserId).run();
  if ((result.meta?.changes ?? 0) !== 1) return false;
  // Remove durable credentials before the account can ever be reactivated.
  // The private API route performs the required ClientSessionDO.disconnect()
  // fan-out (where that binding exists); this D1 change is its durable
  // backstop and makes reactivation require fresh pairing after eviction.
  await db.prepare(
    `UPDATE clients
        SET credential_blob = NULL, key_id = NULL, status = 'disconnected', polling_started_at = NULL, updated_at = ?
      WHERE user_id = ?`,
  ).bind(now, targetUserId).run();
  await denyActiveUserGrants(db, actorUserId, targetUserId, "user_disabled", now);
  await appendUserEvent(db, actorUserId, "user_deactivated", targetUserId, now);
  return true;
}

export async function reactivateManagedUser(
  db: D1Database,
  actorUserId: string,
  targetUserId: string,
  now = Date.now(),
): Promise<boolean> {
  const result = await db.prepare(
    "UPDATE users SET disabled = 0, updated_at = ? WHERE id = ? AND disabled = 1 AND is_admin = 0",
  ).bind(now, targetUserId).run();
  if ((result.meta?.changes ?? 0) !== 1) return false;
  await appendUserEvent(db, actorUserId, "user_reactivated", targetUserId, now);
  return true;
}
