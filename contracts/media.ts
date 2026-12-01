/** Plaintext attachment limit shared by ingress, egress and public schemas. */
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
export const MEDIA_LIMIT_LABEL = "50 MiB";
/** Large MCP downloads use a capability, not a file-sized JSON/base64 result. */
export const MAX_INLINE_MEDIA_BYTES = 10 * 1024 * 1024;

export class MediaSizeLimitError extends Error {
  constructor() { super(`Attachment exceeds the ${MEDIA_LIMIT_LABEL} limit`); this.name = "MediaSizeLimitError"; }
}
export class MediaSizeMismatchError extends Error {
  constructor() { super("Uploaded byte count must match the declared size_bytes"); this.name = "MediaSizeMismatchError"; }
}
export class MediaCapacityError extends Error {
  constructor() { super("Media transfer capacity temporarily unavailable"); this.name = "MediaCapacityError"; }
}
