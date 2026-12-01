import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
describe("T15.18 large payload boundaries", () => {
  it("keeps full-file collectors and payload RPC out of production 50 MiB paths", () => {
    for (const path of ["apps/api/src/handlers/media.ts", "apps/api/src/media-multipart.ts", "packages/adapters/wechat/src/media-preparer.ts", "packages/adapters/wechat/src/inbound-media.ts", "packages/adapters/wechat/src/media-stream.ts"]) {
      expect(source(path), path).not.toMatch(/\.(?:arrayBuffer|formData|clone)\s*\(/u);
    }
    expect(source("apps/api/src/handlers/media.ts")).toContain("stored: true");
    expect(source("apps/mcp/src/index.ts")).toContain('response.headers.get("x-attachment-delivery") !== "capability"');
    expect(source("apps/mcp/src/index.ts")).toContain("MAX_INLINE_MEDIA_BYTES");
  });
});
