import { MediaCapacityError, MediaSizeLimitError, MediaSizeMismatchError } from "@chat-gateway/contracts/media";
import { SafeLogger } from "../redact/safe-logger.js";

export const MEDIA_PART_BYTES = 5 * 1024 * 1024;
export const MEDIA_CHUNK_BYTES = 64 * 1024;
export const MEDIA_TRANSFER_SLOTS = 2;
const MAX_WAITERS = 32;
let transfers = 0;
const waiters: Array<{ wake(): void }> = [];

/** One admission per complete transfer, before fetching/reading any payload.
 * Keep the permit across transformations and sequential writes, not per part. */
export async function withMediaTransfer<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
  if (transfers < MEDIA_TRANSFER_SLOTS) transfers++;
  else {
    if (waiters.length >= MAX_WAITERS) throw new MediaCapacityError();
    await new Promise<void>((resolve, reject) => {
      const waiter = { wake: () => { signal?.removeEventListener("abort", abort); resolve(); } };
      const abort = () => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(new DOMException("Transfer aborted", "AbortError"));
      };
      waiters.push(waiter); signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
  try {
    if (signal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
    return await operation();
  } finally {
    const next = waiters.shift();
    if (next) next.wake(); else transfers--;
  }
}

/** Native HTTP/R2 byte streams support bounded BYOB reads. Other streams use
 * a default reader, with each source chunk processed in bounded slices. */
export async function* mediaChunks(stream: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  let byob: ReadableStreamBYOBReader | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try { byob = stream.getReader({ mode: "byob" }); } catch { reader = stream.getReader(); }
  let ended = false;
  const active = byob ?? reader!;
  const abort = () => { void active.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
      const next = byob ? await byob.read(new Uint8Array(MEDIA_CHUNK_BYTES)) : await reader!.read();
      if (signal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
      if (next.done) { ended = true; return; }
      const bytes = next.value!;
      for (let offset = 0; offset < bytes.byteLength; offset += MEDIA_CHUNK_BYTES) yield bytes.subarray(offset, offset + MEDIA_CHUNK_BYTES);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    if (!ended) await active.cancel().catch(() => undefined);
    active.releaseLock();
  }
}

export function iterableBody(source: AsyncIterable<Uint8Array>, cancelSource?: () => void | Promise<void>): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try { const next = await iterator.next(); if (next.done) controller.close(); else controller.enqueue(next.value); }
      catch (error) { controller.error(error); }
    },
    async cancel() { await cancelSource?.(); await iterator.return?.(); },
  }, { highWaterMark: 0 });
}

/** Caller holds withMediaTransfer. Buffers one 5 MiB part, never a file.
 * Multipart parts remain invisible until source finalization/count checks
 * succeed. A transform's final() error therefore cannot publish partial data. */
export async function writeR2Media(
  bucket: R2Bucket, key: string, source: AsyncIterable<Uint8Array>,
  options: { maximumBytes: number; contentType: string; expectedBytes?: number; signal?: AbortSignal },
): Promise<{ sizeBytes: number; r2Key: string }> {
  let upload: R2MultipartUpload | undefined;
  const parts: R2UploadedPart[] = [];
  let buffer: Uint8Array | undefined, used = 0, total = 0;
  const flush = async () => {
    parts.push(await upload!.uploadPart(parts.length + 1, buffer!.subarray(0, used)));
    buffer = undefined; used = 0;
  };
  try {
    for await (const bytes of source) {
      if (options.signal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
      total += bytes.byteLength;
      if (total > options.maximumBytes) throw new MediaSizeLimitError();
      let offset = 0;
      while (offset < bytes.byteLength) {
        if (used === MEDIA_PART_BYTES) {
          upload ??= await bucket.createMultipartUpload(key, { httpMetadata: { contentType: options.contentType } });
          await flush();
        }
        buffer ??= new Uint8Array(MEDIA_PART_BYTES);
        const count = Math.min(MEDIA_PART_BYTES - used, bytes.byteLength - offset);
        buffer.set(bytes.subarray(offset, offset + count), used); used += count; offset += count;
      }
    }
    if (options.signal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
    if (options.expectedBytes !== undefined && total !== options.expectedBytes) throw new MediaSizeMismatchError();
    if (upload) {
      if (used) await flush();
      if (options.signal?.aborted) throw new DOMException("Transfer aborted", "AbortError");
      await upload.complete(parts);
    } else {
      const stored = await bucket.put(key, buffer?.subarray(0, used) ?? new Uint8Array(), { httpMetadata: { contentType: options.contentType } });
      if (stored === null) throw new Error("R2 media write did not commit");
    }
    return { sizeBytes: total, r2Key: key };
  } catch (error) {
    if (upload) await upload.abort().catch(() => SafeLogger.warn("Media multipart abort failed", { event: "media_multipart_abort_failed" }));
    throw error;
  }
}
