import { describe, expect, it, vi } from "vitest";
import { MediaCapacityError, MediaSizeLimitError, MediaSizeMismatchError } from "@chat-gateway/contracts/media";
import { iterableBody, MEDIA_CHUNK_BYTES, MEDIA_PART_BYTES, mediaChunks, withMediaTransfer, writeR2Media } from "./r2-stream.js";

function bucketFixture() {
  const sizes: number[] = [];
  const upload = { uploadPart: vi.fn(async (partNumber: number, bytes: Uint8Array) => { sizes.push(bytes.byteLength); return { partNumber, etag: String(partNumber) }; }), complete: vi.fn(async () => ({})), abort: vi.fn(async () => undefined) };
  const bucket = { createMultipartUpload: vi.fn(async () => upload), put: vi.fn(async (_key: string, bytes: Uint8Array) => { sizes.push(bytes.byteLength); return {}; }) } as unknown as R2Bucket;
  return { bucket, upload, sizes };
}
async function* bytes(total: number) { for (let left = total; left > 0; left -= MEDIA_CHUNK_BYTES) yield new Uint8Array(Math.min(left, MEDIA_CHUNK_BYTES)); }
const options = { maximumBytes: 50 * 1024 * 1024, contentType: "application/octet-stream" };
describe("bounded persistent R2 media", () => {
  it("writes exactly 50 MiB in bounded sequential parts", async () => {
    const { bucket, upload, sizes } = bucketFixture();
    await expect(writeR2Media(bucket, "key", bytes(options.maximumBytes), options)).resolves.toEqual({ sizeBytes: options.maximumBytes, r2Key: "key" });
    expect(sizes).toHaveLength(10); expect(Math.max(...sizes)).toBe(MEDIA_PART_BYTES);
    expect(upload.complete).toHaveBeenCalledOnce(); expect(upload.abort).not.toHaveBeenCalled();
  });
  it("aborts on one byte over, source finalization failure, and a short declared body", async () => {
    for (const mode of ["over", "final", "short"]) {
      const { bucket, upload } = bucketFixture();
      async function* input() { yield* bytes(mode === "over" ? options.maximumBytes + 1 : MEDIA_PART_BYTES + 1); if (mode === "final") throw new Error("bad padding"); }
      await expect(writeR2Media(bucket, "key", input(), { ...options, ...(mode === "short" ? { expectedBytes: 20_000_000 } : {}) })).rejects.toThrow(mode === "over" ? MediaSizeLimitError : mode === "short" ? MediaSizeMismatchError : "bad padding");
      expect(upload.complete).not.toHaveBeenCalled(); expect(upload.abort).toHaveBeenCalledOnce();
    }
  });
  it("writes small and empty objects without multipart publication", async () => {
    const { bucket, sizes } = bucketFixture();
    await writeR2Media(bucket, "empty", bytes(0), options); await writeR2Media(bucket, "small", bytes(3), options);
    expect(sizes).toEqual([0, 3]); expect(bucket.createMultipartUpload).not.toHaveBeenCalled();
  });
  it("limits concurrent whole transfers and releases a permit after failure", async () => {
    let active = 0, peak = 0;
    await Promise.all(Array.from({ length: 6 }, (_, i) => withMediaTransfer(async () => {
      active++; peak = Math.max(peak, active);
      try { await new Promise(resolve => setTimeout(resolve, 1)); if (i === 0) throw new Error("failed"); }
      finally { active--; }
    }).catch(() => undefined)));
    expect(peak).toBe(2); expect(active).toBe(0);
  });
  it("splits a custom source chunk without collecting its full stream", async () => {
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(MEDIA_CHUNK_BYTES + 1)); c.close(); } });
    const sizes: number[] = []; for await (const chunk of mediaChunks(stream)) sizes.push(chunk.byteLength);
    expect(sizes).toEqual([MEDIA_CHUNK_BYTES, 1]);
  });
  it("aborts on part/finalization errors, preserves the original failure even if abort fails", async () => {
    for (const mode of ["part", "complete", "abort"]) {
      const { bucket, upload } = bucketFixture();
      if (mode === "complete") upload.complete.mockRejectedValue(new Error("storage failed"));
      else upload.uploadPart.mockRejectedValue(new Error("storage failed"));
      if (mode === "abort") upload.abort.mockRejectedValue(new Error("abort failed"));
      await expect(writeR2Media(bucket, "key", bytes(MEDIA_PART_BYTES + 1), options)).rejects.toThrow("storage failed");
      expect(upload.abort).toHaveBeenCalledOnce();
    }
    const bucket = { put: vi.fn(async () => null) } as unknown as R2Bucket;
    await expect(writeR2Media(bucket, "key", bytes(1), options)).rejects.toThrow("did not commit");
  });
  it("writes a short last part and checks cancellation before publication", async () => {
    const { bucket, sizes } = bucketFixture();
    await writeR2Media(bucket, "key", bytes(MEDIA_PART_BYTES + 1), options);
    expect(sizes).toEqual([MEDIA_PART_BYTES, 1]);
    const controller = new AbortController(); controller.abort();
    await expect(writeR2Media(bucket, "key", bytes(1), { ...options, signal: controller.signal })).rejects.toThrow("aborted");
    await expect(writeR2Media(bucket, "key", bytes(0), { ...options, signal: controller.signal })).rejects.toThrow("aborted");
  });
  it("aborts when cancellation arrives during the final part write", async () => {
    const { bucket, upload } = bucketFixture(); const controller = new AbortController();
    upload.uploadPart.mockImplementation(async partNumber => { if (partNumber === 2) controller.abort(); return { partNumber, etag: String(partNumber) }; });
    await expect(writeR2Media(bucket, "key", bytes(MEDIA_PART_BYTES + 1), { ...options, signal: controller.signal })).rejects.toThrow("aborted");
    expect(upload.complete).not.toHaveBeenCalled(); expect(upload.abort).toHaveBeenCalledOnce();
  });
  it("bounds admission queue and releases aborted waiters without leaking slots", async () => {
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    const running = [withMediaTransfer(() => held), withMediaTransfer(() => held)];
    const controller = new AbortController();
    const waiting = withMediaTransfer(async () => 1, controller.signal); const rejected = expect(waiting).rejects.toThrow("aborted"); controller.abort(); await rejected;
    const queued = Array.from({ length: 32 }, () => withMediaTransfer(async () => 1));
    await expect(withMediaTransfer(async () => 0)).rejects.toBeInstanceOf(MediaCapacityError);
    release(); await Promise.all([...running, ...queued]);
    await expect(withMediaTransfer(async () => 2)).resolves.toBe(2);
    await expect(withMediaTransfer(async () => 0, controller.signal)).rejects.toThrow("aborted");
  });
  it("cancels an in-flight read on abort and releases its reader", async () => {
    const cancelled = vi.fn(); const controller = new AbortController();
    const source = new ReadableStream<Uint8Array>({ pull() { /* remains pending */ }, cancel: cancelled });
    const iterator = mediaChunks(source, controller.signal);
    const next = iterator.next(); const rejected = expect(next).rejects.toThrow("aborted"); controller.abort(); await rejected;
    expect(cancelled).toHaveBeenCalledOnce(); expect(source.locked).toBe(false);
  });
  it("uses bounded BYOB reads and propagates iterable errors/cancellation", async () => {
    let remaining = 3;
    const source = new ReadableStream({ type: "bytes", pull(c) {
      const controller = c as ReadableByteStreamController;
      if (remaining) { const view = controller.byobRequest!.view!; new Uint8Array(view.buffer, view.byteOffset, 3).fill(1); controller.byobRequest!.respond(3); remaining = 0; }
      else { controller.close(); controller.byobRequest?.respond(0); }
    } });
    const sizes = []; for await (const chunk of mediaChunks(source)) sizes.push(chunk.length); expect(sizes).toEqual([3]);
    async function* failed() { throw new Error("source failed"); yield new Uint8Array(); }
    await expect(iterableBody(failed()).getReader().read()).rejects.toThrow("source failed");
    const cancel = vi.fn(); async function* endless() { for (;;) yield new Uint8Array(1); }
    const reader = iterableBody(endless(), cancel).getReader(); await reader.read(); await reader.cancel(); expect(cancel).toHaveBeenCalledOnce();
    const cancelled = vi.fn(); const early = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(2)); }, cancel: cancelled });
    for await (const _chunk of mediaChunks(early)) break;
    expect(cancelled).toHaveBeenCalledOnce(); expect(early.locked).toBe(false);
  });
});
