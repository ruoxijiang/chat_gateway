import { Buffer } from "node:buffer";
import { MAX_MEDIA_BYTES, MediaSizeLimitError } from "@chat-gateway/contracts/media";
import { iterableBody, mediaChunks } from "@chat-gateway/core/media";

export const MAX_MULTIPART_ENVELOPE_BYTES = 32 * 1024;
export class InvalidMultipartError extends Error {}
const invalid = () => new InvalidMultipartError("Invalid multipart media upload");
function decodeUtf8(bytes: Uint8Array): string {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw invalid(); }
}

class MultipartReader {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private received = 0;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  constructor(body: ReadableStream<Uint8Array>, signal: AbortSignal) { this.reader = iterableBody(mediaChunks(body, signal)).getReader(); }
  private async more() {
    const next = await this.reader.read();
    if (next.done) { this.ended = true; return; }
    this.received += next.value.byteLength;
    if (this.received > MAX_MEDIA_BYTES + MAX_MULTIPART_ENVELOPE_BYTES) throw new MediaSizeLimitError();
    const bytes = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, bytes]) : bytes;
  }
  async take(length: number): Promise<Buffer> {
    while (this.buffer.length < length && !this.ended) await this.more();
    if (this.buffer.length < length) throw invalid();
    const result = this.buffer.subarray(0, length); this.buffer = this.buffer.subarray(length); return result;
  }
  async headers(): Promise<string> {
    for (;;) {
      const at = this.buffer.indexOf("\r\n\r\n");
      if (at >= 0) {
        if (at > 8192) throw invalid();
        const text = decodeUtf8(await this.take(at)); await this.take(4); return text;
      }
      if (this.ended || this.buffer.length > 8192) throw invalid();
      await this.more();
    }
  }
  async *part(boundary: Buffer): AsyncGenerator<Uint8Array> {
    for (;;) {
      const at = this.buffer.indexOf(boundary);
      if (at >= 0) {
        while (this.buffer.length < at + boundary.length + 2 && !this.ended) await this.more();
        if (this.buffer.length < at + boundary.length + 2) throw invalid();
        const suffix = this.buffer.subarray(at + boundary.length, at + boundary.length + 2).toString("ascii");
        if (suffix === "--" || suffix === "\r\n") {
          if (at) yield await this.take(at);
          await this.take(boundary.length); return;
        }
        // A boundary-like byte sequence inside file content is not a delimiter.
        yield await this.take(at + 2); continue;
      }
      if (this.ended) throw invalid();
      const safe = this.buffer.length - boundary.length - 2;
      if (safe > 0) yield await this.take(safe);
      await this.more();
    }
  }
  async finish(): Promise<void> {
    while (!this.ended) {
      if (this.buffer.length > MAX_MULTIPART_ENVELOPE_BYTES) throw invalid();
      await this.more();
    }
    // Standard FormData ends with CRLF; arbitrary epilogue is not accepted.
    if (this.buffer.length && !this.buffer.equals(Buffer.from("\r\n"))) throw invalid();
  }
  async close() { await this.reader.cancel().catch(() => undefined); this.reader.releaseLock(); }
}

function dispositionValue(header: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|;)\\s*${name}="((?:[^"\\\\]|\\\\.)*)"`, "i").exec(header);
  return match?.[1]?.replace(/\\(["\\])/g, "$1");
}

/** Only metadata is retained. The file callback must fully consume the part
 * before the parser proceeds; its awaited sink provides backpressure. */
export async function readMediaMultipart(
  request: Request,
  onFile: (file: { contentType: string; fileName: string }, body: AsyncIterable<Uint8Array>) => Promise<void>,
): Promise<{ clientId: string; fileName?: string }> {
  const contentType = request.headers.get("content-type") ?? "";
  const match = /^multipart\/form-data\s*;\s*boundary=(?:"([^"\r\n]+)"|([^;\s]+))\s*$/i.exec(contentType);
  const value = match?.[1] ?? match?.[2];
  if (!value || value.length > 70 || !/^[\x20-\x7e]+$/.test(value) || !request.body) throw invalid();
  const reader = new MultipartReader(request.body, request.signal);
  const marker = Buffer.from(`\r\n--${value}`);
  const fields = new Map<string, string>();
  let fileSeen = false;
  try {
    if (new TextDecoder().decode(await reader.take(value.length + 4)) !== `--${value}\r\n`) throw invalid();
    for (let count = 0; count < 3; count++) {
      const headers = new Map<string, string>();
      for (const line of (await reader.headers()).split("\r\n")) {
        const colon = line.indexOf(":"); if (colon < 1) throw invalid();
        const name = line.slice(0, colon).toLowerCase();
        if (headers.has(name)) throw invalid(); headers.set(name, line.slice(colon + 1).trim());
      }
      const disposition = headers.get("content-disposition") ?? "";
      if (!/^form-data\s*;/i.test(disposition)) throw invalid();
      const name = dispositionValue(disposition, "name");
      if (!name || !["file", "client_id", "file_name"].includes(name)) throw invalid();
      if (name === "file") {
        if (fileSeen) throw invalid(); fileSeen = true;
        await onFile({ contentType: headers.get("content-type") ?? "application/octet-stream", fileName: dispositionValue(disposition, "filename") ?? "attachment" }, reader.part(marker));
      } else {
        if (fields.has(name)) throw invalid();
        const chunks: Uint8Array[] = []; let size = 0;
        for await (const bytes of reader.part(marker)) { size += bytes.byteLength; if (size > 1024) throw invalid(); chunks.push(bytes); }
        fields.set(name, decodeUtf8(Buffer.concat(chunks)));
      }
      const suffix = new TextDecoder().decode(await reader.take(2));
      if (suffix === "--") {
        await reader.finish();
        const clientId = fields.get("client_id"); if (!clientId || !fileSeen) throw invalid();
        return { clientId, fileName: fields.get("file_name") };
      }
      if (suffix !== "\r\n") throw invalid();
    }
    throw invalid();
  } finally { await reader.close(); }
}
