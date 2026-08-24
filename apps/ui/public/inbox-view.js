/** Pure, safe presentation choices for the owner-only inbox projection. */
export function inboxMessageView(message) {
  const hasAttachment = typeof message.attachmentId === "string";
  const media = !hasAttachment ? null
    : message.attachmentDisposition === "inline" && message.inlineMediaKind ? message.inlineMediaKind
      : "download";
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
