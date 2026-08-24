/** Pure, safe presentation choices for the owner-only inbox projection. */
function relativeAge(sentAt, now) {
  const seconds = Math.max(0, Math.floor((now - sentAt) / 1000));
  return seconds < 60 ? `${seconds}s ago`
    : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago`
      : seconds < 86400 ? `${Math.floor(seconds / 3600)}h ago`
        : `${Math.floor(seconds / 86400)}d ago`;
}

export function inboxMessageView(message, now = Date.now()) {
  const hasAttachment = typeof message.attachmentId === "string";
  const media = !hasAttachment ? null
    : message.attachmentDisposition === "inline" && message.inlineMediaKind ? message.inlineMediaKind
      : "download";
  return {
    direction: message.direction === "inbound" ? "Received" : "Sent",
    status: message.status,
    dateTime: new Date(message.sentAt).toISOString(),
    relativeAge: relativeAge(message.sentAt, now),
    body: message.body,
    caption: message.caption,
    attachmentId: message.attachmentId,
    media,
  };
}
