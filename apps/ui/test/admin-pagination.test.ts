import { describe, expect, it } from "vitest";
import { collectAdminPages } from "../public/admin-pagination.js";

describe("T10.4 administrator pagination", () => {
  it("follows each opaque cursor so admin UI does not silently omit later records", async () => {
    const cursors: Array<string | null> = [];
    const records = await collectAdminPages(async (cursor) => {
      cursors.push(cursor);
      return cursor === null
        ? { data: ["first"], has_more: true, next_cursor: "opaque-next" }
        : { data: ["second"], has_more: false, next_cursor: null };
    });
    expect(records).toEqual(["first", "second"]);
    expect(cursors).toEqual([null, "opaque-next"]);
  });
});
