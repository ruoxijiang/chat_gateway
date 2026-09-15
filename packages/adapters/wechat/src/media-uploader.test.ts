import { describe, expect, it, vi } from "vitest";
import type { IlinkTransport } from "@chat-gateway/contracts/adapter-wechat-transport";
import { decryptWechatMedia } from "./media-crypto.js";
import { uploadWechatMedia, wechatCdnFileKey } from "./media-uploader.js";

describe("uploadWechatMedia", () => {
  it("gets a URL with plaintext/ciphertext accounting, then POSTs encrypted media", async () => {
    const transport = {
      getUploadUrl: vi.fn().mockResolvedValue({ upload_full_url: "https://cdn.example/upload", upload_param: "ignored-when-full-url-exists" }),
      uploadToCdn: vi.fn().mockResolvedValue({ encryptedQueryParam: "download-query" }),
    } as unknown as IlinkTransport;
    const plaintext = new TextEncoder().encode("hello media");

    const result = await uploadWechatMedia(transport, {
      toUserId: "bot", plaintext, mime: "text/plain", fileKey: "00112233445566778899aabbccddeeff", aesKeyHex: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6",
    });

    expect(transport.getUploadUrl).toHaveBeenCalledWith(expect.objectContaining({
      filekey: "00112233445566778899aabbccddeeff", media_type: 3, to_user_id: "bot", rawsize: plaintext.byteLength,
      filesize: 16, aeskey: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", no_need_thumb: true,
    }));
    expect(transport.uploadToCdn).toHaveBeenCalledWith("https://cdn.example/upload", result.encrypted.ciphertext);
    expect(result.media).toEqual({ encrypt_query_param: "download-query", aes_key: Buffer.from(result.encrypted.aesKeyHex, "utf8").toString("base64"), encrypt_type: 1 });
    expect(decryptWechatMedia(result.encrypted.ciphertext, result.media)).toEqual(plaintext);
  });

  it("builds the configured CDN URL from an opaque upload_param when full URL is absent", async () => {
    const transport = {
      getUploadUrl: vi.fn().mockResolvedValue({ upload_param: " opaque+capability " }),
      uploadToCdn: vi.fn().mockResolvedValue({ encryptedQueryParam: "download-query" }),
    } as unknown as IlinkTransport;

    await uploadWechatMedia(transport, {
      toUserId: "bot", plaintext: new Uint8Array([1]), mime: "text/plain",
      fileKey: "00112233445566778899aabbccddeeff", cdnBaseUrl: "https://cdn.example/c2c/",
    });

    expect(transport.uploadToCdn).toHaveBeenCalledWith(
      "https://cdn.example/c2c/upload?encrypted_query_param=+opaque%2Bcapability+&filekey=00112233445566778899aabbccddeeff",
      expect.any(Uint8Array),
    );
  });

  it("derives the provider's compact stable key from an attachment UUID", () => {
    expect(wechatCdnFileKey("20e0526e-3260-462b-9d6a-074f5dff1d87"))
      .toBe("20e0526e3260462b9d6a074f5dff1d87");
    expect(() => wechatCdnFileKey("not-a-uuid")).toThrow("requires a UUID");
  });

  it("refuses a non-HTTPS configured CDN fallback before uploading", async () => {
    const transport = {
      getUploadUrl: vi.fn().mockResolvedValue({ upload_param: "opaque" }),
      uploadToCdn: vi.fn(),
    } as unknown as IlinkTransport;

    await expect(uploadWechatMedia(transport, {
      toUserId: "bot", plaintext: new Uint8Array([1]), mime: "text/plain",
      fileKey: "00112233445566778899aabbccddeeff", cdnBaseUrl: "http://cdn.example/c2c",
    })).rejects.toThrow("CDN base URL must use HTTPS");
    expect(transport.uploadToCdn).not.toHaveBeenCalled();
  });

  it("reuses a stored CDN reference without a second upload on retry", async () => {
    const transport = { getUploadUrl: vi.fn(), uploadToCdn: vi.fn() } as unknown as IlinkTransport;
    const plaintext = new TextEncoder().encode("hello media");
    const media = { encrypt_query_param: "existing-query", aes_key: Buffer.from("a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6", "utf8").toString("base64"), encrypt_type: 1 as const };
    await expect(uploadWechatMedia(transport, { toUserId: "bot", plaintext, mime: "text/plain", fileKey: "attachment-id", existing: { fileKey: "attachment-id", media } })).resolves.toMatchObject({ media });
    expect(transport.getUploadUrl).not.toHaveBeenCalled();
    expect(transport.uploadToCdn).not.toHaveBeenCalled();
  });

  it("reports only numeric provider status codes when media pre-signing omits its URL", async () => {
    const transport = {
      getUploadUrl: vi.fn().mockResolvedValue({ ret: -1, errcode: 12345 }),
      uploadToCdn: vi.fn(),
    } as unknown as IlinkTransport;

    await expect(uploadWechatMedia(transport, {
      toUserId: "bot", plaintext: new Uint8Array([1]), mime: "text/plain", fileKey: "attachment-id",
    })).rejects.toThrow("iLink getuploadurl response omitted upload location (ret=-1, errcode=12345)");
    expect(transport.uploadToCdn).not.toHaveBeenCalled();
  });
});
