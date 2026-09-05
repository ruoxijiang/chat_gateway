import { describe, expect, it } from "vitest";
import { adminClientMetadataView } from "../public/admin-client-metadata.js";

describe("admin client metadata view", () => {
  it("explains an empty cross-user lookup instead of rendering a blank result", () => {
    expect(adminClientMetadataView([])).toEqual({
      empty: true,
      message: "No connected chat accounts. This user has not completed a platform pairing yet.",
    });
  });

  it("leaves populated lookup results for the caller to render", () => {
    expect(adminClientMetadataView([{ id: "client-1" }])).toEqual({ empty: false, message: "" });
  });
});
