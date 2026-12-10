import { describe, expect, it } from "vitest";
import type { CommentNotificationDto, NoteAccessRemovedNotificationDto, UploadFinishedNotificationDto } from "@knotebook/shared";
import notificationsEn from "@/i18n/notifications.en.json";
import notificationsZhTW from "@/i18n/notifications.zh-TW.json";
import pushEn from "@/i18n/push.en.json";
import pushZhTW from "@/i18n/push.zh-TW.json";
import { notificationContent, summaryContent, type PushStrings } from "./notification-content";

const en: PushStrings = { notifications: notificationsEn.notifications, sw: pushEn.push.sw };
const zhTW: PushStrings = { notifications: notificationsZhTW.notifications, sw: pushZhTW.push.sw };
const actor = { userId: "u1", handle: "bob", displayName: "Bob", avatar: null, agentLabel: null };
const at = "2026-01-01T00:00:00Z";

function comment(over: Partial<CommentNotificationDto> = {}): CommentNotificationDto {
  return { id: "n1", kind: "mention", agentLabel: null, actor, createdAt: at, canOpen: true, noteId: "n", noteTitle: "Plan", commentId: "c", excerpt: "hello there", isNew: true, ...over };
}

describe.each([
  ["en", en, { untitled: "Untitled", cantOpen: "You can't open this note any more." }],
  ["zh-TW", zhTW, { untitled: "無標題", cantOpen: "你已無法開啟這篇筆記。" }],
] as const)("notificationContent (%s)", (_name, strings, words) => {
  it("shows the comment's note title and excerpt as the body", () => {
    const { title, body } = notificationContent(comment(), strings);
    expect(title).toContain("Bob");
    expect(body).toBe("Plan\nhello there");
  });

  it("puts the agent line first when the notification is for an agent", () => {
    const { body } = notificationContent(comment({ agentLabel: "scribe" }), strings);
    const lines = body.split("\n");
    expect(lines[0]).toContain("scribe");
    expect(lines.slice(1)).toEqual(["Plan", "hello there"]);
  });

  it("shows an untitled note by its placeholder", () => {
    expect(notificationContent(comment({ noteTitle: "   ", excerpt: "" }), strings).body).toBe(words.untitled);
    expect(notificationContent(comment({ noteTitle: null, excerpt: null }), strings).body).toBe(words.untitled);
  });

  it("says the note can't be opened when it can't", () => {
    const n = comment({ kind: "reply", canOpen: false, noteId: null, noteTitle: null, commentId: null, excerpt: null });
    expect(notificationContent(n, strings).body).toBe(words.cantOpen);
  });

  it("names an agent actor as handle (label)", () => {
    const n = comment({ actor: { ...actor, handle: "helper", agentLabel: "scribe" } });
    expect(notificationContent(n, strings).title).toContain("helper (scribe)");
  });

  it("falls back to the handle when the display name is empty", () => {
    expect(notificationContent(comment({ actor: { ...actor, displayName: "" } }), strings).title).toContain("bob");
  });

  it("describes a finished upload", () => {
    const base: UploadFinishedNotificationDto = { id: "n2", kind: "upload_finished", createdAt: at, canOpen: true, noteId: "n", noteTitle: "Plan", blockId: "b", fileName: "a.pdf", isNew: true };
    const open = notificationContent(base, strings);
    expect(open.body).toContain("a.pdf");
    expect(open.body).toContain("Plan");
    expect(notificationContent({ ...base, canOpen: false, noteId: null, noteTitle: null, blockId: null }, strings).body).toBe("a.pdf");
  });

  it("describes a share with an empty body, or the cantOpen line when it can't be opened", () => {
    const base = { id: "n3", kind: "note_shared", actor, createdAt: at, canOpen: true, noteId: "n", noteTitle: "Plan", isNew: true } as const;
    const open = notificationContent(base, strings);
    expect(open.title).toContain("Plan");
    expect(open.body).toBe("");
    expect(notificationContent({ ...base, canOpen: false, noteId: null }, strings).body).toBe(words.cantOpen);
    expect(notificationContent({ ...base, noteTitle: " " }, strings).title).toContain(words.untitled);
  });
});

describe("notificationContent access removal", () => {
  it("uses the string for the reason", () => {
    const base: NoteAccessRemovedNotificationDto = { id: "n4", kind: "note_access_removed", reason: "moved_to_group", actor, createdAt: at, canOpen: false, noteId: null, noteTitle: "Plan", isNew: true };
    expect(notificationContent(base, en).title).toBe("Bob moved “Plan” into a group you aren't in");
    expect(notificationContent({ ...base, reason: "trashed" }, en).title).toContain("trash");
    expect(notificationContent({ ...base, reason: "unshared" }, en).title).toContain("stopped sharing");
    expect(notificationContent(base, en).body).toBe("");
  });
});

describe("summaryContent", () => {
  it("counts the notifications in the title and leaves the body empty", () => {
    expect(summaryContent(3, en)).toEqual({ title: "3 new notifications", body: "" });
    expect(summaryContent(3, zhTW)).toEqual({ title: "3 則新通知", body: "" });
  });
});
