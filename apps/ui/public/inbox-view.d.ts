export interface InboxMessageInput {
  direction: "inbound" | "outbound";
  status: "queued" | "sent" | "delivered" | "failed";
  sentAt: number;
  body: string | null;
  caption: string | null;
  attachmentId: string | null;
  attachmentDisposition: "inline" | "attachment" | null;
  inlineMediaKind: "image" | "audio" | "video" | null;
}

export function inboxMessageView(message: InboxMessageInput, now?: number): {
  direction: "Received" | "Sent";
  status: InboxMessageInput["status"];
  dateTime: string;
  relativeAge: string;
  body: string | null;
  caption: string | null;
  attachmentId: string | null;
  media: "image" | "audio" | "video" | "download" | null;
};
