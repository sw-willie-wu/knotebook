import { describe, expect, it } from "vitest";
import type { NotificationDto } from "@knotebook/shared";
import { notificationTarget } from "./notification-target";

const actor = { userId: "u1", handle: "bob", displayName: "Bob", avatar: null, agentLabel: null };

function comment(over: Partial<Extract<NotificationDto, { kind: "mention" | "reply" }>> = {}): NotificationDto {
  return { id: "n1", kind: "mention", agentLabel: null, actor, createdAt: "2026-01-01T00:00:00Z", canOpen: true, noteId: "note 1", noteTitle: "T", commentId: "c/1", excerpt: null, isNew: true, ...over };
}

describe("notificationTarget", () => {
  it("links a comment notification to the comment", () => {
    expect(notificationTarget(comment())).toBe("/notes/note%201?comment=c%2F1");
    expect(notificationTarget(comment({ kind: "reply" }))).toBe("/notes/note%201?comment=c%2F1");
  });

  it("has no target when the note can't be opened or the comment is gone", () => {
    expect(notificationTarget(comment({ canOpen: false }))).toBeNull();
    expect(notificationTarget(comment({ noteId: null }))).toBeNull();
    expect(notificationTarget(comment({ commentId: null }))).toBeNull();
  });

  it("links an upload to its block, or nowhere without one", () => {
    const base = { id: "n2", kind: "upload_finished", createdAt: "2026-01-01T00:00:00Z", canOpen: true, noteId: "n", noteTitle: "T", fileName: "a.pdf", isNew: false } as const;
    expect(notificationTarget({ ...base, blockId: "blk" })).toBe("/notes/n#b-blk");
    expect(notificationTarget({ ...base, blockId: null })).toBeNull();
  });

  it("links note_shared and note_access_removed to the note", () => {
    const base = { id: "n3", actor, createdAt: "2026-01-01T00:00:00Z", canOpen: true, noteId: "n", noteTitle: "T", isNew: false } as const;
    expect(notificationTarget({ ...base, kind: "note_shared" })).toBe("/notes/n");
    expect(notificationTarget({ ...base, kind: "note_access_removed", reason: "trashed" })).toBe("/notes/n");
    expect(notificationTarget({ ...base, kind: "note_shared", canOpen: false, noteId: null })).toBeNull();
  });
});
