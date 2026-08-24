/** Pure, safe presentation choices for the owner-only inbox projection. */
export function inboxMessageView(message) {
  const hasAttachment = typeof message.attachmentId === "string";
  const media = !hasAttachment ? null
    : message.contentType === "image" ? "image"
      : message.contentType === "voice" ? "audio"
        : message.contentType === "video" ? "video" : "download";
  return {
    direction: message.direction === "inbound" ? "Received" : "Sent",
    status: message.status,
    dateTime: new Date(message.sentAt).toISOString(),
    body: message.body,
    caption: message.caption,
    attachmentId: message.attachmentId,
    media,
  };
}
