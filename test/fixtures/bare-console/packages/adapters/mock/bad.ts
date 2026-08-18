// VIOLATION (planted): a bare console.log in an adapter — must go through
// SafeLogger (packages/core/src/redact) so it's redacted (CLAUDE.md §6).
export function handleUpdate(payload: unknown): void {
  console.log("got update", payload);
}
