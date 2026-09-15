import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { WechatMediaPreparer, wechatMediaFileKey } from "./media-preparer.js";

function streamOf(value: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(controller) { controller.enqueue(value); controller.close(); } });
}

describe("WechatMediaPreparer", () => {
  it("derives a stable letter-prefixed iLink key from an attachment UUID", () => {
    expect(wechatMediaFileKey("20e0526e-3260-462b-9d6a-074f5dff1d87"))
      .toBe("cg-20e0526e-3260-462b-9d6a-074f5dff1d87");
  });

  it("uses the authoritative reply target, then returns a durable CDN reference", async () => {
    const transport = {
      getUploadUrl: vi.fn().mockResolvedValue({ upload_full_url: "https://cdn.example/upload" }),
      uploadToCdn: vi.fn().mockResolvedValue({ encryptedQueryParam: "encrypted-query" }),
    } as unknown as IlinkTransport;
    const result = await new WechatMediaPreparer(transport).prepare(
      { conversationExternalId: "group", conversationType: "group", replyToUserExternalId: "bot-user" },
      { id: "attachment-1", contentType: "audio/silk", sizeBytes: 5, r2Key: "client/attachment-1" },
      streamOf(new TextEncoder().encode("silk!")),
    );

    expect(transport.getUploadUrl).toHaveBeenCalledWith(expect.objectContaining({
      filekey: "cg-attachment-1", to_user_id: "bot-user", media_type: 4,
    }));
    expect(JSON.parse(result.platformRef!)).toMatchObject({ fileKey: "cg-attachment-1", media: { encrypt_query_param: "encrypted-query" } });
  });

  it("reuses an already-persisted CDN reference without reading or uploading bytes", async () => {
    const transport = { getUploadUrl: vi.fn(), uploadToCdn: vi.fn() } as unknown as IlinkTransport;
    const platformRef = JSON.stringify({ fileKey: "attachment-1", media: { encrypt_query_param: "q", aes_key: "YWJj", encrypt_type: 1 } });
    const result = await new WechatMediaPreparer(transport).prepare(
      { conversationExternalId: "direct", conversationType: "direct", replyToUserExternalId: "bot-user" },
      { id: "attachment-1", contentType: "text/plain", sizeBytes: 1, platformRef },
      new ReadableStream({ pull() { throw new Error("should not read retry body"); } }),
    );
    expect(result.platformRef).toBe(platformRef);
    expect(transport.getUploadUrl).not.toHaveBeenCalled();
    expect(transport.uploadToCdn).not.toHaveBeenCalled();
  });
});
