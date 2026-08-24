export interface InboxMessageInput {
  direction: "inbound" | "outbound";
  status: "queued" | "sent" | "delivered" | "failed";
  sentAt: number;
  body: string | null;
  caption: string | null;
  attachmentId: string | null;
  contentType: "text" | "image" | "file" | "video" | "voice";
}

export function inboxMessageView(message: InboxMessageInput): {
  direction: "Received" | "Sent";
  status: InboxMessageInput["status"];
  dateTime: string;
  body: string | null;
  caption: string | null;
  attachmentId: string | null;
  media: "image" | "audio" | "video" | "download" | null;
};
