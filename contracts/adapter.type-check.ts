/**
 * Chat Gateway — C1.3 type-only structural checks
 *
 * Checked by `tsc --noEmit` only — NOT a vitest test file (filename
 * deliberately doesn't match `*.test.ts`, so vitest never loads/executes
 * it; `declare const` + the calls below emit real JS statements that would
 * throw at runtime if evaluated, since `declare` erases only the type
 * declaration, not the subsequent expression statements referencing it).
 *
 * Proves: design-spec §2's non-goals (no creating/deleting conversations,
 * deleting messages, or mutating contacts) are enforced structurally by
 * PlatformAdapter's shape — calling any of these methods on an
 * adapter-typed value is a compile error, so no caller (including future
 * code) can invoke them through this interface, regardless of what extra
 * methods any particular adapter class happens to implement beyond it.
 *
 * If a future edit to adapter.ts adds one of these methods, the
 * corresponding `@ts-expect-error` below stops being needed, and
 * TypeScript's "unused '@ts-expect-error' directive" diagnostic turns that
 * into a real compile error — this file fails `npm run typecheck` the
 * moment the guarantee is broken, rather than silently stopping to mean
 * anything.
 */

import type { PlatformAdapter } from "./adapter.js";

declare const adapter: PlatformAdapter;

// @ts-expect-error — PlatformAdapter has no createConversation method; §2 non-goal enforced structurally, not by an application-layer check.
adapter.createConversation();
// @ts-expect-error — no deleteMessage method.
adapter.deleteMessage("id");
// @ts-expect-error — no method to edit a contact.
adapter.editContact("id", {});
// @ts-expect-error — no method to add a contact (allowFrom management, OQ6, is explicitly NOT a PlatformAdapter concern — it's a schema.sql-level allow-list the adapter never mutates).
adapter.addContact({});
// @ts-expect-error — no method to delete a contact.
adapter.deleteContact("id");
