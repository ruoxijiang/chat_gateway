// VIOLATION: apps/api must never reach the decrypt path (CLAUDE.md §6).
import { decrypt } from "../../packages/core/src/crypto/decrypt";

export function handler(): string {
  return decrypt("blob");
}
