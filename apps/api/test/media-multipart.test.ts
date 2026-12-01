import { describe, expect, it } from "vitest";
import { readMediaMultipart } from "../src/media-multipart.js";

function request(parts: Array<[string, string]>, step = 1, ending = "--\r\n") {
  const body = parts.map(([name, value]) => `--boundary\r\nContent-Disposition: form-data; name="${name}"${name === "file" ? '; filename="中文.pdf"\r\nContent-Type: application/pdf' : ""}\r\n\r\n${value}\r\n`).join("") + `--boundary${ending}`;
  const bytes = new TextEncoder().encode(body); let position = 0;
  return new Request("https://example.test/v1/media", { method: "POST", headers: { "content-type": 'multipart/form-data; boundary="boundary"' }, body: new ReadableStream({
    pull(c) { if (position >= bytes.length) c.close(); else { c.enqueue(bytes.slice(position, position + step)); position += step; } },
  }) });
}
describe("bounded multipart parser", () => {
  it.each([1, 7, 65536])("allows file-first metadata with chunk size %i and boundary-like file data", async step => {
    const data = "file\r\n--boundaryXYZ\r\n中文"; let stored = "";
    const parsed = await readMediaMultipart(request([["file", data], ["file_name", "report.pdf"], ["client_id", "client"]], step), async (file, body) => {
      expect(file).toEqual({ fileName: "中文.pdf", contentType: "application/pdf" });
      const decoder = new TextDecoder(); for await (const chunk of body) stored += decoder.decode(chunk, { stream: true }); stored += decoder.decode();
    });
    expect(stored).toBe(data); expect(parsed).toEqual({ clientId: "client", fileName: "report.pdf" });
  });
  it.each(([
    [["client_id", "client"], ["file", "file"], ["file", "again"]],
    [["client_id", "client"], ["client_id", "other"], ["file", "file"]],
    [["file", "file"]], [["unknown", "x"], ["file", "file"]], [["client_id", "x".repeat(1025)], ["file", "file"]],
  ] as Array<Array<[string, string]>>).map(parts => [parts]))("rejects ambiguous or missing fields: %j", async parts => {
    await expect(readMediaMultipart(request(parts), async (_file, body) => { for await (const _chunk of body) { /* drain */ } })).rejects.toThrow();
  });
  it("rejects a truncated closing boundary", async () => {
    await expect(readMediaMultipart(request([["client_id", "client"], ["file", "file"]], 3, ""), async (_file, body) => { for await (const _chunk of body) { /* drain */ } })).rejects.toThrow();
  });
});
