import { describe, expect, it, vi } from "vitest";
import { executeTool } from "../src/index.js";

function api(response: Response) {
  return { API: { fetch: vi.fn().mockResolvedValue(response) } as unknown as Fetcher, MCP_RESOURCE_URI: "https://mcp.example.test" };
}
describe("MCP bounded attachment projection", () => {
  it("preserves small bytes, including a JSON file, as base64", async () => {
    const bytes = '{"hello":"世界"}'; const encoded = new TextEncoder().encode(bytes);
    const result = await executeTool(api(new Response(encoded, { headers: { "content-type": "application/json", "content-length": String(encoded.length) } })), "download_attachment", { id: "attachment" }, "Bearer oauth");
    expect(result.structuredContent).toEqual({ id: "attachment", content_type: "application/json", size_bytes: encoded.length, content_base64: btoa(String.fromCharCode(...encoded)) });
  });
  it("passes API-selected capability JSON unchanged without reading file bytes", async () => {
    const body = { id: "attachment", content_type: "application/pdf", size_bytes: 52428800, download_url: "https://api.example.test/download", download_capability: "Bearer private", expires_at: 1234 };
    const fixture = api(Response.json(body, { headers: { "x-attachment-delivery": "capability" } }));
    const result = await executeTool(fixture, "download_attachment", { id: "attachment" }, "Bearer oauth");
    expect(result.structuredContent).toEqual(body);
    const request = vi.mocked(fixture.API.fetch).mock.calls[0]![0] as Request;
    expect(new URL(request.url).searchParams.get("delivery")).toBe("auto");
  });
  it("rejects a stale deployment's oversized binary before any payload is read", async () => {
    const cancel = vi.fn(), pull = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    const result = await executeTool(api(new Response(body, { headers: { "content-length": "52428800" } })), "download_attachment", { id: "attachment" }, "Bearer oauth");
    expect(result.isError).toBe(true); expect(pull).not.toHaveBeenCalled(); expect(cancel).toHaveBeenCalledOnce();
  });
});
