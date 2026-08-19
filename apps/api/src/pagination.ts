// T4.2's cursor pagination (openapi.yaml's `Cursor` param: "Opaque forward
// cursor from a previous page's `next_cursor`. Never construct one by hand;
// an unparseable value is `400 invalid_cursor`, not a silent reset to page
// 1."). Shared here rather than duplicated per list handler — T4.3's list
// endpoints (`listConversations`/`listMessages`/`listContacts`) need the
// identical opaque-cursor contract over a different `(created_at, id)` pair.

export interface Cursor {
  createdAt: number;
  id: string;
}

/** `btoa`/`atob` — the established convention (`packages/core/src/crypto/
 * key-ring.ts`) — over a JSON envelope. Genuinely opaque to a caller (base64
 * of JSON, not a sequential offset), matching "never construct one by hand". */
export function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor));
}

/** `null` for anything that doesn't decode to a well-formed `Cursor` —
 * callers translate that to `400 invalid_cursor`, never a silent reset. */
export function decodeCursor(value: string): Cursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(value));
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Cursor).createdAt !== "number" ||
    typeof (parsed as Cursor).id !== "string" ||
    (parsed as Cursor).id.length === 0
  ) {
    return null;
  }
  return { createdAt: (parsed as Cursor).createdAt, id: (parsed as Cursor).id };
}
