import { describe, expect, it } from "vitest";
import { inboxMessageView } from "../public/inbox-view.js";

describe("T14.5 inbox presentation", () => {
  it("preserves direction, delivery status, exact timestamp, caption, and only safe media affordances", () => {
    const base = { direction: "inbound", status: "delivered", sentAt: 1_775_680_000_000, body: null, caption: "A picture", attachmentId: "attachment-1" } as const;
    expect(inboxMessageView({ ...base, attachmentDisposition: "inline", inlineMediaKind: "image" }, base.sentAt + 65_000)).toMatchObject({ direction: "Received", dateTime: new Date(base.sentAt).toISOString(), relativeAge: "1m ago", media: "image", caption: "A picture" });
    expect(inboxMessageView({ ...base, attachmentDisposition: "inline", inlineMediaKind: "audio" }).media).toBe("audio");
    expect(inboxMessageView({ ...base, attachmentDisposition: "inline", inlineMediaKind: "video" }).media).toBe("video");
    // WeChat's current image/video/voice transport MIME types can be generic
    // or audio/silk. Only the server's fixed MIME allowlist can authorize an
    // inline affordance, so this must become a download despite its label.
    expect(inboxMessageView({ ...base, attachmentDisposition: "attachment", inlineMediaKind: null }).media).toBe("download");
  });
});
